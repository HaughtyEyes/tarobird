import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmSchema, PUSH_ORIGIN, REVOKE_ROUTE, revokeSchema, startSchema } from "../../src/hub/push/gateway-protocol.js";
import { HubHttpError } from "../src/http-error.js";

const native = vi.hoisted(() => ({
  platform: "ios", listeners: new Set<() => void>(), inbox: [] as Record<string, unknown>[], listenFails: false,
  revokes: [] as Record<string, unknown>[], revoke: async (): Promise<unknown> => ({ ok: true }),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => native.platform },
  registerPlugin: (name: string) => name !== "TaroBirdOfficialPush" ? {} : {
    addListener: async (_event: string, listener: () => void) => { if (native.listenFails) throw { code: "UNIMPLEMENTED" }; native.listeners.add(listener); return { remove: async () => { native.listeners.delete(listener); } }; },
    // Deliberately loose: the page must check the answer itself.
    verification: async () => { const verification = native.inbox.shift(); return verification ? { verification } : {}; },
    revoke: async (input: Record<string, unknown>) => { native.revokes.push(input); return native.revoke(); },
  },
}));
vi.mock("../src/apns-topic.js", () => ({ nativeApnsTopic: async () => app.topic }));
const app = vi.hoisted(() => ({ topic: "com.tarobot.client" }));

vi.stubGlobal("window", new EventTarget());
const push = await import("../src/official-push.js");
const store = await import("../src/official-push-store.js");
const { runtimeHostId } = await import("../src/runtime-host-id.js");
const { setLocale } = await import("../src/i18n.js");

const HOUR = 3_600_000, DAY = 24 * HOUR;
const key = (n: number) => btoa(String.fromCharCode(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00, ...new Array(32).fill(n)));
const token = "ab".repeat(32), nextToken = "cd".repeat(32), code = "C".repeat(43), revoke = "R".repeat(43);
const wait = async (ready: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i++) { if (await ready()) return; await new Promise(resolve => setImmediate(resolve)); } throw new Error("condition not met"); };
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };

function host(n = 1) {
  const hubPublicKey = key(n), id = runtimeHostId(hubPublicKey);
  const calls: { route: string; body: any }[] = [];
  const fixture = {
    id, calls, identity: { hubPublicKey }, deliver: true, leaseUntil: Date.now() + 60 * DAY,
    start: undefined as undefined | (() => Promise<void>), confirm: undefined as undefined | (() => Promise<void>), forge: (value: Record<string, unknown>) => value,
    of: (route: string) => calls.filter(call => call.route.endsWith(route)).map(call => call.body),
    send(body: { grant: string; attempt: string }) { native.inbox.push(fixture.forge({ v: 1, hostId: id, grant: body.grant, attempt: body.attempt, code, revoke })); native.listeners.forEach(listener => listener()); },
    async http(route: string, init: RequestInit = {}) {
      init.signal?.throwIfAborted();
      const body = JSON.parse(String(init.body)); calls.push({ route, body });
      if (route.endsWith("/start")) { expect(startSchema.parse(body)).toEqual(body); expect(native.listeners.size).toBeGreaterThan(0); await fixture.start?.(); if (fixture.deliver) fixture.send(body); return { ok: true }; }
      expect(confirmSchema.parse(body)).toEqual(body); await fixture.confirm?.(); return { ok: true, leaseUntil: fixture.leaseUntil };
    },
  };
  return fixture;
}
const enable = (h: ReturnType<typeof host>, turnOn = vi.fn(async () => {}), value = token) => push.enableOfficialPush(h, async () => value, turnOn);
const maintain = (h: ReturnType<typeof host>, state: "off" | "active" | "renew", value = token, stopped = new AbortController().signal) =>
  push.maintainOfficialPush(h, { officialPush: { apns: { v: 1, state } } }, value, "revision-1", stopped);
