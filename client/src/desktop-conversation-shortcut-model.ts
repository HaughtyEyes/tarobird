import type { Conversation } from "../../src/client-protocol/index.js";

export type SavedConversationShortcut = { id: string; addedAt: number };
export function isShortcutConversation(conversation: Conversation | undefined, parent?: Conversation): conversation is Conversation {
  return !!conversation && !conversation.hidden && !conversation.archived
    && (!conversation.parentId || !!parent && !parent.hidden && !parent.archived);
}
