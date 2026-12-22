import { z } from "zod";

/** Hub to Bot worker only: one answer to outside text by the Bot's model, with
 * no tools, memory, instructions, workspace or conversation. The model can only
 * name listed files and hand back text; reading and saving stay with the Hub. */
export const ISOLATED_ANSWER_CAPABILITY = "isolated-answer.v1";
export const ISOLATED_ANSWER_METHOD = "isolated.answer";
export const ISOLATED_ANSWER_CANCEL_METHOD = "isolated.cancel";
export const ISOLATED_MESSAGE_CHARS = 8_000;
export const ISOLATED_REPLY_CHARS = 20_000;
export const ISOLATED_DOCUMENT_CHARS = 200_000;
export const ISOLATED_OPEN_LIMIT = 5;
/** Serialized size of a request or result, well inside one WebSocket frame. */
export const ISOLATED_PAYLOAD_BYTES = 800 * 1024;

const requestIdSchema = z.uuid();
const fileIdSchema = z.string().regex(/^f\d{1,3}$/);
const fileNameSchema = z.string().min(1).max(255);
export const isolatedExchangeSchema = z.object({ message: z.string().max(ISOLATED_MESSAGE_CHARS), reply: z.string().max(ISOLATED_REPLY_CHARS) }).strict();
export type IsolatedExchange = z.infer<typeof isolatedExchangeSchema>;
export const isolatedUnreadReasonSchema = z.enum(["too_large", "not_text", "unavailable", "over_limit"]);
export const isolatedAnswerRequestSchema = z.object({
  requestId: requestIdSchema,
  message: z.string().min(1).max(ISOLATED_MESSAGE_CHARS),
  /** The message replies to another one, whose words are not passed on. */
  quotes: z.boolean().optional(),
  earlier: z.array(isolatedExchangeSchema).max(20),
  files: z.array(z.object({ id: fileIdSchema, name: fileNameSchema, bytes: z.number().int().nonnegative() }).strict()).max(200).optional(),
  opened: z.array(z.object({ id: fileIdSchema, name: fileNameSchema, text: z.string() }).strict()).max(ISOLATED_OPEN_LIMIT).optional(),
  unread: z.array(z.object({ name: fileNameSchema, reason: isolatedUnreadReasonSchema }).strict()).max(ISOLATED_OPEN_LIMIT).optional(),
  canSave: z.boolean(),
}).strict();
export type IsolatedAnswerRequest = z.infer<typeof isolatedAnswerRequestSchema>;
export const isolatedCancelRequestSchema = z.object({ requestId: requestIdSchema }).strict();

export const isolatedResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reply"), text: z.string().trim().min(1).max(ISOLATED_REPLY_CHARS) }).strict(),
  z.object({ type: z.literal("open"), files: z.array(fileIdSchema).min(1).max(ISOLATED_OPEN_LIMIT) }).strict(),
  z.object({ type: z.literal("document"), title: z.string().trim().min(1).max(200), summary: z.string().trim().min(1).max(ISOLATED_REPLY_CHARS), body: z.string().trim().min(1).max(ISOLATED_DOCUMENT_CHARS) }).strict(),
  /** Asks for something outside this chat's authorization. */
  z.object({ type: z.literal("outside") }).strict(),
]);
export type IsolatedResult = z.infer<typeof isolatedResultSchema>;

export const isolatedAnswerErrorSchema = z.enum(["unsupported", "engine_outdated", "isolation_failed", "auth", "limit", "budget", "busy", "unavailable", "timeout", "cancelled", "failed"]);
export type IsolatedAnswerFailure = z.infer<typeof isolatedAnswerErrorSchema>;
export const isolatedAnswerReplySchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: isolatedResultSchema }).strict(),
  z.object({ ok: z.literal(false), error: isolatedAnswerErrorSchema }).strict(),
]);
export type IsolatedAnswerReply = z.infer<typeof isolatedAnswerReplySchema>;

const encoder = new TextEncoder();
export const isolatedPayloadBytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).byteLength;
