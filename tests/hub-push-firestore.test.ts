import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { FirestoreLedger } from "../src/push-gateway/firestore.js";
import { Consent } from "../src/push-gateway/ledger.js";

const key = () => randomBytes(32).toString("base64url");
const project = "synthetic-push-test";
const identity = () => Response.json({ access_token: "test", expires_in: 3600 });
const doc = (state: object, updateTime = "v1") =>
  Response.json({ updateTime, fields: { state: { stringValue: JSON.stringify(state) } } });
const conflict = () => Response.json({ error: { status: "FAILED_PRECONDITION" } }, { status: 400 });

test("new and existing rate records commit together with guards and TTL", async () => {
  const first = key(),
    second = key();
  const deadline = Date.now() + 60_000;
  const writes: { currentDocument: unknown; update: { name: string; fields: { expireAt: { timestampValue: string } } } }[] = [];
  let identities = 0;
  const db = new FirestoreLedger(project, async (url, init) => {
    expect(init?.redirect).toBe("error");
    if (String(url).startsWith("http:")) {
      identities++;
      return identity();
    }
    if (String(url).endsWith("/" + first)) return new Response(null, { status: 404 });
    if (String(url).endsWith("/" + second)) return doc({ until: 0, count: 1 });
    expect(String(url)).toMatch(/documents:commit$/);
    writes.push(...JSON.parse(String(init?.body)).writes);
    return Response.json({});
  });
  await db.edit([first, second], ([a, b]) => {
    a.until = b.until = deadline;
    expect(b.count).toBe(1);
    b.count = (b.count ?? 0) + 1;
  });
  expect(identities).toBe(1);
  expect(writes.map((w) => w.currentDocument)).toEqual([{ exists: false }, { updateTime: "v1" }]);
  expect(writes.map((w) => w.update.name.split("/").pop())).toEqual([first, second]);
  for (const write of writes) expect(write.update.fields.expireAt.timestampValue).toBe(new Date(deadline).toISOString());
});

test("a concurrent withdrawal wins when a send has read the old consent", async () => {
  const now = Date.now();
  let commits = 0,
    grantReads = 0;
  const db = new FirestoreLedger(project, async (url) => {
    if (String(url).startsWith("http:")) return identity();
    if (String(url).endsWith(":commit")) {
      commits++;
      return conflict();
    }
    if (String(url).endsWith("/" + consent.tag("grant", "host", "grant"))) {
      grantReads++;
      return grantReads === 1
        ? doc({ until: now + 1000, current: consent.tag("lease", "lease") })
        : doc({ until: now + 1000, revoked: true }, "v2");
    }
    return new Response(null, { status: 404 });
  });
  const consent = new Consent(db, randomBytes(32));
  await expect(consent.reserve("host", "grant", "lease", "token", "event", now)).rejects.toHaveProperty("status", 410);
  expect(commits).toBe(1);
  expect(grantReads).toBe(2);
});

test.each(["unavailable", "invalid", "conflict"])("ledger fails closed on %s without unbounded retries", async (failure) => {
  let writes = 0;
  const db = new FirestoreLedger(project, async (url) => {
    if (String(url).startsWith("http:")) return identity();
    if (String(url).endsWith(":commit")) {
      writes++;
      return conflict();
    }
    if (failure === "unavailable") return new Response(null, { status: 503 });
    return failure === "invalid" ? doc({ until: "invalid" }) : doc({ until: 1 });
  });
  await expect(db.edit([key()], () => true)).rejects.toThrow();
  expect(writes).toBe(failure === "conflict" ? 4 : 0);
});
