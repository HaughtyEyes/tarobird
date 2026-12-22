import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { nativeApnsTopic } from "./apns-topic.js";
import { HubHttpError } from "./http-error.js";
import { getLocale } from "./i18n.js";
import { allGrants, forgetGrant, liveGrant, retireGrants, saveGrant, updateGrant, type OfficialGrant } from "./official-push-store.js";
import { observeVerification, officialPushSupported, readVerification, withdrawGrant, type Verification, type VerificationTarget } from "./official-push-native.js";
import { PUSH_FOREGROUND_EVENT } from "./push-maintenance.js";
import { runtimeHostId } from "./runtime-host-id.js";

/** The TaroBird push service lets a self-managed Host notify this phone without
 * its own APNs key. A Host gets that ability only after this phone, for one
 * operation the user started, received a silent push naming the same Host,
 * grant and attempt. Nothing visible is sent before that. */
export const OFFICIAL_PUSH_TOPIC = "com.tarobot.client";
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The service accepts a code for 120 s; leave time to send it back. */
const VERIFY_MS = 115_000;
const REQUEST_MS = 30_000;
/** Covers the service's 60-day lease until the Host reports the real one. */
const KEEP_MS = 61 * DAY;

type Connection = {
  identity: { hubPublicKey?: string };
  http(route: string, init?: RequestInit): Promise<unknown>;
};
const capabilitySchema = z.object({ v: z.literal(1), state: z.enum(["off", "active", "renew"]), leaseUntil: z.number().int().positive().optional() });
export type OfficialApns = z.infer<typeof capabilitySchema>;
/** Present only while the Host uses the TaroBird push service for APNs. */
export function officialApns(state: unknown): OfficialApns | undefined {
  const value = state && typeof state === "object" ? (state as { officialPush?: { apns?: unknown } | null }).officialPush?.apns : undefined;
  const parsed = capabilitySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const confirmedSchema = z.object({ ok: z.literal(true), leaseUntil: z.number().int().positive() });
const randomId = () => {
  let binary = ""; for (const byte of crypto.getRandomValues(new Uint8Array(32))) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const hashToken = (token: string) => bytesToHex(sha256(new TextEncoder().encode(token.toLowerCase())));
const cancelled = () => new Error("push_verification_cancelled");
const pushLocale = () => { const locale: string = getLocale(); return locale === "zh" || locale === "ja" ? locale : "en"; };
const autoWait = (tries: number) => Math.min(DAY, HOUR * 2 ** tries);
const withdrawWait = (tries: number) => Math.min(DAY, 60_000 * 4 ** tries);

/** One verification at a time per Host; a second request shares its result
 * instead of sending the phone another silent push. */
const operations = new Map<string, { controller: AbortController; done: Promise<void> }>();
/** Grants whose verification is running now, so cleanup leaves them alone. */
const verifying = new Set<string>();
export function officialPushBusy(hostId: string): boolean { return operations.has(hostId); }
function operate(hostId: string, work: (signal: AbortSignal) => Promise<void>, stopped?: AbortSignal): Promise<void> {
  const running = operations.get(hostId); if (running) return running.done;
  const controller = new AbortController(), signal = stopped ? anySignal([controller.signal, stopped]) : controller.signal;
  const entry = { controller, done: Promise.resolve() };
  entry.done = (async () => {
    try { await work(signal); }
    catch (error) {
      if (signal.aborted) throw cancelled();
      // A request that ran out of time says nothing useful by itself.
      throw error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name) ? new Error("push_gateway_unavailable") : error;
    } finally { if (operations.get(hostId) === entry) operations.delete(hostId); }
  })();
  operations.set(hostId, entry); return entry.done;
}

/** Listening starts before the Host is asked: the silent push may arrive before
 * the Host's own answer does. iOS may deliver it while the App is in the
 * background, where timers sleep, so returning to the App checks again. */
async function awaitVerification(target: VerificationTarget, signal: AbortSignal): Promise<{ result: Promise<Verification>; stop: () => void }> {
  const deadline = Date.now() + VERIFY_MS;
  let settled = false, check = () => {};
  const unobserve = await observeVerification(() => check()).catch(() => { throw new Error("push_client_outdated"); });
  let stop = () => {};
  const result = new Promise<Verification>((resolve, reject) => {
    const finish = (settle: () => void) => { if (settled) return; stop(); settle(); };
    const aborted = () => finish(() => reject(cancelled()));
    check = () => {
      if (settled) return;
      if (Date.now() >= deadline) { finish(() => reject(new Error("push_verification_timeout"))); return; }
      void readVerification(target).then(value => { if (value) finish(() => resolve(value)); }, () => undefined);
    };
    const timer = setTimeout(() => check(), VERIFY_MS + 50);
    stop = () => { if (settled) return; settled = true; clearTimeout(timer); unobserve(); signal.removeEventListener("abort", aborted); window.removeEventListener(PUSH_FOREGROUND_EVENT, check); };
    signal.addEventListener("abort", aborted, { once: true }); window.addEventListener(PUSH_FOREGROUND_EVENT, check);
    if (signal.aborted) aborted(); else check();
  });
  result.catch(() => undefined);
  return { result, stop };
}

/** Asks the Host to have this phone verified and answers with the code that
 * arrives. `keep` stores the withdrawal code before the Host can get a ticket. */
async function verify(connection: Connection, target: { hostId: string; grant: string }, token: string, signal: AbortSignal, keep: (revoke: string) => Promise<void>, expectedRevision?: string): Promise<number> {
  const attempt = randomId(), request = () => anySignal([signal, timeoutSignal(REQUEST_MS)]);
  const waiting = await awaitVerification({ ...target, attempt }, signal);
  try {
    await connection.http("/api/push/official/start", { method: "POST", signal: request(), body: JSON.stringify({ token, topic: OFFICIAL_PUSH_TOPIC, locale: pushLocale(), grant: target.grant, attempt, ...(expectedRevision ? { expectedRevision } : {}) }) });
    const { code, revoke } = await waiting.result;
    await keep(revoke); signal.throwIfAborted();
    const confirmed = confirmedSchema.safeParse(await connection.http("/api/push/official/confirm", { method: "POST", signal: request(), body: JSON.stringify({ attempt, code }) }));
    if (!confirmed.success) throw new Error("push_gateway_unavailable");
    return confirmed.data.leaseUntil;
  } finally { waiting.stop(); }
}
const renewedGrant = (token: string, leaseUntil: number): Partial<OfficialGrant> => ({ phase: "live", tokenHash: hashToken(token), until: leaseUntil + DAY, liveAt: Date.now(), stale: false, tries: 0, nextAt: Date.now() + HOUR });
/** A definite refusal; a lost answer is settled later from the Host's state. */
const refused = (error: unknown) => error instanceof HubHttpError && error.status >= 400 && error.status !== 408;

/** Verifies this phone under a new grant. `turnOn` is the user's own switch. */
function establish(connection: Connection, input: { token: () => Promise<string>; revision?: string; turnOn?: () => Promise<void>; stopped?: AbortSignal }): Promise<void> {
  const hostId = runtimeHostId(connection.identity.hubPublicKey!);
  return operate(hostId, async signal => {
    if (await nativeApnsTopic() !== OFFICIAL_PUSH_TOPIC) throw new Error("push_token_rejected");
    const token = await input.token(); signal.throwIfAborted();
    const grant = randomId(); let usable = false; verifying.add(grant);
    try {
      const leaseUntil = await verify(connection, { hostId, grant }, token, signal, revoke => saveGrant({ grant, hostId, revoke, phase: "confirming", tokenHash: hashToken(token), until: Date.now() + KEEP_MS, liveAt: 0, tries: 0, nextAt: 0 }), input.revision);
      if (!await updateGrant(grant, "confirming", renewedGrant(token, leaseUntil))) throw cancelled();
      signal.throwIfAborted();
      if (input.turnOn) try { await input.turnOn(); } catch (error) { usable = !refused(error); throw error; }
      usable = true;
      await retireGrants(item => item.hostId === hostId && item.grant !== grant);
    } finally {
      verifying.delete(grant);
      if (!usable) await retireGrants(item => item.grant === grant).catch(() => undefined);
      void flushOfficialRevocations();
    }
  }, input.stopped);
}

/** The user turned alerts on. Every time is a new permission. */
export function enableOfficialPush(connection: Connection, token: () => Promise<string>, turnOn: () => Promise<void>): Promise<void> {
  return establish(connection, { token, turnOn });
}
/** The user asked to reconnect alerts that are still on. */
export function reconnectOfficialPush(connection: Connection, token: string, revision: string, stopped: AbortSignal): Promise<void> {
  return establish(connection, { token: async () => token, revision, stopped });
}

/** Keeps an existing permission working after the App opens or reconnects. It
 * runs only for a Host the user turned on from this phone: a Host's own claim
 * that alerts are on is never enough. Most calls end without a verification;
 * attempts are at least an hour apart and back off to once a day.
 * Returns false when the Host is self-managed and expects the token itself. */
export async function maintainOfficialPush(connection: Connection, state: unknown, token: string, revision: string, stopped: AbortSignal): Promise<boolean> {
  const apns = officialApns(state); if (!apns) return false;
  const hostId = runtimeHostId(connection.identity.hubPublicKey!), live = await liveGrant(hostId);
  if (!live || operations.has(hostId) || await nativeApnsTopic() !== OFFICIAL_PUSH_TOPIC) return true;
  const replaced = live.tokenHash !== hashToken(token), now = Date.now();
  if (replaced !== !!live.stale) await updateGrant(live.grant, "live", { stale: replaced });
  if (apns.state === "active" && !replaced || now < live.nextAt || stopped.aborted) return true;
  // Recorded first: closing the App during an attempt still counts as one.
  await updateGrant(live.grant, "live", { tries: live.tries + 1, nextAt: now + autoWait(live.tries) });
  try {
    // The service cancels a grant whose token stopped working, so a lost ticket
    // needs a new one. A ticket that still works keeps its grant.
    if (apns.state === "off") await establish(connection, { token: async () => token, revision, stopped });
    else await operate(hostId, async signal => {
      const leaseUntil = await verify(connection, live, token, signal, async revoke => { if (!await updateGrant(live.grant, "live", { revoke })) throw cancelled(); }, revision);
      await updateGrant(live.grant, "live", renewedGrant(token, leaseUntil));
    }, stopped);
  } catch (error) {
    // Refused before any push was sent: read the current settings once more.
    if (error instanceof HubHttpError && error.code === "push_binding_changed") {
      await updateGrant(live.grant, "live", { tries: live.tries, nextAt: live.nextAt }); throw error;
    }
  }
  return true;
}

/** Whether this phone still holds the permission the Host reports as active. */
export async function officialPushUsable(hostId: string): Promise<boolean> {
  const live = await liveGrant(hostId); return !!live && !live.stale;
}
/** Withdraws this phone's permission: alerts turned off, Host removed (even
 * while offline), or this device reset. Only saving the request can fail; the
 * request itself is repeated until it succeeds or the grant has expired. */
export async function retireOfficialPush(hostId?: string): Promise<void> {
  if (!officialPushSupported()) return;
  for (const [id, operation] of operations) if (!hostId || id === hostId) { operation.controller.abort(); operations.delete(id); }
  await retireGrants(item => !hostId || item.hostId === hostId);
  void flushOfficialRevocations();
}
/** The Host reports alerts off: finishes a switch-off whose cleanup was cut
 * short. `seenAt` protects a permission confirmed after that report. */
export async function settleDisabledOfficialPush(hostId: string, seenAt: number): Promise<void> {
  if (!officialPushSupported() || operations.has(hostId)) return;
  if (await retireGrants(item => item.hostId === hostId && item.phase === "live" && item.liveAt < seenAt)) void flushOfficialRevocations();
}

let flushing: Promise<void> | undefined, again = false;
export function flushOfficialRevocations(): Promise<void> {
  if (!officialPushSupported()) return Promise.resolve();
  again = true;
  return flushing ??= (async () => {
    try { while (again) { again = false; await withdrawDue(); } }
    catch { /* Storage or bridge unavailable: the saved requests stay for the next start. */ }
    finally { flushing = undefined; }
  })();
}
async function withdrawDue(): Promise<void> {
  // Left by an App that closed while confirming; the user never got the result.
  await retireGrants(item => item.phase === "confirming" && !verifying.has(item.grant));
  for (const item of await allGrants()) {
    if (item.phase !== "revoking") continue;
    const now = Date.now();
    if (item.until <= now) { await forgetGrant(item.grant); continue; }
    if (item.nextAt > now) continue;
    const { ok, status = 0 } = await withdrawGrant({ hostId: item.hostId, grant: item.grant, revoke: item.revoke }).catch(() => ({ ok: false, status: 0 }));
    if (ok) await forgetGrant(item.grant);
    // The same refused request will not start working in a minute.
    else await updateGrant(item.grant, "revoking", { tries: item.tries + 1, nextAt: now + ([400, 403, 404].includes(status) ? DAY : withdrawWait(item.tries)) });
  }
}
/** Started once with the App, before any Host is connected or even paired. */
export function installOfficialRevocations(): () => void {
  if (!officialPushSupported()) return () => undefined;
  const flush = () => { void flushOfficialRevocations(); };
  window.addEventListener(PUSH_FOREGROUND_EVENT, flush); window.addEventListener("online", flush); flush();
  return () => { window.removeEventListener(PUSH_FOREGROUND_EVENT, flush); window.removeEventListener("online", flush); };
}
