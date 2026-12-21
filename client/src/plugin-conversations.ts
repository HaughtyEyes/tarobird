import { blocksText, type CardElement, type Conversation, type Message } from "../../src/client-protocol/index.js";
import { queueNotice } from "../../src/client-protocol/queue-notice.js";
import { steerStatusSchema } from "../../src/client-protocol/steering.js";
import type { HubConnection } from "./connection.js";
import { messageAttention } from "./attention.js";
import { networkHostBlocked, type ConnectedHost } from "./host-connections.js";
import { defaultBotAvatar } from "./bot-avatar-catalog.js";
import { botAvatarImage } from "./bot-avatar-images.js";
import { sendSteering, SteeringNotDeliveredError } from "./steering-request.js";
import { uploadFile } from "./files.js";

export type PluginBinding = {
  hostId: string; registrationId: string; userId: string; conversationId: string; botId: string;
  title: string; botName: string; engine: string;
};
export type PluginDelivery = { id: string; kind: "queue" | "steer" | "summary" | "briefing"; state: string; targetId?: string; sourceMessageId?: string };
export type PluginHostRequest = {
  id: string; plugin?: { id: string; name: string }; kind: "pick" | "inspect" | "dispatch" | "open" | "upload";
  binding?: PluginBinding; deliveries?: PluginDelivery[];
  delivery?: PluginDelivery; text?: string; messageId?: string;
  files?: { name: string; type: string; bytes: ArrayBuffer }[];
  attachments?: string[];
};
export type PluginHostResult = { ok: true; result: unknown } | { ok: false; code: string };
export function usablePluginHosts(entries: readonly ConnectedHost[], localHostKey?: string) {
  return entries.filter(entry => entry.host.state === "ready" && !networkHostBlocked(entry, localHostKey)
    && !!entry.connection && !entry.connection.isClosed && !entry.connection.isReadOnly
    && entry.connection.state.status === "online" && !!entry.connection.state.user);
}

export function pluginBinding(entry: ConnectedHost, conversation: Conversation): PluginBinding | undefined {
  const connection = entry.connection;
  const bot = connection?.state.bots.find(item => item.id === conversation.botIds[0]);
  const user = connection?.state.user;
  if (!user || !bot?.online || conversation.type !== "direct" || conversation.archived || conversation.parentId || conversation.botIds.length !== 1) return;
  return { hostId: entry.host.id, registrationId: entry.host.registrationId, userId: user.id,
    conversationId: conversation.id, botId: bot.id, title: conversation.title, botName: bot.name, engine: bot.engine };
}

const avatars = new WeakMap<HubConnection, Map<string, Promise<string | undefined>>>();
async function portrait(connection: HubConnection, id: string) {
  const custom = connection.state.avatars.find(item => item.kind === "bot" && item.id === id && item.hasImage);
  const preset = botAvatarImage(defaultBotAvatar(id, connection.state.bots.find(item => item.id === id)?.defaultAvatar));
  const cache = avatars.get(connection) ?? new Map();
  avatars.set(connection, cache);
  const key = id + ":" + (custom?.revision ?? preset.url);
  if (!cache.has(key)) {
    cache.set(key, (async () => {
      const bitmap = custom ? await createImageBitmap(await connection.avatarBlob(custom)) : new Image();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      if (bitmap instanceof HTMLImageElement) {
        bitmap.src = preset.url; await bitmap.decode();
        ctx.drawImage(bitmap, preset.x, preset.y, preset.edge, preset.edge, 0, 0, 64, 64);
      } else {
        try { ctx.drawImage(bitmap, 0, 0, 64, 64); } finally { bitmap.close(); }
      }
      return canvas.toDataURL("image/png");
    })().catch(() => { cache.delete(key); return undefined; }));
  }
  return cache.get(key);
}

const error = (code: string): PluginHostResult => ({ ok: false, code });
const success = (result: unknown): PluginHostResult => ({ ok: true, result });
const route = (binding: PluginBinding) => `/api/conversations/${binding.conversationId}/steer?botId=${binding.botId}&turnSource=1`;
const visible = (message: Message) => message.status !== "deleted";

