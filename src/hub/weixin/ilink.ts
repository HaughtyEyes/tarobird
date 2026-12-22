import { randomBytes } from "node:crypto";
import { z } from "zod";

/** Client for Tencent's published iLink Bot protocol, following the rules for
 * hosts other than OpenClaw in Tencent/openclaw-weixin docs/protocol_zh_CN.md:
 * the protocol generation first, this product and its version as the suffix. */
const ILINK_VERSION = "3.0.0";
const ILINK_CLIENT_VERSION = String(3 << 16);
const ILINK_APP_ID = "bot";
const ILINK_BOT_TYPE = "3";
export const ILINK_HOST = "https://ilinkai.weixin.qq.com";
export const ILINK_SESSION_EXPIRED = -14;

const REQUEST_TIMEOUT_MS = 15_000;
const LONG_POLL_TIMEOUT_MS = 35_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type IlinkErrorKind = "aborted" | "timeout" | "unreachable" | "network" | "refused" | "protocol" | "untrusted_address";
/** Carries no URL, body, token or identifier, so it is safe to report. */
export class IlinkError extends Error {
  constructor(readonly kind: IlinkErrorKind, readonly code?: number) { super(`weixin_${kind}`); this.name = "IlinkError"; }
  /** The connection or the server failed for now; asking again may work. */
  get passing(): boolean { return this.kind === "network" || this.kind === "unreachable" || this.kind === "refused" && this.code !== undefined && this.code >= 500 && this.code < 600; }
}

/** The token is only ever sent to Tencent's own WeChat hosts over HTTPS,
 * whatever address a response names. */
export function trustedIlinkOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value.includes("://") ? value : `https://${value}`); } catch { throw new IlinkError("untrusted_address"); }
  const trusted = url.protocol === "https:" && !url.username && !url.password && !url.port && /^(?:[a-z0-9-]+\.)*weixin\.qq\.com$/.test(url.hostname);
  if (!trusted) throw new IlinkError("untrusted_address");
  return url.origin;
}

/** message_id is a uint64: read it as text, before rounding. */
export function parseIlinkJson(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source) ? context.source : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

const text = (max: number) => z.string().max(max);
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().transform((value) => value ?? undefined);
const idText = z.union([z.string().max(64), z.number()]).nullish().transform((value) => value === null || value === undefined || value === "" ? undefined : String(value));

const qrSchema = z.object({ qrcode: text(2_048).min(1), qrcode_img_content: text(2_048).min(1) });
const qrStatusSchema = z.object({
  status: text(64), bot_token: optional(text(4_096)), ilink_bot_id: optional(text(256)), baseurl: optional(text(512)),
  ilink_user_id: optional(text(256)), redirect_host: optional(text(512)),
});
const outcomeSchema = z.object({ ret: optional(z.number()), errcode: optional(z.number()) });
const sentSchema = outcomeSchema.extend({ message_id: idText });
const updatesSchema = outcomeSchema.extend({ msgs: optional(z.array(z.unknown()).max(1_000)), get_updates_buf: optional(text(256 * 1024)), longpolling_timeout_ms: optional(z.number()) });
const itemSchema = z.object({ type: optional(z.number()), text_item: optional(z.object({ text: optional(z.string()) })), ref_msg: z.unknown().optional() });
const messageSchema = z.object({
  message_id: idText, from_user_id: optional(text(256)), to_user_id: optional(text(256)), group_id: optional(text(256)),
  message_type: optional(z.number()), message_state: optional(z.number()), create_time_ms: idText, delete_time_ms: idText,
  item_list: optional(z.array(itemSchema).max(100)), context_token: optional(text(16 * 1024)),
});

/** A finished message the linked person sent to this ClawBot, and nothing else.
 * What it quotes is only marked: quoted words are not theirs to act on. */
export type IlinkMessage = { id: string; createdAt: number; text: string; quotes: boolean; contextToken?: string };
export type IlinkQrStatus =
  | { status: "wait" | "scanned" | "expired" | "pin_required" | "pin_blocked" | "already_linked" }
  | { status: "redirect"; origin: string }
  | { status: "confirmed"; credentials: IlinkCredentials };
