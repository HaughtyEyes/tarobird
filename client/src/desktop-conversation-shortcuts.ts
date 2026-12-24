import { createContext, useEffect, useRef, useState } from "react";
import { applyRailOrder, desktopRailStorage } from "./use-desktop-rail-order.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { Bot, HubConnection } from "./connection.js";
import type { InboxHost } from "./conversation-inbox.js";
import { isShortcutConversation, type SavedConversationShortcut, type ShortcutKind } from "./desktop-conversation-shortcut-model.js";

export type ConversationShortcutHost = Pick<InboxHost, "id" | "name" | "connection" | "conversations" | "activity" | "bots" | "globalPins"> & {
  open: (conversationId: string) => void;
};
export type ConversationShortcut = { host: ConversationShortcutHost; id: string; addedAt: number } & (
  { kind: "conversation"; conversation: Conversation } | { kind: "bot"; bot: Bot }
);
export type BotShortcutTarget = { connection: HubConnection; id: string };
export type BotShortcutReveal = BotShortcutTarget & { located: () => void };

export type ShortcutActions = {
  dropTarget: () => HTMLElement | null;
  pinState: (connection: HubConnection, id: string, kind?: ShortcutKind) => boolean | undefined;
  /** Everything pinState answers from. Rows call it while they draw, so they
   * must draw again when one of these changes. */
  pinSources?: readonly unknown[];
  setPinned: (connection: HubConnection, id: string, pinned: boolean, kind?: ShortcutKind) => Promise<void>;
  reveal?: BotShortcutReveal;
  revealedBot?: BotShortcutTarget;
};
export const DesktopConversationShortcutsContext = createContext<ShortcutActions | undefined>(undefined);

function hostKey(connection: HubConnection): string {
  return JSON.stringify([connection.cache.databaseName, connection.identity.deviceId, connection.identity.hubPublicKey]);
}
const railOrder = desktopRailStorage("tarobird.desktopRailShortcutOrder");
export const shortcutKey = ({ host, kind, id, addedAt }: ConversationShortcut) =>
  JSON.stringify([host.id, host.connection.cache.databaseName, kind, id, addedAt]);

function usableHost({ connection }: ConversationShortcutHost): boolean {
  return !connection.isClosed && !connection.isReadOnly && !connection.identity.pendingPairing;
}

export function botConversationsPassFilter(
  id: string,
  conversations: readonly Conversation[],
  globalPins: readonly string[] | undefined,
  includes: (conversation: Conversation) => boolean,
): boolean {
  const chats = conversations.filter(chat => chat.type === "direct" && !chat.parentId && chat.botIds[0] === id && isShortcutConversation(chat));
  return chats.some(chat => !globalPins?.includes(chat.id)) && chats.every(includes);
}

const currentBots = (host: ConversationShortcutHost) => host.connection.state.status === "online" ? host.connection.state.bots : host.bots;

function availableBot(host: ConversationShortcutHost, id: string) {
  if (host.connection.state.deletedBots?.some(bot => bot.id === id)) return undefined;
  return currentBots(host).find(bot => bot.id === id && !bot.deletedAt);
}

function validTarget(host: ConversationShortcutHost, id: string, kind: ShortcutKind, byId?: ReadonlyMap<string, Conversation>) {
  if (kind === "bot") return !!availableBot(host, id);
  const conversation = byId?.get(id) ?? host.conversations.find(chat => chat.id === id);
  const parent = conversation?.parentId;
  return isShortcutConversation(conversation, parent ? byId?.get(parent) ?? host.conversations.find(chat => chat.id === parent) : undefined);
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
  const order = railOrder.useOrder();
  const byTime = available.flatMap(({ host, byId, saved }): ConversationShortcut[] => (saved ?? []).flatMap<ConversationShortcut>(item => {
    if (item.kind === "bot") {
      const bot = availableBot(host, item.id);
      return bot ? [{ host, bot, id: item.id, kind: "bot", addedAt: item.addedAt }] : [];
    }
    const conversation = byId.get(item.id);
    return isShortcutConversation(conversation, byId.get(conversation?.parentId ?? ""))
      ? [{ host, conversation, id: item.id, kind: "conversation", addedAt: item.addedAt }]
      : [];
  })).sort((a, b) => a.addedAt - b.addedAt || a.host.id.localeCompare(b.host.id) || a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind));

  const keys = byTime.map(shortcutKey);
  const byKey = new Map(byTime.map(item => [shortcutKey(item), item]));
  const shortcuts = applyRailOrder(keys, order).map(key => byKey.get(key)!);
  const reorder = (visibleOrder: string[]) => railOrder.update(previous => {
    // Retain pins from a temporarily unavailable Host and replace only the visible slots.
    const known = new Set(previous);
    return applyRailOrder([...previous, ...keys.filter(key => !known.has(key))], visibleOrder);
  });

  const pinState = (connection: HubConnection, id: string, kind: ShortcutKind = "conversation"): boolean | undefined => {
    const entry = available.find(({ host }) => host.connection === connection);
    if (!entry?.saved || !validTarget(entry.host, id, kind, entry.byId)) return undefined;
    return entry.saved.some(item => item.id === id && (item.kind ?? "conversation") === kind);
  };
  const setPinned = async (connection: HubConnection, id: string, pinned: boolean, kind: ShortcutKind = "conversation") => {
    const host = latest.current.find(host => host.connection === connection && usableHost(host));
    if (!host || !validTarget(host, id, kind) || !saved.has(hostKey(connection))) return;
    await connection.cache.setDesktopConversationShortcut(connection.identity, id, pinned, kind);
    if (!pinned) {
      const removed = shortcuts.find(item => item.host.connection === connection && item.id === id && item.kind === kind);
      if (removed && order.includes(shortcutKey(removed))) railOrder.update(current => current.filter(key => key !== shortcutKey(removed)));
    }
  };

  const pinSources = available.flatMap(({ host, saved }) => [host.connection, saved, host.conversations, currentBots(host), host.connection.state.deletedBots]);

  return { shortcuts, pinState, pinSources, setPinned, reorder };
}
