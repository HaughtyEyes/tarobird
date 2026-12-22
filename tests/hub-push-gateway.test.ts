import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { deviceProof } from "../src/hub/auth.js";
import { MobileGateway } from "../src/hub/push/gateway.js";
import {
  MOBILE_TOPIC,
  PUSH_ROUTE,
  REVOKE_ROUTE,
  proofText,
  DAY,
  type PushVerification,
  type TicketRecord,
} from "../src/hub/push/gateway-protocol.js";
import type { PushSender } from "../src/hub/push/providers.js";
import { PushWorker } from "../src/hub/push/worker.js";
import { createMobilePushServer } from "../src/push-gateway/service.js";

import { Consent, type Ledger, type Row } from "../src/push-gateway/ledger.js";
import type { PushResult } from "../src/hub/push/providers.js";

class TestLedger implements Ledger {
  rows = new Map<string, Row>();
  async edit<T>(ids: string[], work: (rows: Row[]) => T) {
    const rows = ids.map((id) => structuredClone(this.rows.get(id) ?? { until: 0 }));
    const result = work(rows);
    ids.forEach((id, i) => this.rows.set(id, rows[i]));
    return result;
  }
}
let ledger: TestLedger, serviceKey: Buffer, clock: number;
const verifyPhone = vi.fn<(token: string, topic: string, proof: PushVerification) => Promise<PushResult>>();
const random = () => randomBytes(32).toString("base64url");
const send = vi.fn<PushSender>();
const subscription = { provider: "apns" as const, topic: MOBILE_TOPIC, token: "a".repeat(64) };
const other = { ...subscription, token: "b".repeat(64) };
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
let root: string, hub: HubServer, auth: string, origin: string, server: ReturnType<typeof createMobilePushServer>;
let allowed: string;
const api = (route: string, method = "GET", body?: unknown) =>
  fetch(hub.url + route, {
    method,
    headers: { Authorization: "Bearer " + auth },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const binding = async () => (await api("/api/push")).json() as Promise<{ revision: string; subscribed: boolean }>;
const saved = async () =>
  (await hub.store.db.get<{ push_json: string | null }>("SELECT push_json FROM devices WHERE id='phone'"))!.push_json;
const params = () => ({ topic: MOBILE_TOPIC, token: subscription.token, grant: random(), attempt: random(), locale: "zh" });
const begin = async (data: object = params()) => {
  const res = await api("/api/push/official/start", "POST", data);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  return verifyPhone.mock.calls.at(-1)![2];
};
const confirm = ({ attempt, code }: PushVerification) => api("/api/push/official/confirm", "POST", { attempt, code });
const enroll = async () => {
  const code = await begin();
  expect((await confirm(code)).status).toBe(200);
  expect((await api("/api/notifications", "PUT", { enabled: true, showPreview: true })).status).toBe(200);
  return binding();
};
const publish = async () => {
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','PrivateBot','fixture')");
  const c = await hub.store.createConversation("owner", ["bot"], "PrivateName", "chat");
  await hub.store.publishBotMessage("bot", { conversationId: c.id, blocks: [{ type: "text", text: "PrivateText" }] });
};
const deliver = async () => {
  const direct = vi.fn<PushSender>().mockResolvedValue("sent");
  const worker = new PushWorker(
    hub.store,
    direct,
    () => false,
    () => Date.now() + 2000,
    new MobileGateway(hub.auth, {}, origin)
  );
  try {
    await worker.tick();
  } finally {
    await worker.stop();
  }
  expect(direct).not.toHaveBeenCalled();
};
beforeEach(async () => {
  send.mockReset().mockResolvedValue("sent");
  ledger = new TestLedger();
  serviceKey = randomBytes(32);
  clock = Date.now();
  verifyPhone.mockReset().mockResolvedValue("sent");
  const options = { key: serviceKey, ledger, verifyPhone, send, now: () => clock, audience: "http://127.0.0.1:1" };
  server = createMobilePushServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error();
  origin = "http://127.0.0.1:" + addr.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  server = createMobilePushServer({ ...options, audience: origin });
  server.listen(addr.port, "127.0.0.1");
  await once(server, "listening");
  root = await mkdtemp(path.join(os.tmpdir(), "gateway-test-"));
  hub = await HubServer.start({ stateDir: root, pushTestOrigin: origin });
  allowed = "hub_" + sha(Buffer.from(hub.auth.publicKey, "base64"));
  const keys = generateKeyPairSync("ed25519"),
    nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair(
    {
      deviceId: "phone",
      name: "Phone",
      platform: "ios",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    },
    "local"
  );
  await hub.auth.approve(pair.code, "local-owner");
  const challenge = await hub.auth.challenge("phone", "phone", nonce, "local");
  auth = (
    await hub.auth.authenticate("phone", sign(null, deviceProof("phone", challenge.nonce, nonce), keys.privateKey).toString("base64"))
  ).token;
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.close();
  server.closeAllConnections();
  await hub.close();
  await rm(root, { recursive: true, force: true });
});

test("paired iOS opts in, stores a sealed receipt and delivers only a generic message", async () => {
  const calls = vi.spyOn(hub.auth, "signMobilePush");
  expect(await (await api("/api/notifications")).json()).toMatchObject({
    officialPush: { apns: { v: 1, state: "off" } },
    providers: { apns: false },
  });
  expect(await binding()).toMatchObject({ subscribed: false, enabled: false });
  expect(calls).not.toHaveBeenCalled();
  expect(await enroll()).toMatchObject({ provider: "apns", subscribed: true, enabled: true });
  expect(await saved()).not.toContain(subscription.token);
  await publish();
  const queued = await hub.store.db.all("SELECT payload_json FROM push_outbox WHERE device_id='phone'");
  expect(queued).toHaveLength(1);
  expect(JSON.stringify(queued)).not.toMatch(/PrivateText|PrivateName|PrivateBot/);
  await deliver();
  expect(send).toHaveBeenCalledExactlyOnceWith(subscription, expect.objectContaining({ body: "有新消息", hostId: allowed }));
  expect(JSON.stringify(calls.mock.calls)).not.toMatch(/PrivateText|PrivateName|PrivateBot/);
  expect(calls.mock.calls.at(-1)![0]).not.toContain(subscription.token);
});
test.each(["disable", "delete", "revoke"])("pending delivery respects %s", async (action) => {
  await enroll();
  await publish();
  if (action === "revoke") await hub.auth.revoke("phone", "local-owner");
  else if (action === "delete") expect((await api("/api/push", "DELETE")).status).toBe(200);
  else expect((await api("/api/notifications", "PUT", { enabled: false })).status).toBe(200);
  await deliver();
  expect(send).not.toHaveBeenCalled();
});

const post = (body: object, path = PUSH_ROUTE) =>
  fetch(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const envelope = (cmd: object, device = sha("phone"), audience = origin, alt = false) => {
  const request = JSON.stringify({ device, audience, nonce: randomBytes(24).toString("base64url"), at: clock, command: cmd });
  if (alt) {
    const otherHost = generateKeyPairSync("ed25519");
    return {
      key: otherHost.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      request,
      signature: sign(null, proofText(request), otherHost.privateKey).toString("base64"),
    };
  }
  return { key: hub.auth.publicKey, request, signature: hub.auth.signMobilePush(request) };
};
const event = () => ({ id: random(), messageId: "m", conversationId: "c", at: clock });
const notice = (ticket: string) => ({ action: "notify", ticket, event: event() });

test("a real token or access to the Host alone cannot authorize delivery", async () => {
  expect((await api("/api/push", "PUT", subscription)).status).toBe(400);
  expect((await api("/api/push/official/start", "POST", { ...params(), topic: "another.app" })).status).toBe(400);
  const proof = await begin();
  expect((await confirm({ ...proof, code: random() })).ok).toBe(false);
  expect((await binding()).subscribed).toBe(false);
  expect(await saved()).toBeNull();
  expect(send).not.toHaveBeenCalled();
});
test.each(["disable", "remove", "new operation", "unpair"])("delayed proof loses to %s", async (op) => {
  const proof = await begin();
  if (op === "disable") await api("/api/notifications", "PUT", { enabled: false });
  if (op === "remove") await api("/api/push", "DELETE");
  if (op === "new operation") await begin();
  if (op === "unpair") await hub.auth.revoke("phone", "local-owner");
  expect((await confirm(proof)).ok).toBe(false);
  expect(await saved()).toBeNull();
});
test("Host, device, audience, tampering, replay and day-old events are isolated", async () => {
  await enroll();
  const { ticket } = JSON.parse((await saved())!) as TicketRecord;
  const cmd = notice(ticket);
  for (const wrong of [
    envelope(cmd, sha("other")),
    envelope(cmd, undefined, origin, true),
    envelope(cmd, undefined, "https://example.invalid"),
    { ...envelope(cmd), signature: "A".repeat(88) },
    envelope({ ...cmd, event: { ...event(), body: "preview" } }),
  ]) {
    expect((await post(wrong)).ok).toBe(false);
  }
  expect(send).not.toHaveBeenCalled();
  const ok = envelope(cmd);
  expect(await (await post(ok)).json()).toEqual({ result: "sent" });
  expect((await post(ok)).status).toBe(403);
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "sent" });
  expect(send).toHaveBeenCalledTimes(1);
  clock += DAY + 1;
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "rejected" });
  clock += 60 * DAY;
  expect(await (await post(envelope(notice(ticket)))).json()).toEqual({ result: "gone" });
});
test("only the intended phone can directly revoke, even when its Host is offline", async () => {
  await enroll();
  const { grant, revoke, hostId } = verifyPhone.mock.calls[0][2];
  const { ticket } = JSON.parse((await saved())!) as TicketRecord;
  expect((await post({ hostId, grant, revoke: random() }, REVOKE_ROUTE)).status).toBe(403);
  expect((await post({ hostId, grant, revoke }, REVOKE_ROUTE)).ok).toBe(true);
  expect(await (await post(envelope(notice(ticket)))).json()).toEqual({ result: "gone" });
  expect(send).not.toHaveBeenCalled();
  const next = await begin({ ...params(), grant });
  expect((await confirm(next)).ok).toBe(false);
  const rows = JSON.stringify([...ledger.rows]);
  for (const value of [hostId, grant, revoke, subscription.token, ticket, "phone"]) expect(rows).not.toContain(value);
});
test("a delayed cleanup cannot disable the refreshed token", async () => {
  const old = await enroll();
  const { grant } = verifyPhone.mock.calls[0][2];
  const oldTicket = JSON.parse((await saved())!).ticket;
  clock += 50;
  const next = await begin({ ...params(), grant, token: other.token, expectedRevision: old.revision });
  expect((await confirm(next)).status).toBe(200);
  expect(await (await post(envelope(notice(oldTicket)))).json()).toEqual({ result: "gone" });
  await publish();
  await deliver();
  expect(send).toHaveBeenCalledExactlyOnceWith(other, expect.anything());
});
test("challenge expires, cached data never implies consent and APNs rejection remains actionable", async () => {
  const proof = await begin();
  clock += 120_001;
  expect((await confirm(proof)).ok).toBe(false);
  expect(await saved()).toBeNull();
  clock = Date.now();
  verifyPhone.mockResolvedValue("gone");
  expect((await api("/api/push/official/start", "POST", params())).status).toBe(422);
});
test("self-managed senders take precedence, administrator opt-out is honored", () => {
  expect(
    new MobileGateway(hub.auth, {
      apns: { keyId: "A".repeat(10), teamId: "B".repeat(10), keyFile: "unused", topic: MOBILE_TOPIC, sandbox: false },
    }).active
  ).toBe(false);
  expect(new MobileGateway(hub.auth, { officialApns: false }).active).toBe(false);
  expect(new MobileGateway(hub.auth, {}).active).toBe(true);
});
test("verification quota survives replacement of the service instance", async () => {
  const first = new Consent(ledger, serviceKey),
    second = new Consent(ledger, serviceKey);
  for (let i = 0; i < 3; i++) await first.challenge("host-" + i, "phone", random(), clock);
  await expect(second.challenge("fourth", "phone", random(), clock)).rejects.toHaveProperty("status", 429);
  await second.challenge("fourth", "different", random(), clock);
});

