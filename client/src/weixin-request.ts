import type { Conversation } from "../../src/client-protocol/index.js";
import type { WeixinView } from "../../src/client-protocol/weixin.js";
import type { Bot, HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { t } from "./i18n.js";

export type WeixinRequest = WeixinView["requests"][number];

/** Turns a request from WeChat into the owner's own unsent draft: a new
 * conversation with the Bot, the original words in its input box, and only then
 * the request leaves the list. Nothing is sent. Every step can be repeated: the
 * request's number names the conversation, and text already there is kept. */
export async function draftWeixinRequest(connection: HubConnection, request: WeixinRequest, bot: Bot): Promise<{ conversation: Conversation; text: string; view: WeixinView }> {
  const conversation = await connection.createConversation({
    v: 1, type: "conversation.create", conversationType: "direct", botIds: [bot.id], clientActionId: `weixin_${request.id}`,
    title: t("与 {0} 的新对话", bot.name).slice(0, 256), titleFromFirstPrompt: true,
  });
  // Without this mark something was already sent from it in an earlier attempt.
  const untouched = conversation.titleFromFirstPrompt === true && !await connection.cache.draft(conversation.id);
  if (untouched) await connection.cache.saveDraft(conversation.id, request.text);
  try {
    const view = await connection.weixinCommand({ action: "close-request", requestId: request.id, outcome: "opened" });
    return { conversation, text: await connection.cache.draft(conversation.id), view };
  } catch (cause) {
    // Rejected elsewhere or expired meanwhile: it may not come back as a draft.
    if (untouched && cause instanceof HubHttpError && cause.code === "weixin_request_ended" && await connection.cache.draft(conversation.id) === request.text) await connection.cache.saveDraft(conversation.id, "");
    throw cause;
  }
}