export type IlinkCredentials = { origin: string; token: string; accountId: string; userId: string };
/** `unreadable`: messages from the linked person without a usable id or time. */
export type IlinkUpdates = { messages: IlinkMessage[]; unreadable: number; cursor?: string; pollTimeoutMs?: number };

const USER_MESSAGE = 1, STILL_WRITING = 1, TEXT_ITEM = 1;
function readMessage(raw: unknown, credentials: IlinkCredentials): IlinkMessage | "ignored" | "unreadable" {
  const parsed = messageSchema.safeParse(raw);
  if (!parsed.success) return (raw as { from_user_id?: unknown } | null)?.from_user_id === credentials.userId ? "unreadable" : "ignored";
  const message = parsed.data;
  if (message.from_user_id !== credentials.userId || message.group_id || message.message_type !== USER_MESSAGE) return "ignored";
  if (message.to_user_id && message.to_user_id !== credentials.accountId) return "ignored";
  if (message.message_state === STILL_WRITING || message.delete_time_ms && message.delete_time_ms !== "0") return "ignored";
  const createdAt = Number(message.create_time_ms);
  if (!message.message_id || message.message_id === "0" || !Number.isSafeInteger(createdAt) || createdAt <= 0) return "unreadable";
  const items = message.item_list ?? [];
  return {
    id: message.message_id, createdAt, contextToken: message.context_token, quotes: items.some((item) => !!item.ref_msg),
    text: items.flatMap((item) => (item.type === TEXT_ITEM ? item.text_item?.text?.trim() : undefined) || []).join("\n"),
  };
}

export class IlinkClient {
  private clockOffset = 0;
  constructor(private readonly options: { version: string | (() => Promise<string>); fetch?: typeof fetch; requestTimeoutMs?: number; longPollTimeoutMs?: number }) {}

  /** Tencent's clock as last seen. Message times come from there, so this
   * computer's own clock must not decide which messages are new. */
  serverNow(): number { return Date.now() + this.clockOffset; }

  async createQr(input: { requirePin?: boolean; signal: AbortSignal }): Promise<{ id: string; content: string }> {
    const body = { local_token_list: [], ...(input.requirePin ? { bot_spam_business_data: Buffer.from(JSON.stringify({ verify_pin: 1 })).toString("base64") } : {}) };
    const result = await this.request(ILINK_HOST, `/ilink/bot/get_bot_qrcode?bot_type=${ILINK_BOT_TYPE}`, { body, signal: input.signal }, qrSchema);
    return { id: result.qrcode, content: result.qrcode_img_content };
  }

  async readQr(input: { origin: string; id: string; pin?: string; signal: AbortSignal }): Promise<IlinkQrStatus> {
    const query = new URLSearchParams({ qrcode: input.id, ...(input.pin ? { verify_code: input.pin } : {}) });
    const result = await this.request(input.origin, `/ilink/bot/get_qrcode_status?${query}`, { signal: input.signal, timeoutMs: this.options.longPollTimeoutMs ?? LONG_POLL_TIMEOUT_MS }, qrStatusSchema);
    if (result.status.includes("need_verifycode")) return { status: "pin_required" };
    switch (result.status) {
      case "wait": return { status: "wait" };
      case "scaned": return { status: "scanned" };
      case "expired": return { status: "expired" };
      case "verify_code_blocked": return { status: "pin_blocked" };
      case "binded_redirect": return { status: "already_linked" };
      case "scaned_but_redirect": return result.redirect_host ? { status: "redirect", origin: trustedIlinkOrigin(result.redirect_host) } : { status: "scanned" };
      case "confirmed": {
        // Without the scanning account there is nobody to limit replies to.
        if (!result.bot_token || !result.ilink_bot_id || !result.ilink_user_id) throw new IlinkError("protocol");
        return { status: "confirmed", credentials: { origin: trustedIlinkOrigin(result.baseurl || input.origin), token: result.bot_token, accountId: result.ilink_bot_id, userId: result.ilink_user_id } };
      }
      default: throw new IlinkError("protocol");
    }
  }