test("two independent Hosts and two phones only receive their own generic notifications", async () => {
  const signs = [0, 1].map(() => {
    const pair = generateKeyPairSync("ed25519");
    const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const hostId = "hub_" + sha(Buffer.from(key, "base64"));
    return {
      hostId,
      request: (device: string, command: object) => {
        const request = JSON.stringify({
          command,
          device: sha(device),
          audience: origin,
          nonce: randomBytes(24).toString("base64url"),
          at: clock,
        });
        return post({ key, request, signature: sign(null, proofText(request), pair.privateKey).toString("base64") });
      },
    };
  });
  const rows = [];
  for (const host of signs)
    for (const [device, token] of [
      ["d1", subscription.token],
      ["d2", other.token],
    ]) {
      const info = { ...params(), token };
      const verify = await host.request(device, { action: "start", ...info });
      expect(verify.status).toBe(200);
      const { challenge } = await verify.json();
      const { code, attempt, grant, revoke, hostId } = verifyPhone.mock.calls.at(-1)![2];
      expect(hostId).toBe(host.hostId);
      expect(attempt).toBe(info.attempt);
      const cmd = { action: "confirm", challenge, code, attempt };
      expect((await host.request("different", cmd)).ok).toBe(false);
      const { ticket } = await (await host.request(device, cmd)).json();
      expect(ticket).toBeTruthy();
      expect((await host.request(device, cmd)).ok).toBe(false);
      rows.push({ host, device, token, ticket, stop: { hostId, grant, revoke } });
    }
  const shared = event();
  for (const r of rows) {
    const res = await r.host.request(r.device, { action: "notify", ticket: r.ticket, event: shared });
    expect(await res.json()).toEqual({ result: "sent" });
    expect(send.mock.calls.at(-1)).toMatchObject([{ token: r.token }, { hostId: r.host.hostId }]);
  }
  expect(send).toHaveBeenCalledTimes(4);
  expect((await post(rows[0].stop, REVOKE_ROUTE)).ok).toBe(true);
  for (const r of rows)
    expect(await (await r.host.request(r.device, notice(r.ticket))).json()).toEqual({ result: r === rows[0] ? "gone" : "sent" });
  expect(send).toHaveBeenCalledTimes(7);
});

