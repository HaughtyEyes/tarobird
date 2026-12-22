import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { HubAuth } from "../auth.js";
import { HubError } from "../errors.js";
import type { PushConfig, PushResult } from "./providers.js";
import type { PushPayload } from "../../client-protocol/push.js";
import {
  command,
  confirmSchema,
  DAY,
  LEASE,
  PUSH_ORIGIN,
  PUSH_ROUTE,
  resultSchema,
  startSchema,
  storedPush,
  ticketRecord,
  ticketSchema,
  type TicketRecord,
  VERIFY_MS,
} from "./gateway-protocol.js";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const response = z.object({ ticket: ticketSchema, leaseUntil: z.number().int() }).strict();
const startResponse = z.object({ challenge: ticketSchema }).strict();
type Pending = { revision: string | null; attempt: string; until: number; challenge?: string; confirming?: boolean };
const changed = () => new HubError("push_binding_changed", 409);
const expired = () => new HubError("push_challenge_expired", 409);

export class MobileGateway {
  readonly active: boolean;
  readonly binding: string;
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly auth: Pick<HubAuth, "signMobilePush" | "publicKey">,
    config: PushConfig = {},
    private readonly origin = PUSH_ORIGIN
  ) {
    this.active = !config.apns && config.officialApns !== false;
    this.binding = "apns@" + digest(origin);
  }

  private matches(sub: TicketRecord, deviceId: string) {
    return this.active && digest(this.origin) === sub.gateway && digest(deviceId) === sub.device;
  }
  read(raw: string | null, deviceId: string) {
    if (!raw) return;
    try {
      const sub = ticketRecord.parse(JSON.parse(raw));
      if (this.matches(sub, deviceId)) return sub;
    } catch {
      /* Self-managed or stale record. */
    }
  }
  capability(raw: string | null, deviceId: string) {
    const sub = this.read(raw, deviceId);
    if (!sub || sub.leaseUntil <= Date.now()) return { v: 1, state: "off" };
    return { v: 1, state: sub.leaseUntil - Date.now() <= 30 * DAY ? "renew" : "active", leaseUntil: sub.leaseUntil };
  }
  describe(binding: string, raw: string | null, deviceId: string) {
    if (binding === this.binding && this.active)
      return { provider: "apns", subscribed: this.capability(raw, deviceId).state !== "off" };
    if (!["apns", "fcm", "webpush", "unifiedpush"].includes(binding) || (binding === "apns" && this.active)) return;
    const sub = storedPush.safeParse(safeJson(raw));
    return { provider: binding, subscribed: sub.success && !("ticket" in sub.data) && sub.data.provider === binding };
  }
  private async call(device: string, op: z.infer<typeof command>) {
    try {
      const request = JSON.stringify({
        audience: this.origin,
        device,
        at: Date.now(),
        nonce: randomBytes(24).toString("base64url"),
        command: op,
      });
      const res = await fetch(this.origin + PUSH_ROUTE, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(18_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: this.auth.publicKey, signature: this.auth.signMobilePush(request), request }),
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        if (res.status === 429) throw new HubError("push_gateway_busy", 429);
        if (res.status === 410 || (op.action === "confirm" && (res.status === 403 || res.status === 409))) throw expired();
        if (res.status === 422) throw new HubError("push_token_rejected", 422);
        if (res.status === 412) throw new HubError("push_clock_skew", 409);
        throw new Error();
      }
      let data = "";
      for await (const chunk of res.body) {
        if (data.length + chunk.length > 8192) throw new Error();
        data += Buffer.from(chunk).toString("ascii");
      }
      return JSON.parse(data) as unknown;
    } catch (e) {
      if (e instanceof HubError) throw e;
      throw new HubError("push_gateway_unavailable", 503);
    }
  }
  invalidate(deviceId: string) {
    this.pending.delete(deviceId);
  }
  // The authenticated Host DB queue only guards the snapshot and final write.
  // In-flight network calls can never hold the queue or override a later opt-out.
  prepare(deviceId: string, revision: string | null, input: z.infer<typeof startSchema>) {
    if (!this.active) throw new HubError("push_subscription_not_allowed");
    const item: Pending = { revision, attempt: input.attempt, until: Date.now() + VERIFY_MS };
    this.pending.set(deviceId, item);
    const { expectedRevision: _, ...params } = input;
    return async () => {
      try {
        const result = startResponse.safeParse(await this.call(digest(deviceId), { action: "start", ...params }));
        if (!result.success) throw new HubError("push_gateway_unavailable", 503);
        if (this.pending.get(deviceId) !== item) throw changed();
        item.challenge = result.data.challenge;
      } catch (e) {
        if (this.pending.get(deviceId) === item) this.invalidate(deviceId);
        throw e;
      }
    };
  }
  async confirm(deviceId: string, input: z.infer<typeof confirmSchema>) {
    const item = this.pending.get(deviceId);
    if (!item?.challenge || item.attempt !== input.attempt || item.until <= Date.now() || item.confirming) throw expired();
    item.confirming = true;
    const device = digest(deviceId);
    const result = response.safeParse(await this.call(device, { action: "confirm", ...input, challenge: item.challenge }));
    if (!result.success || result.data.leaseUntil <= Date.now() || result.data.leaseUntil > Date.now() + LEASE + 60_000)
      throw new HubError("push_gateway_unavailable", 503);
    const record: TicketRecord = { provider: "apns", gateway: digest(this.origin), device, ...result.data };
    return {
      record,
      check: (revision: string | null) => {
        if (this.pending.get(deviceId) !== item || item.revision !== revision) throw changed();
        this.invalidate(deviceId);
      },
    };
  }
  async cancel(sub: TicketRecord) {
    // The phone also revokes directly, including when the Host is offline.
    await this.call(sub.device, { action: "cancel", ticket: sub.ticket }).catch(() => {});
  }
  async send(sub: TicketRecord, payload: PushPayload, deviceId: string): Promise<PushResult> {
    if (!this.matches(sub, deviceId)) return "unconfigured";
    if (sub.leaseUntil <= Date.now()) return "gone";
    const { id, messageId, conversationId, at } = payload;
    try {
      const outcome = resultSchema.parse(
        await this.call(sub.device, { action: "notify", ticket: sub.ticket, event: { id, messageId, conversationId, at } })
      ).result;
      // A valid response with an unknown ticket generation requires the phone
      // to verify again. Transport failures still retry the same ticket.
      return outcome === "unconfigured" ? "gone" : outcome;
    } catch {
      return "retry";
    }
  }
}

function safeJson(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
}
