import { z } from "zod";
import { MESSAGE_ATTACHMENT_LIMIT, textSchema } from "./index.js";
import { effortValueSchema } from "./effort.js";
import { hostBalancePreferenceSchema, selectBalancedHost } from "./host-balancer.js";
import { hostBalanceResourcesSchema } from "./host-balance-resources.js";
import { modelValueSchema } from "./model.js";

export const TEMPORARY_TASKS_PATH = "/api/temporary-tasks";
const identifier = z.string().min(1).max(128).regex(/^[\w-]+$/);
export const temporaryOptInSchema = z.object({ botId: identifier, enabled: z.boolean(), revision: z.number().int().nonnegative().safe().optional() }).strict();
const combination = z.object({
  engine: z.string().min(1).max(48), provider: z.string().max(256),
  model: modelValueSchema.refine(Boolean), effort: effortValueSchema,
});
export type TemporaryCombination = z.infer<typeof combination>;
export const temporaryDirectorySchema = z.object({
  hostId: identifier, networkId: z.string().min(1).max(256), resources: hostBalanceResourcesSchema,
  serverTime: z.number().int().nonnegative().safe().optional(),
  preference: hostBalancePreferenceSchema, availableSlots: z.number().int().nonnegative(),
  bots: z.array(z.object({
    botId: identifier, name: z.string(), enabled: z.boolean(), busy: z.boolean(),
    reason: z.enum(["offline", "manual_only", "login_required", "unavailable", "disabled", "overloaded"]).optional(),
    choices: z.array(combination.extend({ isDefault: z.boolean(), exhausted: z.boolean() })),
  })),
});
export type TemporaryDirectory = z.infer<typeof temporaryDirectorySchema>;
export const temporaryRequestSchema = combination.extend({
  requestId: identifier.min(12), hostId: identifier, networkId: z.string().min(1).max(256), botId: identifier,
  text: textSchema.refine(value => !!value.trim()), title: z.string().trim().min(1).max(60),
  sourceConversationId: identifier.optional(), prepare: z.boolean().optional(), attachments: z.array(identifier).max(MESSAGE_ATTACHMENT_LIMIT).optional(),
}).strict();
export type TemporaryRequest = z.infer<typeof temporaryRequestSchema>;
export const temporaryReceiptSchema = combination.extend({
  requestId: identifier, hostId: identifier, botId: identifier, conversationId: identifier,
  messageId: identifier.optional(), title: z.string(), createdAt: z.number(),
});
export type TemporaryReceipt = z.infer<typeof temporaryReceiptSchema>;

export function temporaryCandidate(dir: TemporaryDirectory, bot: TemporaryDirectory["bots"][number],
  choice: TemporaryDirectory["bots"][number]["choices"][number], now: number) {
  const rank = selectBalancedHost([{
    hostId: dir.hostId, hostName: dir.hostId, preference: dir.preference, engineAvailable: true,
    quotaExhausted: choice.exhausted, resources: dir.resources, online: Math.abs(now - dir.resources.capturedAt) < 30000,
  }], { requireResources: true });
  const reason = bot.reason ?? (!bot.enabled ? "disabled" : rank.excluded.at(0)?.reason) ??
    (bot.busy || !dir.availableSlots ? "busy" : undefined);
  return { hostId: dir.hostId, botId: bot.botId, choice, reason, score: rank.ranked[0]?.score ?? Infinity };
}

export function matchTemporaryTasks(directories: TemporaryDirectory[], target: TemporaryCombination, now = Date.now()) {
  return directories.flatMap(dir => dir.bots.flatMap(bot => {
    const choice = bot.choices.find(c => c.engine === target.engine && c.provider === target.provider
      && c.model === target.model && c.effort === target.effort);
    if (!choice) return [];
    return [temporaryCandidate(dir, bot, choice, now)];
  })).sort((a, b) => Number(!!a.reason) - Number(!!b.reason) || Number(b.choice.isDefault) - Number(a.choice.isDefault)
    || a.score - b.score || a.hostId.localeCompare(b.hostId) || a.botId.localeCompare(b.botId));
}