test("storage unavailable blocks sends and a transient provider failure can retry the same event", async () => {
  await enroll();
  const cmd = notice(JSON.parse((await saved())!).ticket);
  vi.spyOn(ledger, "edit").mockRejectedValueOnce(new Error("private failure"));
  const rejected = await post(envelope(cmd));
  expect(rejected.status).toBe(503);
  expect(await rejected.text()).toBe("{}");
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce("retry");
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "retry" });
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "sent" });
});
test("while confirming, switching off cannot be overwritten by a late successful confirmation", async () => {
  const proof = await begin();
  let release!: () => void, started!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  const seen = new Promise<void>((r) => {
    started = r;
  });
  const original = MobileGateway.prototype.confirm;
  vi.spyOn(MobileGateway.prototype, "confirm").mockImplementation(async function (this: MobileGateway, ...args) {
    const result = await original.apply(this, args);
    started();
    await hold;
    return result;
  });
  const pending = confirm(proof);
  await seen;
  try {
    expect((await api("/api/notifications", "PUT", { enabled: false })).status).toBe(200);
  } finally {
    release();
  }
  expect((await pending).status).toBe(409);
  expect(await saved()).toBeNull();
});

test.each(["owner", "phone", "disable"])("%s removal invalidates an already issued ticket at the gateway", async (mode) => {
  await enroll();
  const cmd = notice(JSON.parse((await saved())!).ticket);
  const cancel = vi.spyOn(MobileGateway.prototype, "cancel");
  if (mode === "owner") await hub.auth.revoke("phone", "local-owner");
  else if (mode === "phone") await api("/api/push", "DELETE");
  else await api("/api/notifications", "PUT", { enabled: false });
  expect(cancel).toHaveBeenCalledTimes(1);
  await cancel.mock.results[0].value;
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "gone" });
  expect(send).not.toHaveBeenCalled();
});