function relatedMessages(messages: Message[], deliveries: PluginDelivery[], binding: PluginBinding) {
  const ids = new Set(deliveries.map(delivery => delivery.id));
  const sent = messages.filter(message => visible(message) && message.authorId === binding.userId
    && message.authorType === "user" && ids.has(message.clientMsgId ?? ""));
  const sentIds = new Set(sent.map(message => message.id));
  const replies = messages.filter(message => visible(message) && message.authorType === "bot"
    && message.authorId === binding.botId && sentIds.has(message.replyTo ?? ""));
  return { sent, sentIds, replies };
}
function receipt(message: Message | undefined) {
  const block = message?.blocks.find(block => block.type === "steering");
  return block ? { outcome: block.outcome, application: block.application?.status ?? null } : undefined;
}

function messageText(message: Message): string {
  if (message.authorType !== "bot") return blocksText(message.blocks);
  const parts: string[] = [];
  const appendAnswer = (element: CardElement) => {
    if (element.type === "markdown" && element.text && element.layout?.textSize !== "notation"
      && !element.id?.startsWith("run_")) parts.push(element.text);
    if (element.type === "columns" || element.type === "column") element.children?.forEach(appendAnswer);
  };
  for (const block of message.blocks) {
    if (block.type === "text") parts.push(block.text);
    if (block.type !== "card" || block.extra?.promptQueue) continue;
    // Run cards start with a status banner. Collapsible processing sections
    // stay available in the original conversation through the message link.
    const elements = block.extra?.nativeRun ? block.elements.slice(1) : block.elements;
    elements.forEach(appendAnswer);
  }
  return parts.join("\n\n").trim();
}

const pluginMessages = new WeakMap<Message, ReturnType<typeof pluginMessage>>();
function pluginMessage(message: Message) {
  return { id: message.id, clientMsgId: message.clientMsgId, replyTo: message.replyTo, role: message.authorType,
    text: messageText(message).slice(0, 18000), status: message.status, receipt: receipt(message),
    attention: messageAttention(message)?.kind };
}

function turnFinished(message: Message) {
  return (message.status === "complete" || message.status === "error") && !messageAttention(message)
    && !message.blocks.some(block => block.type === "card" && queueNotice(block, message));
}