const at = (ms: number) => { vi.setSystemTime(Date.now() + ms); };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_800_000_000_000 });
  await push.flushOfficialRevocations();
  for (const item of await store.allGrants()) await store.forgetGrant(item.grant);
  Object.assign(native, { platform: "ios", inbox: [], listenFails: false, revokes: [], revoke: async () => ({ ok: true }) }); native.listeners.clear();
  app.topic = "com.tarobot.client"; setLocale("zh");
});
afterEach(() => { vi.useRealTimers(); });

describe("turning alerts on", () => {
  it("verifies this phone, saves the withdrawal code before confirming, and only then turns alerts on", async () => {
    const h = host(), order: string[] = [];
    h.start = async () => { order.push("start"); };
    h.confirm = async () => {
      order.push("confirm");
      expect(await store.allGrants()).toMatchObject([{ hostId: h.id, revoke, phase: "confirming" }]);
    };
    await enable(h, vi.fn(async () => { order.push("on"); }));
    expect(order).toEqual(["start", "confirm", "on"]);
    const [start] = h.of("/start"), [confirm] = h.of("/confirm");
    expect(Object.keys(start).sort()).toEqual(["attempt", "grant", "locale", "token", "topic"]);
    expect(start).toMatchObject({ token, topic: "com.tarobot.client", locale: "zh" });
    expect(confirm).toEqual({ attempt: start.attempt, code });
    const saved = await store.allGrants();
    expect(saved).toMatchObject([{ grant: start.grant, phase: "live", until: h.leaseUntil + DAY }]);
    // Neither the token nor the one-time code stays on the phone.
    expect(JSON.stringify(saved)).not.toContain(token); expect(JSON.stringify(saved)).not.toContain(code);
    expect(await push.officialPushUsable(h.id)).toBe(true); expect(native.listeners.size).toBe(0); expect(native.revokes).toEqual([]);
  });

  it("uses a new permission each time and withdraws the previous one", async () => {
    const h = host(); await enable(h); await push.retireOfficialPush(h.id); await enable(h); await push.flushOfficialRevocations();
    const [first, second] = h.of("/start");
    expect(first.grant).not.toBe(second.grant); expect(first.attempt).not.toBe(second.attempt);
    expect(native.revokes).toEqual([{ hostId: h.id, grant: first.grant, revoke }]);
    expect(revokeSchema.parse(native.revokes[0])).toEqual(native.revokes[0]);
    expect((await store.allGrants()).map(item => item.grant)).toEqual([second.grant]);
  });

  it("accepts a push that arrives before the Host's answer, or while the page was paused", async () => {
    const early = host(1); let answer!: () => void; const answered = new Promise<void>(resolve => { answer = resolve; });
    early.start = async () => { early.send(early.of("/start")[0]); early.deliver = false; await answered; };
    const first = enable(early); await wait(() => early.calls.length === 1); await settle(); expect(early.of("/confirm")).toEqual([]);
    answer(); await first; expect(early.of("/confirm")).toHaveLength(1);
    const paused = host(2); paused.deliver = false; const second = enable(paused); await wait(() => paused.calls.length === 1); await settle();
    native.inbox.push({ v: 1, hostId: paused.id, ...pick(paused.of("/start")[0]), code, revoke });
    window.dispatchEvent(new Event("tarocub:push-foreground")); await second; expect(paused.of("/confirm")).toHaveLength(1);
  });

  it.each([
    ["another Host", { hostId: "hub_" + "b".repeat(64) }], ["another grant", { grant: "X".repeat(43) }], ["an earlier attempt", { attempt: "X".repeat(43) }],
    ["a malformed code", { code: "short" }], ["another version", { v: 2 }], ["an unknown field", { extra: true }],
  ])("ignores a verification for %s and reports a timeout without retrying", async (_name, change) => {
    const h = host(), turnOn = vi.fn(async () => {}); h.forge = value => ({ ...value, ...change });
    const result = expect(enable(h, turnOn)).rejects.toThrow("push_verification_timeout");
    await wait(() => h.calls.length === 1 && native.inbox.length === 0); await settle();
    await vi.advanceTimersByTimeAsync(116_000); await result; await settle();
    expect(h.calls.map(call => call.route)).toEqual(["/api/push/official/start"]); expect(turnOn).not.toHaveBeenCalled();
    expect(await store.allGrants()).toEqual([]); expect(native.listeners.size).toBe(0);
  });

  it("shares one verification between repeated requests", async () => {
    const h = host(), turnOn = vi.fn(async () => {}); h.deliver = false;
    const both = Promise.all([enable(h, turnOn), enable(h, turnOn)]); await wait(() => h.calls.length === 1); h.send(h.of("/start")[0]); await both;
    expect(h.of("/start")).toHaveLength(1); expect(turnOn).toHaveBeenCalledTimes(1);
  });

  it.each(["push_gateway_unavailable", "push_gateway_busy", "push_token_rejected", "push_clock_skew"])("passes on %s from the Host and leaves nothing behind", async reason => {
    const h = host(), turnOn = vi.fn(async () => {}); h.start = async () => { throw new HubHttpError(503, reason); };
    await expect(enable(h, turnOn)).rejects.toThrow(reason);
    expect(turnOn).not.toHaveBeenCalled(); expect(await store.allGrants()).toEqual([]); expect(h.calls).toHaveLength(1);
  });

  it("withdraws the permission when the Host does not confirm or refuses to turn alerts on", async () => {
    const h = host(), turnOn = vi.fn(async () => {}); h.confirm = async () => { throw new TypeError("network"); };
    await expect(enable(h, turnOn)).rejects.toThrow("network"); await push.flushOfficialRevocations();
    expect(turnOn).not.toHaveBeenCalled(); expect(native.revokes).toMatchObject([{ grant: h.of("/start")[0].grant }]);
    h.confirm = undefined;
    await expect(enable(h, vi.fn(async () => { throw new HubHttpError(400, "refused"); }))).rejects.toThrow("refused"); await push.flushOfficialRevocations();
    expect(native.revokes).toHaveLength(2); expect(await store.allGrants()).toEqual([]);
  });

  it("keeps the permission when only the last answer was lost, then follows the Host's setting", async () => {
    const h = host(); await expect(enable(h, vi.fn(async () => { throw new TypeError("network"); }))).rejects.toThrow("network");
    expect(await push.officialPushUsable(h.id)).toBe(true); expect(native.revokes).toEqual([]);
    // A report from before the confirmation cannot withdraw it.
    await push.settleDisabledOfficialPush(h.id, Date.now()); expect(await push.officialPushUsable(h.id)).toBe(true);
    await push.settleDisabledOfficialPush(h.id, Date.now() + 1); await push.flushOfficialRevocations();
    expect(native.revokes).toHaveLength(1); expect(await store.allGrants()).toEqual([]);
  });

  it("asks the Host for nothing from an App the service cannot reach or an older shell", async () => {
    const h = host(); app.topic = "com.example.other"; await expect(enable(h)).rejects.toThrow("push_token_rejected");
    app.topic = "com.tarobot.client"; native.listenFails = true; await expect(enable(h)).rejects.toThrow("push_client_outdated");
    expect(h.calls).toEqual([]);
  });

  it("sends a language the service knows", async () => {
    const h = host(); setLocale("ja"); await enable(h); setLocale("en"); await enable(h);
    expect(h.of("/start").map(body => body.locale)).toEqual(["ja", "en"]);
  });
});

