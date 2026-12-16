import { createContext, useEffect, useRef, useState } from "react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import type { InboxHost } from "./conversation-inbox.js";
import { isShortcutConversation, type SavedConversationShortcut } from "./desktop-conversation-shortcut-model.js";

export type ConversationShortcutHost = Pick<InboxHost, "id" | "name" | "connection" | "conversations" | "activity" | "bots"> & {
  open: (conversationId: string) => void;
};
export type ConversationShortcut = {
  host: ConversationShortcutHost;
  conversation: Conversation;
  addedAt: number;
};

export type ShortcutActions = {
  dropTarget: () => HTMLElement | null;
  pinState: (connection: HubConnection, id: string) => boolean | undefined;
  setPinned: (connection: HubConnection, id: string, pinned: boolean) => Promise<void>;
};
export const DesktopConversationShortcutsContext = createContext<ShortcutActions | undefined>(undefined);

function hostKey(connection: HubConnection): string {
  return JSON.stringify([connection.cache.databaseName, connection.identity.deviceId, connection.identity.hubPublicKey]);
}
function usableHost({ connection }: ConversationShortcutHost): boolean {
  return !connection.isClosed && !connection.isReadOnly && !connection.identity.pendingPairing;
}

export function useDesktopConversationShortcuts(
  enabled: boolean,
  hosts: readonly ConversationShortcutHost[],
) {
  const latest = useRef(hosts);
  latest.current = hosts;
  const [saved, setSaved] = useState<ReadonlyMap<string, SavedConversationShortcut[]>>(() => new Map());
  const scope = JSON.stringify(enabled ? hosts.map(host => hostKey(host.connection)).sort() : []);

  useEffect(() => {
    if (!enabled) return;
    let sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      const snapshot = await Promise.all(latest.current.map(async ({ connection }) => {
        const shortcuts = await connection.cache.desktopConversationShortcuts(connection.identity).catch(() => []);
        return [hostKey(connection), shortcuts] as const;
      }));
      if (request === sequence) setSaved(new Map(snapshot));
    };
    const unsubscribes = latest.current.map(({ connection }) => connection.cache.subscribeDesktopConversationShortcuts(refresh));
    window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      sequence++;
      unsubscribes.forEach(unsubscribe => unsubscribe());
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, scope]);

  const available = enabled ? hosts.filter(usableHost).map(host => ({
    host,
    byId: new Map(host.conversations.map(conversation => [conversation.id, conversation])),
    saved: saved.get(hostKey(host.connection)),
  })) : [];
  const shortcuts = available.flatMap(({ host, byId, saved }): ConversationShortcut[] => (saved ?? []).flatMap(item => {
    const conversation = byId.get(item.id);
    return isShortcutConversation(conversation, byId.get(conversation?.parentId ?? ""))
      ? [{ host, conversation, addedAt: item.addedAt }]
      : [];
  })).sort((a, b) => a.addedAt - b.addedAt || a.host.id.localeCompare(b.host.id) || a.conversation.id.localeCompare(b.conversation.id));

  const pinState = (connection: HubConnection, id: string): boolean | undefined => {
    const entry = available.find(({ host }) => host.connection === connection);
    if (!entry?.saved) return undefined;
    const conversation = entry.byId.get(id);
    if (!isShortcutConversation(conversation, entry.byId.get(conversation?.parentId ?? ""))) return undefined;
    return entry.saved.some(item => item.id === id);
  };
  const setPinned = async (connection: HubConnection, id: string, pinned: boolean) => {
    if (pinState(connection, id) === undefined || !latest.current.some(host => host.connection === connection && usableHost(host))) return;
    await connection.cache.setDesktopConversationShortcut(connection.identity, id, pinned);
  };

  return { shortcuts, pinState, setPinned };
}
