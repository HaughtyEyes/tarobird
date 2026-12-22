import { z } from "zod";

export const HOST_WEIXIN_CAPABILITY = "host-weixin.v1";
export const HOST_WEIXIN_PATH = "/api/host-weixin";

const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const localeSchema = z.enum(["zh", "en", "ja"]);

/** What a linked WeChat account may do directly: chat, read text files of one
 * chosen folder and add new documents to it. Any other mode needs its own
 * separately authorized executor; a stored link never gains one by itself. */
export const weixinModeSchema = z.enum(["scoped"]);
export type WeixinMode = z.infer<typeof weixinModeSchema>;
export const WEIXIN_REQUEST_LIMIT = 20;

export const weixinCommandSchema = z.discriminatedUnion("action", [
  /** requirePin asks WeChat to show a number that must be typed on this computer. */
  z.object({ action: z.literal("connect"), botId: idSchema, locale: localeSchema, requirePin: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("verify"), attemptId: z.uuid(), pin: z.string().regex(/^\d{1,12}$/) }).strict(),
  z.object({ action: z.literal("cancel"), attemptId: z.uuid() }).strict(),
  z.object({ action: z.literal("select-bot"), botId: idSchema }).strict(),
  /** The one folder whose text files may be read and where results are added; null ends that access. */
  z.object({ action: z.literal("select-folder"), folder: z.string().min(1).max(4_096).nullable() }).strict(),
  /** opened: a draft holding the request was saved. Neither outcome runs anything. */
  z.object({ action: z.literal("close-request"), requestId: z.uuid(), outcome: z.enum(["opened", "rejected"]) }).strict(),
  z.object({ action: z.literal("pause") }).strict(),
  z.object({ action: z.literal("resume") }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
]);
export type WeixinCommand = z.infer<typeof weixinCommandSchema>;

/** Stable, domain-separated signed intent for every change of the WeChat link. */
export function weixinCommandProofText(command: WeixinCommand): string {
  const v = weixinCommandSchema.parse(command);
  return JSON.stringify([
    "tarobot/weixin/v1",
    v.action,
    "botId" in v ? v.botId : null,
    "locale" in v ? v.locale : null,
    "requirePin" in v ? v.requirePin ?? null : null,
    "attemptId" in v ? v.attemptId : null,
    "pin" in v ? v.pin : null,
    "folder" in v ? v.folder : null,
    "requestId" in v ? v.requestId : null,
    "outcome" in v ? v.outcome : null,
  ]);
}

export const weixinProblemSchema = z.enum([
  "network", "service_refused", "service_changed", "untrusted_address", "qr_expired", "pin_blocked",
  "already_linked", "confirm_expired", "confirm_attempts", "session_expired", "storage", "reply_unconfirmed", "bot_unavailable", "folder_unavailable",
]);
export type WeixinProblem = z.infer<typeof weixinProblemSchema>;

export const weixinBotStateSchema = z.enum(["ready", "offline", "outdated", "engine"]);
export type WeixinBotState = z.infer<typeof weixinBotStateSchema>;

export const weixinViewSchema = z.object({
  v: z.literal(1),
  phase: z.enum(["off", "connecting", "active", "offline", "paused", "expired"]),
  /** Only an enrolled desktop on this computer may change the link or see its codes. */
  manageable: z.boolean(),
  connecting: z.object({
    attemptId: z.uuid(),
    step: z.enum(["starting", "scan", "scanned", "pin", "confirm"]),
    /** Text to draw as a QR code. It is never opened as a link. */
    qr: z.string().max(2_048).optional(),
    /** Sent from the linked WeChat account to prove it belongs to whoever sits here. */
    code: z.string().regex(/^\d{6}$/).optional(),
    pinRejected: z.boolean().optional(),
  }).strict().optional(),
  mode: weixinModeSchema.optional(),
  botId: idSchema.optional(),
  /** The path is only shown to desktops that may change it. */
  folder: z.object({ path: z.string().max(4_096).optional() }).strict().optional(),
  requests: z.array(z.object({
    id: z.uuid(), text: z.string().min(1), botId: idSchema, createdAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(),
  }).strict()).max(WEIXIN_REQUEST_LIMIT),
  problem: weixinProblemSchema.optional(),
  linkedAt: z.number().int().nonnegative().optional(),
  lastMessageAt: z.number().int().nonnegative().optional(),
  lastReplyAt: z.number().int().nonnegative().optional(),
  waiting: z.number().int().nonnegative(),
  bots: z.array(z.object({ id: idSchema, state: weixinBotStateSchema }).strict()),
}).strict();
export type WeixinView = z.infer<typeof weixinViewSchema>;