describe("turning alerts off", () => {
  it("stops a running verification; a late code can no longer connect the Host", async () => {
    const h = host(), turnOn = vi.fn(async () => {}); h.deliver = false; const result = expect(enable(h, turnOn)).rejects.toThrow("push_verification_cancelled");
    await wait(() => h.calls.length === 1); await push.retireOfficialPush(h.id); await result;
    h.send(h.of("/start")[0]); await settle();
    expect(h.of("/confirm")).toEqual([]); expect(turnOn).not.toHaveBeenCalled(); expect(push.officialPushBusy(h.id)).toBe(false);
  });

  it("repeats a failed withdrawal later, without the Host, until the service accepts it", async () => {
    const h = host(); await enable(h); native.revoke = async () => { throw new Error("offline"); };
    await push.retireOfficialPush(h.id); await push.flushOfficialRevocations();
    expect(native.revokes).toHaveLength(1); expect(await push.officialPushUsable(h.id)).toBe(false);
    await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(1);
    at(60_000); native.revoke = async () => ({ ok: false, status: 503 }); await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(2);
    at(60_000); await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(2);
    at(3 * 60_000); native.revoke = async () => ({ ok: true }); await push.flushOfficialRevocations();
    expect(native.revokes).toHaveLength(3); expect(await store.allGrants()).toEqual([]); expect(h.calls).toHaveLength(2);
  });

  it("asks at most daily after a refusal and stops once the grant has expired", async () => {
    const h = host(); await enable(h); native.revoke = async () => ({ ok: false, status: 403 });
    await push.retireOfficialPush(h.id); await push.flushOfficialRevocations();
    at(23 * HOUR); await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(1);
    at(HOUR); await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(2);
    at(61 * DAY); await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(2); expect(await store.allGrants()).toEqual([]);
  });

  it("withdraws one Host without touching another, and every Host on a reset", async () => {
    const a = host(1), b = host(2), c = host(3); await enable(a); await enable(b); await enable(c);
    await push.retireOfficialPush(a.id); await push.flushOfficialRevocations();
    expect(native.revokes.map(item => item.hostId)).toEqual([a.id]); expect(await push.officialPushUsable(b.id)).toBe(true);
    await push.retireOfficialPush(); await push.flushOfficialRevocations();
    expect(new Set(native.revokes.map(item => item.hostId))).toEqual(new Set([a.id, b.id, c.id]));
  });

  it("withdraws a permission whose App closed while confirming", async () => {
    await store.saveGrant({ grant: "G".repeat(43), hostId: host().id, revoke, phase: "confirming", tokenHash: "", until: Date.now() + DAY, liveAt: 0, tries: 0, nextAt: 0 });
    const stop = push.installOfficialRevocations(); await wait(async () => !(await store.allGrants()).length); stop();
    expect(native.revokes).toMatchObject([{ grant: "G".repeat(43) }]);
  });

  it("does nothing on other platforms", async () => {
    native.platform = "android"; await push.retireOfficialPush(); await push.flushOfficialRevocations(); push.installOfficialRevocations()();
    expect(native.revokes).toEqual([]);
  });
});

