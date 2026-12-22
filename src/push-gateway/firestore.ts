import type { Ledger, Row } from "./ledger.js";

const metadata = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const base = "https://firestore.googleapis.com/v1/";

// No client SDK or service-account key. Only the Cloud Run runtime identity
// can perform reads, creates and conditional updates in this database.
export class FirestoreLedger implements Ledger {
  private access?: Promise<{ token: string; until: number }>;
  private readonly documents: string;
  constructor(
    project: string,
    private readonly request: typeof fetch = fetch
  ) {
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new Error("push_project");
    this.documents = "projects/" + project + "/databases/(default)/documents";
  }
  private async bearer(): Promise<string> {
    if (!this.access)
      this.access = this.request(metadata, {
        headers: { "Metadata-Flavor": "Google" },
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      })
        .then(async (r) => {
          if (!r.ok) throw new Error("push_identity");
          const x = (await r.json()) as { access_token: string; expires_in: number };
          if (!x.access_token || !(x.expires_in > 60)) throw new Error("push_identity");
          return { token: x.access_token, until: Date.now() + (x.expires_in - 60) * 1000 };
        })
        .catch((err) => {
          this.access = undefined;
          throw err;
        });
    const pending = this.access;
    const item = await pending;
    if (item.until > Date.now()) return item.token;
    if (this.access === pending) this.access = undefined;
    return this.bearer();
  }
  async edit<T>(ids: string[], work: (rows: Row[]) => T): Promise<T> {
    const names = ids.map((id) => {
      if (!/^[\w-]{43}$/.test(id)) throw new Error("push_key");
      return this.documents + "/pushConsentV2/" + id;
    });
    const headers = { authorization: "Bearer " + (await this.bearer()), "content-type": "application/json" };
    const signal = AbortSignal.timeout(6000);
    for (let i = 0; i < 4; i++) {
      const items = await Promise.all(
        names.map(async (name) => {
          const res = await this.request(base + name, { headers, redirect: "error", signal });
          if (res.status === 404) {
            await res.body?.cancel();
            return { name, row: { until: 0 } as Row, condition: { exists: false } };
          }
          if (!res.ok) throw new Error("push_read");
          const doc = (await res.json()) as { updateTime: string; fields: { state: { stringValue: string } } };
          const row = JSON.parse(doc.fields.state.stringValue) as Row;
          if (!doc.updateTime || !Number.isFinite(row.until)) throw new Error("push_format");
          return { name, row, condition: { updateTime: doc.updateTime } };
        })
      );
      const result = work(items.map((x) => x.row));
      const writes = items.map(({ name, row, condition }) => ({
        update: {
          name,
          fields: { state: { stringValue: JSON.stringify(row) }, expireAt: { timestampValue: new Date(row.until).toISOString() } },
        },
        currentDocument: condition,
      }));
      const res = await this.request(base + this.documents + ":commit", {
        method: "POST",
        headers,
        signal,
        redirect: "error",
        body: JSON.stringify({ writes }),
      });
      if (res.ok) {
        await res.body?.cancel();
        return result;
      }
      const status = ((await res.json()) as { error?: { status?: string } }).error?.status ?? "";
      if (!["ABORTED", "FAILED_PRECONDITION", "ALREADY_EXISTS"].includes(status)) break;
    }
    throw new Error("push_write");
  }
}