export async function handlePluginRequest(request: PluginHostRequest, hosts: () => ConnectedHost[],
  navigate: (target: { hostId: string; conversationId: string; messageId?: string }) => boolean): Promise<PluginHostResult> {
  const binding = request.binding;
  if (!binding) return error("conversation_unavailable");
  const { hostId, registrationId, userId, conversationId, botId } = binding;
  const current = () => hosts().find(entry => entry.host.id === hostId && entry.host.registrationId === registrationId
    && entry.connection?.state.user?.id === userId);
  const entry = current(), connection = entry?.connection;
  if (!entry || !connection) return error("conversation_offline");
  const conversation = await connection.cache.conversation(conversationId);
  if (!conversation || conversation.type !== "direct" || conversation.parentId
    || conversation.botIds.length !== 1 || conversation.botIds[0] !== botId) return error("conversation_unavailable");
  if ((request.kind === "dispatch" || request.kind === "upload") && !pluginBinding(entry, conversation)) return error("conversation_unavailable");
  const unchanged = () => current()?.connection === connection;
  if (!unchanged()) return error("conversation_offline");

  if (request.kind === "open") {
    if (request.messageId && !(await connection.cache.messages(conversationId)).some(item => item.id === request.messageId && visible(item))) {
      return error("message_unavailable");
    }
    return unchanged() && navigate({ hostId, conversationId, messageId: request.messageId }) ? success({ opened: true }) : error("conversation_unavailable");
  }
  if (request.kind === "upload") {
    const attachments: string[] = [];
    const signal = AbortSignal.timeout(85_000);
    try {
      for (const file of request.files ?? []) {
        if (!unchanged() || connection.isClosed || connection.isReadOnly) return error("conversation_offline");
        const source = new File([file.bytes], file.name, { type: file.type });
        attachments.push(await uploadFile(connection, conversationId, source, () => undefined, { signal }));
      }
    } catch { return error("upload_failed"); }
    return success(attachments);
  }
  const deliveries = request.deliveries ?? [];
  if (request.kind === "inspect") {
    if (!deliveries.length) return success({ messages: [], pending: [] });
    const [messages, outbox, avatar] = await Promise.all([connection.cache.messages(conversationId), connection.cache.outbox(), portrait(connection, botId)]);
    const related = relatedMessages(messages, deliveries, binding);
    const questionRuns = relatedMessages(messages, deliveries.filter(item => item.kind === "queue"), binding);
    const active = new Set(questionRuns.replies.filter(message => message.status === "pending" || message.status === "streaming")
      .map(message => message.replyTo));
    const finished = new Set(questionRuns.replies.filter(message => !active.has(message.replyTo) && turnFinished(message))
      .map(message => message.replyTo));
    let targetId: string | undefined;
    let targetSourceMessageId: string | undefined;
    if (questionRuns.sent.some(message => !finished.has(message.id))) {
      const status = await connection.http(route(binding), { signal: AbortSignal.timeout(2500) })
        .then(value => steerStatusSchema.safeParse(value)).catch(() => undefined);
      if (status?.success && status.data.supported && !status.data.targetKind
        && questionRuns.sentIds.has(status.data.sourceMessageId ?? "") && !finished.has(status.data.sourceMessageId)) {
        targetId = status.data.targetId;
        targetSourceMessageId = status.data.sourceMessageId;
      }
    }
    if (!unchanged()) return error("conversation_offline");
    const allowed = new Set([...related.sent, ...related.replies].map(message => message.id));
    const allowedDispatches = new Set(deliveries.map(item => item.id));
    return success({ targetId, targetSourceMessageId, avatar, messages: messages.filter(message => allowed.has(message.id)).map(message => {
      const cached = pluginMessages.get(message);
      if (cached) return cached;
      const result = pluginMessage(message);
      pluginMessages.set(message, result);
      return result;
    }), pending: outbox.filter(item => allowedDispatches.has(item.id)).map(item => ({ id: item.id, failed: !!item.error })) });
  }
  if (request.kind !== "dispatch" || !request.delivery || !request.text) return error("invalid_operation");
  const delivery = request.delivery;
  if (delivery.kind === "steer") {
    if (!delivery.targetId) return error("turn_changed");
    const [value, messages] = await Promise.all([
      connection.http(route(binding), { signal: AbortSignal.timeout(3500) }),
      connection.cache.messages(conversationId),
    ]).catch(() => [undefined, [] as Message[]] as const);
    const status = steerStatusSchema.safeParse(value);
    if (!unchanged() || !status.success || !status.data.supported || status.data.targetKind || status.data.targetId !== delivery.targetId
      || (delivery.sourceMessageId !== undefined && status.data.sourceMessageId !== delivery.sourceMessageId)
      || !relatedMessages(messages, deliveries.filter(item => item.kind === "queue"), binding).sentIds.has(status.data.sourceMessageId ?? "")) return error("turn_changed");
    try {
      const result = await sendSteering(connection, conversationId, botId, request.text, unchanged, false, false,
        undefined, delivery.targetId, undefined, delivery.id);
      if (!result) return error("unknown");
      const deliveryReceipt = receipt(result);
      if (deliveryReceipt?.outcome === "rejected") return error("turn_changed");
      return success({ messageId: result.id, sourceMessageId: status.data.sourceMessageId, state: deliveryReceipt?.outcome === "accepted"
        ? deliveryReceipt.application === "applied" ? "applied" : "accepted"
        : "unknown" });
    } catch (cause) {
      return error(cause instanceof SteeringNotDeliveredError && cause.reason !== "uncertain" ? "turn_changed" : "unknown");
    }
  }
  if (delivery.kind !== "queue" && delivery.kind !== "summary" && delivery.kind !== "briefing") return error("invalid_operation");
  const attachments = delivery.kind === "briefing" ? request.attachments ?? [] : [];
  try {
    await connection.send({ v: 1, type: "message.send", conversationId, clientMsgId: delivery.id, text: request.text, attachments });
    return success({ state: "queued" });
  } catch { return error("unknown"); }
}
