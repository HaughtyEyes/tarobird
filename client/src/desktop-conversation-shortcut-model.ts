import type { Conversation } from "../../src/client-protocol/index.js";

export type ShortcutKind = "conversation" | "bot";
export type SavedConversationShortcut = { id: string; addedAt: number; kind?: ShortcutKind };
export function isShortcutConversation(conversation: Conversation | undefined, parent?: Conversation): conversation is Conversation {
  return !!conversation && !conversation.hidden && !conversation.archived
    && (!conversation.parentId || !!parent && !parent.hidden && !parent.archived);
}
