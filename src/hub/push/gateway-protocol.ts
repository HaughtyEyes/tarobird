import { z } from "zod";
import { idSchema } from "../../client-protocol/index.js";
import { pushPayloadSchema, pushSubscriptionSchema } from "../../client-protocol/push.js";

export const MOBILE_TOPIC = "com.tarobot.client";
export const PUSH_ORIGIN = "https://tarobird-push-sgbxslmypa-an.a.run.app";
export const PUSH_ROUTE = "/v2/notify";
export const REVOKE_ROUTE = "/v1/revoke";
export const DAY = 86_400_000;
export const LEASE = 60 * DAY;
export const VERIFY_MS = 120_000;
export const proofText = (request: string) => Buffer.from("tarobird/mobile-push/v2\0" + request);
export const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const ticketSchema = z
  .string()
  .min(64)
  .max(4096)
  .regex(/^[\w-]+$/);
export const startSchema = z
  .object({
    token: pushSubscriptionSchema.options[0].shape.token,
    topic: z.literal(MOBILE_TOPIC),
    grant: opaque,
    attempt: opaque,
    locale: z.enum(["en", "ja", "zh"]),
    expectedRevision: idSchema.optional(),
  })
  .strict();
export const confirmSchema = z.object({ attempt: opaque, code: opaque }).strict();
export const revokeSchema = z
  .object({
    hostId: z.string().regex(/^hub_[0-9a-f]{64}$/),
    grant: opaque,
    revoke: opaque,
  })
  .strict();
export const ticketRecord = z
  .object({
    provider: z.literal("apns"),
    gateway: digestSchema,
    device: digestSchema,
    ticket: ticketSchema,
    leaseUntil: z.number().int().positive(),
  })
  .strict();
export type TicketRecord = z.infer<typeof ticketRecord>;
export const storedPush = z.union([pushSubscriptionSchema, ticketRecord]);
export const pushEnvelope = z
  .object({
    key: z.string().length(60),
    signature: z.string().length(88),
    request: z.string().max(9000),
  })
  .strict();
const eventFields = pushPayloadSchema.pick({ id: true, messageId: true, conversationId: true, at: true }).strict();
export const command = z.discriminatedUnion("action", [
  startSchema.omit({ expectedRevision: true }).extend({ action: z.literal("start") }),
  confirmSchema.extend({ action: z.literal("confirm"), challenge: ticketSchema }),
  z.object({ action: z.literal("notify"), event: eventFields, ticket: ticketSchema }).strict(),
  z.object({ action: z.literal("cancel"), ticket: ticketSchema }).strict(),
]);
export const pushRequest = z
  .object({
    audience: z.string().max(200),
    device: digestSchema,
    at: z.number().int(),
    nonce: z.string().regex(/^[\w-]{32}$/),
    command,
  })
  .strict();
export const resultSchema = z.object({ result: z.enum(["sent", "retry", "gone", "rejected", "unconfigured"]) }).strict();
export type PushVerification = { v: 1; hostId: string; grant: string; attempt: string; code: string; revoke: string };