  async getUpdates(credentials: IlinkCredentials, input: { cursor: string; timeoutMs?: number; signal: AbortSignal }): Promise<IlinkUpdates> {
    try {
      const result = await this.call(credentials, "/ilink/bot/getupdates", { get_updates_buf: input.cursor }, { signal: input.signal, timeoutMs: input.timeoutMs ?? this.options.longPollTimeoutMs ?? LONG_POLL_TIMEOUT_MS }, updatesSchema);
      const read = (result.msgs ?? []).map((raw) => readMessage(raw, credentials));
      return {
        messages: read.filter((item) => typeof item === "object"), unreadable: read.filter((item) => item === "unreadable").length,
        cursor: result.get_updates_buf || undefined, pollTimeoutMs: result.longpolling_timeout_ms,
      };
    } catch (error) {
      // A long poll that brought nothing.
      if (error instanceof IlinkError && error.kind === "timeout") return { messages: [], unreadable: 0 };
      throw error;
    }
  }

  /** Resolves only when the server says it took the message. */
  async sendText(credentials: IlinkCredentials, input: { text: string; contextToken?: string; clientId: string; signal: AbortSignal }): Promise<void> {
    const result = await this.call(credentials, "/ilink/bot/sendmessage", {
      msg: {
        from_user_id: "", to_user_id: credentials.userId, client_id: input.clientId, message_type: 2, message_state: 2,
        ...(input.contextToken ? { context_token: input.contextToken } : {}), item_list: [{ type: 1, text_item: { text: input.text } }],
      },
    }, { signal: input.signal }, sentSchema);
    if (result.ret !== 0 && !result.message_id) throw new IlinkError("protocol");
  }

  async notify(credentials: IlinkCredentials, state: "start" | "stop", signal: AbortSignal): Promise<void> {
    await this.call(credentials, `/ilink/bot/msg/notify${state}`, {}, { signal }, outcomeSchema);
  }

  private async identity(): Promise<{ channel_version: string; bot_agent: string }> {
    const given = typeof this.options.version === "string" ? this.options.version : await this.options.version();
    const version = /^[A-Za-z0-9_.+-]{1,32}$/.test(given) ? given : "0";
    return { channel_version: `${ILINK_VERSION}/tarobird-${version}`, bot_agent: `TaroBird/${version}` };
  }
  private async call<T extends { ret?: number; errcode?: number }>(credentials: IlinkCredentials, path: string, body: object, options: { signal: AbortSignal; timeoutMs?: number }, schema: z.ZodType<T>): Promise<T> {
    const result = await this.request(credentials.origin, path, { ...options, token: credentials.token, body: { ...body, base_info: await this.identity() } }, schema);
    const code = result.errcode || result.ret;
    if (code) throw new IlinkError("refused", result.ret === ILINK_SESSION_EXPIRED ? ILINK_SESSION_EXPIRED : code);
    return result;
  }

  private async request<T>(origin: string, path: string, options: { body?: object; token?: string; signal: AbortSignal; timeoutMs?: number }, schema: z.ZodType<T>): Promise<T> {
    const url = `${trustedIlinkOrigin(origin)}${path}`;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    const failure = (error: unknown): IlinkError => {
      if (options.signal.aborted) return new IlinkError("aborted");
      if (error instanceof IlinkError) return error;
      if (timeout.aborted) return new IlinkError("timeout");
      const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
      // Nothing was sent when the connection itself could not be made.
      return new IlinkError(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(String(cause)) ? "unreachable" : "network");
    };
    if (options.signal.aborted) throw new IlinkError("aborted");
    let body: string;
    try {
      const response = await (this.options.fetch ?? fetch)(url, {
        method: options.body ? "POST" : "GET", redirect: "error", signal: AbortSignal.any([options.signal, timeout]),
        headers: {
          "iLink-App-Id": ILINK_APP_ID, "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
          ...(options.body ? { "Content-Type": "application/json", AuthorizationType: "ilink_bot_token", "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64") } : {}),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      });
      const date = Date.parse(response.headers.get("date") ?? "");
      if (Number.isFinite(date)) this.clockOffset = date - Date.now();
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new IlinkError("refused", response.status); }
      body = await readBounded(response);
    } catch (error) { throw failure(error); }
    let value: unknown;
    // Some calls succeed with an empty body.
    try { value = body.trim() ? parseIlinkJson(body) : {}; } catch { throw new IlinkError("protocol"); }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new IlinkError("protocol");
    return parsed.data;
  }
}

async function readBounded(response: Response): Promise<string> {
  const chunks: Uint8Array[] = []; let size = 0;
  if (!response.body) return "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new IlinkError("protocol");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
