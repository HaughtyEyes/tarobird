import "fake-indexeddb/auto";
import { deleteDB } from "idb";
import { expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import { isShortcutConversation } from "../src/desktop-conversation-shortcut-model.js";
import { ClientCache, type Identity } from "../src/storage.js";

const identityFor = (name: string): Identity => ({
  deviceId: `device-${name}`,
  name,
  publicKey: `device-key-${name}`,
  hubPublicKey: `host-key-${name}`,
  routes: [],
});
const chat: Conversation = { id: "shared-id", type: "direct", title: "A conversation", ownerId: "owner", botIds: [], createdAt: 1, archived: false };

it("isolates the same conversation ID by pairing and survives another cache instance", async () => {
  const names = [crypto.randomUUID(), crypto.randomUUID()];
  const first = new ClientCache(names[0]);
  const second = new ClientCache(names[1]);
  const anotherWindow = new ClientCache(names[0]);
  const a = identityFor("a"), b = identityFor("b");
  try {
    await first.saveIdentity(a);
    await second.saveIdentity(b);
    await first.saveConversations([chat, { ...chat, id: "other" }]);
    await second.saveConversations([{ ...chat, title: "Peer" }]);
    await Promise.all([
      first.setDesktopConversationShortcut(a, chat.id, true),
      anotherWindow.setDesktopConversationShortcut(a, "other", true),
    ]);

    expect((await anotherWindow.desktopConversationShortcuts(a)).map(item => item.id)).toEqual([chat.id, "other"]);
    expect(await second.desktopConversationShortcuts(b)).toEqual([]);
    expect(await first.desktopConversationShortcuts(b)).toEqual([]);
    await expect(first.setDesktopConversationShortcut(b, chat.id, false)).rejects.toThrow("host_cache_identity_mismatch");
    expect((await first.conversations()).map(conversation => conversation.id).sort()).toEqual(["other", chat.id]);
    expect(await first.pins()).toEqual([]);
    expect(await first.pins("global")).toEqual([]);
    expect(await first.desktopConversationShortcuts(a)).toHaveLength(2);
    await first.setDesktopConversationShortcut(a, chat.id, false);
    expect((await anotherWindow.desktopConversationShortcuts(a)).map(item => item.id)).toEqual(["other"]);
  } finally {
    first.close(); second.close(); anotherWindow.close();
    await Promise.all(names.map(name => deleteDB(name)));
  }
});

it("rejects hidden, archived and orphaned conversations and fences shortcuts after a reset begins", async () => {
  const name = crypto.randomUUID();
  const cache = new ClientCache(name);
  const identity = identityFor("a");
  let resetWorker: ClientCache | undefined;
  try {
    const hidden = { ...chat, id: "hidden", type: "group", hidden: true } as const;
    const topic = { ...chat, id: "topic", parentId: hidden.id };
    const archived = { ...chat, id: "archived", archived: true };
    const orphan = { ...chat, id: "orphan", parentId: "unavailable" };
    await cache.saveIdentity(identity);
    await cache.saveConversations([chat, hidden, topic, archived, orphan]);
    for (const invalid of [hidden, topic, archived, orphan]) {
      expect(isShortcutConversation(invalid, invalid === topic ? hidden : undefined)).toBe(false);
      await cache.setDesktopConversationShortcut(identity, invalid.id, true);
    }
    expect(await cache.desktopConversationShortcuts(identity)).toEqual([]);
    await cache.setDesktopConversationShortcut(identity, chat.id, true);
    expect(await cache.desktopConversationShortcuts(identity)).toHaveLength(1);
    await cache.beginReset();
    expect(await cache.desktopConversationShortcuts(identity)).toEqual([]);
    await expect(cache.setDesktopConversationShortcut(identity, chat.id, true)).rejects.toThrow("local_reset_in_progress");

    resetWorker = new ClientCache(name);
    await resetWorker.finishReset();
    await resetWorker.saveIdentity(identity);
    expect(await resetWorker.desktopConversationShortcuts(identity)).toEqual([]);
  } finally {
    cache.close(); resetWorker?.close();
    await deleteDB(name);
  }
});

it("deduplicates Bot and conversation shortcuts independently across windows", async () => {
  const name = crypto.randomUUID();
  const first = new ClientCache(name);
  const second = new ClientCache(name);
  const owner = identityFor("a");
  try {
    await first.saveIdentity(owner);
    await first.saveConversations([chat]);
    await first.setDesktopConversationShortcut(owner, chat.id, true);
    await Promise.all([
      first.setDesktopConversationShortcut(owner, chat.id, true, "bot"),
      second.setDesktopConversationShortcut(owner, chat.id, true, "bot"),
    ]);
    expect((await second.desktopConversationShortcuts(owner)).map(item => item.kind ?? "conversation")).toEqual(["conversation", "bot"]);
    await expect(first.setDesktopConversationShortcut(identityFor("b"), chat.id, false, "bot")).rejects.toThrow("host_cache_identity_mismatch");
    await second.setDesktopConversationShortcut(owner, chat.id, false, "bot");
    expect(await first.desktopConversationShortcuts(owner)).toMatchObject([{ id: chat.id }]);
    expect((await first.conversations()).map(item => item.id)).toEqual([chat.id]);
  } finally {
    first.close(); second.close();
    await deleteDB(name);
  }
});
