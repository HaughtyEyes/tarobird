import { createHmac } from "node:crypto";
import { DAY, LEASE, VERIFY_MS } from "../hub/push/gateway-protocol.js";

// The only durable values are opaque fingerprints, counters and deadlines.
// Expiration is enforced here even when storage TTL cleanup is delayed.
export type Row = {
  until: number;
  count?: number;
  since?: number;
  daily?: number;
  day?: number;
  current?: string;
  issued?: number;
  revoked?: boolean;
  recent?: [string, number, "pending"?][];
};
export interface Ledger {
  // All rows are committed together, or none. Work may be retried on contention.
  edit<T>(ids: string[], work: (rows: Row[]) => T): Promise<T>;
}
export class Refusal extends Error {
  constructor(readonly status: number) {
    super("push_refused");
  }
}
function take(row: Row, now: number, limit: number, period: number) {
  if (row.since === undefined || now >= row.since + period) {
    row.since = now;
    row.count = 0;
  }
  if ((row.count ?? 0) >= limit) throw new Refusal(429);
  row.count = (row.count ?? 0) + 1;
  row.until = Math.max(row.until, now + period);
}
function perDay(row: Row, now: number, max: number) {
  if (row.day === undefined || now >= row.day + DAY) {
    row.day = now;
    row.daily = 0;
  }
  if ((row.daily ?? 0) >= max) throw new Refusal(429);
  row.daily = (row.daily ?? 0) + 1;
  row.until = Math.max(row.until, now + DAY);
}
export class Consent {
  constructor(
    private readonly db: Ledger,
    private readonly secret: Buffer
  ) {}
  tag(...parts: string[]) {
    return createHmac("sha256", this.secret).update(JSON.stringify(parts)).digest("base64url");
  }
  challenge(host: string, token: string, attempt: string, now: number) {
    return this.db.edit([this.tag("verify", token), this.tag("host", host), this.tag("starts")], ([phone, source, all]) => {
      const key = this.tag("attempt", host, attempt);
      if (phone.recent?.some(([id, t]) => id === key && t + VERIFY_MS > now)) throw new Refusal(409);
      take(phone, now, 3, 600_000);
      perDay(phone, now, 10);
      take(source, now, 30, 3_600_000);
      perDay(all, now, 600);
      phone.recent = [[key, now], ...(phone.recent ?? []).slice(0, 2)];
      return all.day!;
    });
  }
  rejectChallenge(period: number) {
    return this.db.edit([this.tag("starts")], ([all]) => {
      if (all.day === period && all.daily) all.daily--;
    });
  }
  authorize(host: string, grant: string, issued: number, lease: string, now: number) {
    return this.db.edit([this.tag("grant", host, grant)], ([row]) => {
      if (row.revoked || (row.issued ?? 0) >= issued || now >= issued + VERIFY_MS) throw new Refusal(410);
      row.issued = issued;
      row.current = this.tag("lease", lease);
      row.until = now + LEASE;
      return row.until;
    });
  }
  revoke(host: string, grant: string, now: number, lease?: string) {
    return this.db.edit([this.tag("grant", host, grant)], ([row]) => {
      // A delayed Host cleanup cannot revoke a superseding lease. A phone
      // can always tombstone a grant even before confirmation commits.
      if (lease && row.current !== this.tag("lease", lease)) return;
      row.revoked = true;
      delete row.current;
      row.until = now + LEASE + VERIFY_MS;
    });
  }
  reserve(host: string, grant: string, lease: string, token: string, event: string, now: number) {
    const id = this.tag("event", host, event);
    return this.db.edit([this.tag("grant", host, grant), this.tag("deliveries", token)], ([row, phone]) => {
      if (row.revoked || row.until <= now || row.current !== this.tag("lease", lease)) throw new Refusal(410);
      // A concurrent request cannot acknowledge a delivery still waiting for APNs.
      // A crashed worker may hold a reservation only through the transport deadline.
      phone.recent = (phone.recent ?? []).filter(([, at, pending]) => at + (pending ? 45_000 : 600_000) > now);
      const existing = phone.recent.find(([key]) => key === id);
      if (existing) throw new Refusal(existing[2] ? 409 : 208);
      take(row, now, 30, 60_000);
      take(phone, now, 60, 60_000);
      phone.until = now + 600_000;
      phone.recent.push([id, now, "pending"]);
    });
  }
  finish(host: string, token: string, event: string, reservedAt: number, sent: boolean) {
    return this.db.edit([this.tag("deliveries", token)], ([phone]) => {
      const id = this.tag("event", host, event);
      const index = phone.recent?.findIndex(([key, at, pending]) => key === id && at === reservedAt && !!pending);
      if (!phone.recent || index === undefined || index < 0) return;
      if (sent) phone.recent[index] = [id, reservedAt];
      else phone.recent.splice(index, 1);
    });
  }
}
