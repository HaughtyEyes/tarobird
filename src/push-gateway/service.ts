import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";
import {
  DAY,
  MOBILE_TOPIC,
  PUSH_ORIGIN,
  PUSH_ROUTE,
  REVOKE_ROUTE,
  VERIFY_MS,
  opaque,
  proofText,
  pushEnvelope,
  pushRequest,
  revokeSchema,
  startSchema,
  type PushVerification,
} from "../hub/push/gateway-protocol.js";
import type { PushSender, PushResult } from "../hub/push/providers.js";
import { Consent, Refusal, type Ledger } from "./ledger.js";

type Options = {
  key: Buffer;
  ledger: Ledger;
  verifyPhone: (token: string, topic: string, proof: PushVerification) => Promise<PushResult>;
  send: PushSender;
  audience?: string;
  now?: () => number;
  onDelivery?: (result: PushResult) => void;
};
const digest = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(a), Buffer.from(b)); // fixed-length base64url
const recipient = startSchema.pick({ token: true, grant: true, locale: true });
const challenge = recipient.extend({ code: opaque, attempt: opaque, issued: z.number().int() });
const receipt = recipient.extend({ lease: opaque, until: z.number().int() });
const maxBytes = 12 * 1024;
const skew = 60_000;
const generic = { zh: "有新消息", en: "New message", ja: "新着メッセージがあります" };

// Cheap prefilters before any paid operation. The database separately enforces
// consent, per-device limits and duplicate suppression across restarts.
class Limits {
  private entries = new Map<string, { until: number; count: number }>();
  private nextSweep = 0;
  take(key: string, now: number, limit: number, ms: number) {
    if (now >= this.nextSweep) {
      for (const [k, value] of this.entries) if (value.until <= now) this.entries.delete(k);
      this.nextSweep = now + 10_000;
    }
    const prior = this.entries.get(key);
    if (prior && prior.until > now) return ++prior.count <= limit;
    if (this.entries.size >= 20_000) throw new Refusal(503);
    this.entries.set(key, { until: now + ms, count: 1 });
    return true;
  }
}
function seal(key: Buffer, scope: string, data: object) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(scope));
  return Buffer.concat([iv, cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}
function open(key: Buffer, scope: string, text: string): unknown {
  try {
    const b = Buffer.from(text, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
    cipher.setAAD(Buffer.from(scope));
    cipher.setAuthTag(b.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(b.subarray(12, -16)), cipher.final()]).toString());
  } catch {
    throw new Refusal(403);
  }
}