test("an overlapping retry never reports delivery while Apple has not accepted the first send", async () => {
  await enroll();
  const cmd = notice(JSON.parse((await saved())!).ticket);
  let finish!: (result: PushResult) => void;
  const hold = new Promise<PushResult>((resolve) => {
    finish = resolve;
  });
  send.mockReturnValueOnce(hold);
  const first = post(envelope(cmd));
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(await (await post(envelope(cmd))).json()).toEqual({ result: "retry" });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    finish("retry");
    await first;
  }
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "sent" });
  expect(await (await post(envelope(cmd))).json()).toEqual({ result: "sent" });
  expect(send).toHaveBeenCalledTimes(2);
});
test("an abandoned reservation expires and a late failure cannot clear its replacement", async () => {
  const a = new Consent(ledger, serviceKey);
  const b = new Consent(ledger, serviceKey);
  await a.authorize("host", "grant", clock, "lease", clock);
  const args = ["host", "grant", "lease", "phone", "event"] as const;
  await a.reserve(...args, clock);
  await expect(b.reserve(...args, clock + 10_000)).rejects.toHaveProperty("status", 409);
  await b.reserve(...args, clock + 46_000);
  await a.finish("host", "phone", "event", clock, false);
  await expect(a.reserve(...args, clock + 47_000)).rejects.toHaveProperty("status", 409);
  await b.finish("host", "phone", "event", clock + 46_000, true);
  await expect(a.reserve(...args, clock + 100_000)).rejects.toHaveProperty("status", 208);
});