describe("keeping alerts connected", () => {
  it("never registers for a Host the user did not turn on from this phone, whatever the Host says", async () => {
    const h = host(); for (const state of ["off", "active", "renew"] as const) expect(await maintain(h, state)).toBe(true);
    await enable(h); await push.retireOfficialPush(h.id); h.calls.length = 0; at(2 * DAY);
    for (const state of ["off", "active", "renew"] as const) await maintain(h, state, nextToken);
    expect(h.calls).toEqual([]);
  });

  it("leaves a self-managed Host to the ordinary token rotation", async () => {
    const h = host(); for (const state of [{}, { officialPush: {} }, { officialPush: { apns: true } }, { officialPush: { apns: { v: 2, state: "active" } } }, null]) expect(await push.maintainOfficialPush(h, state, token, "r", new AbortController().signal)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("does not verify again on every return to the App", async () => {
    const h = host(); await enable(h); h.calls.length = 0;
    for (let day = 0; day < 5; day++) { at(DAY); await maintain(h, "active"); } expect(h.calls).toEqual([]);
  });

  it.each([["renew", token], ["active", nextToken]] as const)("uses a new grant for a lease renewal or token rotation and withdraws the old one afterwards (%s)", async (state, value) => {
    const h = host(); await enable(h); const [first] = h.of("/start"); h.calls.length = 0; at(DAY); h.leaseUntil = Date.now() + 60 * DAY;
    h.confirm = async () => { await settle(); expect(native.revokes).toEqual([]); expect(await store.allGrants()).toContainEqual(expect.objectContaining({ grant: first.grant, phase: "live" })); };
    await maintain(h, state, value); await push.flushOfficialRevocations(); const [start] = h.of("/start");
    expect(start).toMatchObject({ token: value, expectedRevision: "revision-1" }); expect(start.grant).not.toBe(first.grant); expect(start.attempt).not.toBe(first.attempt);
    expect(await store.allGrants()).toMatchObject([{ grant: start.grant, phase: "live", until: h.leaseUntil + DAY, stale: false }]); expect(native.revokes).toMatchObject([{ grant: first.grant }]);
    h.calls.length = 0; at(DAY); await maintain(h, "active", value); expect(h.calls).toEqual([]);
  });

  it("replaces a grant whose ticket was lost and withdraws the old one", async () => {
    const h = host(); await enable(h); const [first] = h.of("/start"); h.calls.length = 0; at(DAY); await maintain(h, "off", nextToken); await push.flushOfficialRevocations();
    const [start] = h.of("/start"); expect(start.grant).not.toBe(first.grant); expect(start.expectedRevision).toBe("revision-1");
    expect(native.revokes).toMatchObject([{ grant: first.grant }]); expect(await store.allGrants()).toMatchObject([{ grant: start.grant, phase: "live" }]);
    // A Host that keeps reporting "off" cannot make the phone verify in a loop.
    h.calls.length = 0; for (let i = 0; i < 5; i++) await maintain(h, "off", nextToken); expect(h.calls).toEqual([]);
  });

  it("backs off after a failure, reports the connection as unusable, and recovers", async () => {
    const h = host(); await enable(h); h.calls.length = 0; at(DAY); h.start = async () => { throw new HubHttpError(429, "push_gateway_busy"); };
    const tries: number[] = [];
    for (let hour = 0; hour < 16; hour++) { const before = h.calls.length; await maintain(h, "active", nextToken); if (h.calls.length > before) tries.push(hour); at(HOUR); }
    expect(tries).toEqual([0, 1, 3, 7, 15]); expect(await push.officialPushUsable(h.id)).toBe(false);
    h.start = undefined; at(DAY); await maintain(h, "active", nextToken); expect(await push.officialPushUsable(h.id)).toBe(true);
  });

  it("keeps the working permission when the Host refuses a renewal", async () => {
    const h = host(); await enable(h); const [first] = h.of("/start"); h.calls.length = 0; at(DAY);
    h.confirm = async () => { throw new HubHttpError(503, "push_gateway_unavailable"); }; await maintain(h, "renew"); await push.flushOfficialRevocations();
    const [failed] = h.of("/start"); expect(native.revokes).toMatchObject([{ grant: failed.grant }]);
    expect(await store.allGrants()).toMatchObject([{ grant: first.grant, phase: "live" }]); expect(await push.officialPushUsable(h.id)).toBe(true);
  });

  const lost: [string, (h: ReturnType<typeof host>, stop: AbortController) => void][] = [
    ["the network dropped", h => { h.confirm = async () => { throw new TypeError("network"); }; }],
    ["a proxy answered instead", h => { h.confirm = async () => { throw new HubHttpError(502, "请求失败"); }; }],
    ["the App disconnected", (h, stop) => { h.confirm = async () => { stop.abort(); throw new DOMException("aborted", "AbortError"); }; }],
  ];
  it.each(lost)("withdraws neither permission when a renewal's answer is lost, then settles it (%s)", async (_name, lose) => {
    const h = host(), stop = new AbortController(); await enable(h); const [first] = h.of("/start"); h.calls.length = 0; at(DAY);
    lose(h, stop); await maintain(h, "renew", token, stop.signal); await push.flushOfficialRevocations(); const [unknown] = h.of("/start");
    // The Host may now hold either ticket.
    expect(native.revokes).toEqual([]); expect((await store.allGrants()).map(item => [item.grant, item.phase]).sort()).toEqual([[first.grant, "live"], [unknown.grant, "confirming"]].sort());
    h.confirm = undefined; h.calls.length = 0; await maintain(h, "active"); expect(h.calls).toEqual([]);
    at(HOUR); await maintain(h, "active"); await push.flushOfficialRevocations(); const [last] = h.of("/start");
    expect(native.revokes.map(item => item.grant).sort()).toEqual([first.grant, unknown.grant].sort()); expect(await store.allGrants()).toMatchObject([{ grant: last.grant, phase: "live" }]);
    h.calls.length = 0; at(DAY); await maintain(h, "active"); expect(h.calls).toEqual([]);
  });

  it("withdraws both permissions of an unanswered renewal when alerts are turned off", async () => {
    for (const off of [(id: string) => push.retireOfficialPush(id), (id: string) => push.settleDisabledOfficialPush(id, Date.now() + 1)]) {
      const h = host(); native.revokes.length = 0; await enable(h); at(DAY); h.confirm = async () => { throw new TypeError("network"); }; await maintain(h, "renew");
      await push.flushOfficialRevocations(); native.revokes.length = 0; expect(await store.allGrants()).toHaveLength(2);
      await off(h.id); await push.flushOfficialRevocations(); expect(native.revokes).toHaveLength(2); expect(await store.allGrants()).toEqual([]);
    }
  });

  it("keeps a renewal the Host confirmed while the App was disconnecting", async () => {
    const h = host(), stop = new AbortController(); await enable(h); h.calls.length = 0; native.revokes.length = 0; at(DAY);
    h.confirm = async () => { stop.abort(); }; await maintain(h, "renew", token, stop.signal); await push.flushOfficialRevocations(); const [start] = h.of("/start");
    expect(await store.allGrants()).toMatchObject([{ grant: start.grant, phase: "live" }]); expect(native.revokes).toHaveLength(1);
  });

  it("lets the caller read the settings again after a concurrent change, without counting an attempt", async () => {
    const h = host(); await enable(h); h.calls.length = 0; at(DAY); h.start = async () => { throw new HubHttpError(409, "push_binding_changed"); };
    await expect(maintain(h, "renew")).rejects.toMatchObject({ status: 409 }); h.start = undefined; await maintain(h, "renew"); expect(h.of("/start")).toHaveLength(2);
    // The Host answers other 409s after a push may have been sent.
    at(2 * HOUR); h.calls.length = 0; h.confirm = async () => { throw new HubHttpError(409, "push_challenge_expired"); };
    await expect(maintain(h, "renew")).resolves.toBe(true); await maintain(h, "renew"); expect(h.of("/start")).toHaveLength(1);
  });

  it("stops with the connection", async () => {
    const h = host(); await enable(h); h.calls.length = 0; at(DAY); h.deliver = false; const stop = new AbortController();
    const running = maintain(h, "renew", token, stop.signal); await wait(() => h.calls.length === 1); stop.abort(); await expect(running).resolves.toBe(true);
    h.send(h.of("/start")[0]); await settle(); expect(h.of("/confirm")).toEqual([]);
    expect(await store.allGrants()).toMatchObject([{ phase: "live" }]);
  });

  it("reconnects on request with a new grant even while automatic attempts wait", async () => {
    const h = host(); await enable(h); const [first] = h.of("/start"); h.calls.length = 0;
    await push.reconnectOfficialPush(h, nextToken, "revision-1", new AbortController().signal);
    expect(h.of("/start")[0]).toMatchObject({ token: nextToken, expectedRevision: "revision-1" }); expect(h.of("/start")[0].grant).not.toBe(first.grant);
    expect(await push.officialPushUsable(h.id)).toBe(true);
  });
});

it("withdraws at the same fixed address the Host uses", () => {
  const swift = readFileSync(new URL("../ios/App/App/OfficialPushCore.swift", import.meta.url), "utf8");
  expect(swift).toContain(`static let endpoint = URL(string: "${PUSH_ORIGIN}${REVOKE_ROUTE}")!`);
});
function pick({ grant, attempt }: { grant: string; attempt: string }) { return { grant, attempt }; }