export function createMobilePushServer(options: Options) {
  if (options.key.length !== 32) throw new Error("push_not_configured");
  const now = options.now ?? Date.now;
  const origin = options.audience ?? PUSH_ORIGIN;
  const derive = (use: string) => Buffer.from(hkdfSync("sha256", options.key, "tarobird-push-v2", origin + "/" + use, 32));
  const key = derive("tickets"),
    consent = new Consent(options.ledger, derive("ledger"));
  const version = digest(key).slice(0, 24) + "_";
  const starts = new Limits(),
    traffic = new Limits(),
    withdrawals = new Limits();
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const reply = (status: number, data: object = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    };
    if (req.method !== "POST" || (req.url !== PUSH_ROUTE && req.url !== REVOKE_ROUTE)) return reply(404);
    if (req.headers["content-type"] !== "application/json" || req.headers["content-encoding"]) return reply(415);
    if (Number(req.headers["content-length"]) > maxBytes) return reply(413);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) return reply(413);
        chunks.push(chunk);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return reply(400);
      }
      const time = now();
      if (req.url === REVOKE_ROUTE) {
        const { hostId, grant, revoke } = revokeSchema.parse(body);
        if (!equal(revoke, consent.tag("revoke", hostId, grant))) return reply(403);
        if (!withdrawals.take("revoke:" + revoke, time, 5, 60_000)) return reply(429);
        await consent.revoke(hostId, grant, time);
        return reply(200, { ok: true });
      }
      const envelope = pushEnvelope.parse(body);
      const bytes = Buffer.from(envelope.key, "base64");
      const host = "hub_" + digest(bytes);
      try {
        const pub = createPublicKey({ key: bytes, type: "spki", format: "der" });
        if (
          pub.asymmetricKeyType !== "ed25519" ||
          !pub.export({ type: "spki", format: "der" }).equals(bytes) ||
          !verify(null, proofText(envelope.request), pub, Buffer.from(envelope.signature, "base64"))
        )
          return reply(403);
      } catch {
        return reply(403);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(envelope.request);
      } catch {
        return reply(400);
      }
      const { at, nonce, device, command: cmd, audience } = pushRequest.parse(parsed);
      if (audience !== origin) return reply(403);
      if (Math.abs(time - at) > skew) return reply(412);
      const scope = host + "/" + device;
      if (cmd.action === "start") {
        const token = cmd.token.toLowerCase();
        if (
          !starts.take(host, time, 10, 60_000) ||
          !starts.take(digest(token), time, 3, 600_000) ||
          !starts.take("all", time, 30, 60_000)
        )
          return reply(429);
        if (!starts.take(host + ":" + nonce, time, 1, 2 * skew + 1)) return reply(403);
        const period = await consent.challenge(host, token, cmd.attempt, time);
        const code = random();
        const { attempt, grant, locale } = cmd;
        const result = await options
          .verifyPhone(token, MOBILE_TOPIC, {
            v: 1,
            hostId: host,
            attempt,
            grant,
            code,
            revoke: consent.tag("revoke", host, grant),
          })
          .catch(() => "retry");
        if (result === "gone" || result === "rejected") {
          // Provider-rejected registrations must not exhaust other phones' daily
          // allowance. Keep the source, phone and per-minute work limits intact.
          await consent.rejectChallenge(period);
          return reply(422);
        }
        if (result !== "sent") return reply(503);
        return reply(200, { challenge: seal(key, "verify/" + scope, { token, grant, attempt, locale, code, issued: time }) });
      }
      if (cmd.action === "confirm") {
        const proof = challenge.parse(open(key, "verify/" + scope, cmd.challenge));
        if (proof.attempt !== cmd.attempt || !equal(proof.code, cmd.code)) return reply(403);
        const { token, grant, locale, issued } = proof;
        const lease = random();
        const until = await consent.authorize(host, grant, issued, lease, time);
        return reply(200, { ticket: version + seal(key, "send/" + scope, { token, grant, locale, lease, until }), leaseUntil: until });
      }
      if (!cmd.ticket.startsWith(version)) return reply(200, { result: "unconfigured" });
      const { token, grant, lease, locale, until } = receipt.parse(open(key, "send/" + scope, cmd.ticket.slice(version.length)));
      if (!traffic.take("bound:" + lease, time, 90, 60_000)) return reply(429);
      if (!traffic.take("nonce:" + host + ":" + nonce, time, 1, 2 * skew + 1)) return reply(403);
      if (until <= time) return reply(200, { result: "gone" });
      if (cmd.action === "cancel") {
        await consent.revoke(host, grant, time, lease);
        return reply(200, { ok: true });
      }
      const event = cmd.event;
      if (event.at > time + skew || time - event.at > DAY) return reply(200, { result: "rejected" });
      try {
        await consent.reserve(host, grant, lease, token, event.id, time);
      } catch (e) {
        if (e instanceof Refusal && e.status === 410) return reply(200, { result: "gone" });
        if (e instanceof Refusal && e.status === 409) return reply(200, { result: "retry" });
        if (e instanceof Refusal && e.status === 208) return reply(200, { result: "sent" });
        throw e;
      }
      const result = await options
        .send(
          { provider: "apns", token, topic: MOBILE_TOPIC },
          {
            ...event,
            hostId: host,
            title: "TaroCub",
            body: generic[locale],
            kind: "answer",
          }
        )
        .catch(() => "retry" as const);
      options.onDelivery?.(result);
      if (result === "gone") await consent.revoke(host, grant, now(), lease);
      else {
        // Once Apple accepts, do not ask the Host to resend solely because
        // the final ledger write failed. The original reservation still holds.
        await consent.finish(host, token, event.id, time, result === "sent").catch(() => {});
      }
      return reply(200, { result });
    } catch (e) {
      // Never return or log a provider error, payload, token or validation diagnostic.
      return reply(e instanceof Refusal ? e.status : e instanceof z.ZodError ? 400 : 503);
    }
  });
  server.maxConnections = 128;
  return server;
}