test("per-host refusals do not consume the shared verification window", async () => {
  for (let i = 0; i < 30; i++) {
    const data = { ...params(), token: sha("synthetic-" + i) };
    const res = await post(envelope({ action: "start", ...data }));
    expect(res.status).toBe(i < 10 ? 200 : 429);
  }
  const otherHost = envelope({ action: "start", ...params() }, undefined, origin, true);
  expect((await post(otherHost)).status).toBe(200);
});
test("Apple-rejected registrations do not spend another phone's daily allowance", async () => {
  const consent = new Consent(
    ledger,
    Buffer.from((await import("node:crypto")).hkdfSync("sha256", serviceKey, "tarobird-push-v2", origin + "/ledger", 32))
  );
  const row = consent.tag("starts");
  ledger.rows.set(row, { day: clock, daily: 599, until: clock + DAY });
  verifyPhone.mockResolvedValueOnce("gone");
  expect((await post(envelope({ action: "start", ...params() }))).status).toBe(422);
  expect(ledger.rows.get(row)?.daily).toBe(599);
  expect((await post(envelope({ action: "start", ...params(), token: other.token }))).status).toBe(200);
  expect(ledger.rows.get(row)?.daily).toBe(600);
  expect((await post(envelope({ action: "start", ...params(), token: sha("third") }))).status).toBe(429);
  await consent.rejectChallenge(clock - DAY);
  expect(ledger.rows.get(row)?.daily).toBe(600);
});
test("a retired ticket generation marks a subscription for repair and keeps opt-in", async () => {
  await enroll();
  const record = JSON.parse((await saved())!);
  record.ticket = "X".repeat(80);
  await hub.store.db.run("UPDATE devices SET push_json=? WHERE id='phone'", [JSON.stringify(record)]);
  await publish();
  await deliver();
  expect(send).not.toHaveBeenCalled();
  expect(await binding()).toMatchObject({ provider: "apns", enabled: true, subscribed: false });
  expect(await saved()).toBeNull();
});
test("invalid confirmation is distinguishable from a gateway outage", async () => {
  const proof = await begin();
  const res = await confirm({ ...proof, code: random() });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: "push_challenge_expired" });
});
