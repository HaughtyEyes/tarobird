import "fake-indexeddb/auto";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";
import type { ShareBridge, SharedItem } from "../src/share-controller.js";
import { ShareInbox } from "../src/ShareInbox.js";

vi.mock("../src/Avatar.js", () => ({
  AvatarProvider: ({ children }: { children: ReactNode }) => children,
  ConversationAvatar: () => null,
}));

it("never borrows a same-ID reply Bot name from the originating Host", async () => {
  const { window, document } = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("zh");

  const connection = (hubPublicKey: string, deviceId: string, bots: HubConnection["state"]["bots"]) => ({
    identity: { hubPublicKey, deviceId, name: hubPublicKey, publicKey: deviceId },
    state: { status: "online", bots },
    subscribe: () => () => {},
    cache: {
      databaseName: hubPublicKey,
      pruneExpiredShareDrafts: async () => {},
      shareDraft: async () => ({ retired: false }),
    },
  }) as unknown as HubConnection;
  const bot = (id: string, name: string) => ({ id, name, online: 1, engine: "codex", model: "", effort: "" });
  const local = connection("local-host", "local-device", [bot("writer", "Local Writer")]);
  const remote = connection("remote-host", "remote-device", [bot("reviewer", "Remote Reviewer")]);
  const conversations: Conversation[] = [{
    id: "group", title: "Remote Group", type: "group", archived: false, ownerId: "owner", createdAt: 1,
    botIds: ["writer", "reviewer"],
  }];
  const item: SharedItem = {
    id: "b7f8a470-6a61-478a-8b0f-770c08f039bf", text: "Share", createdAt: Date.now(), files: [],
    delivery: { hubKey: "remote-host", deviceId: "remote-device", conversationId: "group", text: "Share", mentions: ["writer"] },
  };
  const prepare = vi.fn();
  const native = { list: async () => ({ items: [item] }), prepare } as unknown as ShareBridge;
  const container = document.querySelector("main")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ShareInbox connection={local} conversations={[]}
      native={native} destinations={[{ id: "remote", name: "Remote", currentHost: false, connection: remote, conversations, bots: remote.state.bots }]}/>));
    await act(async () => container.querySelector<HTMLButtonElement>(".share-inbox-button")!.click());
    expect(container.querySelector(".share-destination")?.textContent).toContain("Remote Group");
    const selected = container.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-checked="true"]')!;
    expect(selected.textContent?.trim()).toBe("writer");
    expect(selected.disabled).toBe(true);
    expect(container.querySelector(".reply-bots")?.textContent).toContain("Remote Reviewer");
    expect(container.querySelector<HTMLButtonElement>(".share-actions .primary")?.disabled).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("rejects a mixed batch before pinning to a smaller Host and lets the user choose another Host", async () => {
  const { window, document } = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("zh");

  const bots: HubConnection["state"]["bots"] = [{ id: "writer", name: "Writer", online: 1, engine: "codex", model: "", effort: "" }];
  function host(key: string, maxFileBytes: number) {
    const send = vi.fn();
    const http = vi.fn(async (_route: string, init?: RequestInit) => init?.method === "POST"
      ? { id: JSON.parse(String(init.body)).name }
      : { complete: true, chunks: [] });
    const connection = {
      identity: { hubPublicKey: key, deviceId: key, name: key, publicKey: key },
      state: { status: "online", bots, maxFileBytes },
      subscribe: () => () => {},
      beginFileTransfer: vi.fn(() => () => {}),
      cache: {
        databaseName: key,
        pruneExpiredShareDrafts: vi.fn(async () => {}),
        shareDraft: async () => ({ retired: false }),
        saveShareDraft: async () => "revision",
        retireShareDraft: vi.fn(async () => {}),
      },
      send,
      http,
    };
    return { connection: connection as unknown as HubConnection, send, http, beginFileTransfer: connection.beginFileTransfer };
  }
  const local = host("large-host", 2048), remote = host("small-host", 1024);
  const localChat: Conversation = { id: "large_chat", title: "Large Host Chat", type: "direct", archived: false, ownerId: "owner", createdAt: 1, botIds: ["writer"] };
  const remoteChat = { ...localChat, id: "small_chat", title: "Small Host Chat" };
  let item: SharedItem | undefined = {
    id: "b7f8a470-6a61-478a-8b0f-770c08f039bf", text: "Share", createdAt: Date.now(),
    files: [
      { name: "small.txt", type: "text/plain", size: 20, stagedSha256: "a".repeat(64) },
      { name: "large.txt", type: "text/plain", size: 2048, stagedSha256: "b".repeat(64) },
    ],
  };
  const id = item.id;
  const prepare = vi.fn<ShareBridge["prepare"]>(async ({ delivery }) => {
    if (!item) throw new Error("share_item_missing");
    item.delivery ??= delivery;
    return structuredClone(item);
  });
  const native: ShareBridge = {
    list: async () => ({ items: item ? [structuredClone(item)] : [] }),
    prepare,
    readChunk: vi.fn(),
    remove: vi.fn(async () => { item = undefined; }),
    setMaxFileBytes: vi.fn(),
    clear: vi.fn(),
  };
  const container = document.querySelector("main")!;
  const root = createRoot(container);
  const click = async (selector: string) => {
    const button = container.querySelector<HTMLButtonElement>(selector)!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<ShareInbox connection={local.connection} conversations={[localChat]}
      native={native} destinations={[{ id: "remote", name: "Small Host", currentHost: false, connection: remote.connection, conversations: [remoteChat], bots }]}/>));
    await click(".share-inbox-button");
    await click(".share-target");
    await click('.share-option[value="small_chat"]');
    await click(".share-actions .primary");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("large.txt 超过单个附件上限 1 KiB");
    expect(prepare).not.toHaveBeenCalled();
    expect(remote.beginFileTransfer).not.toHaveBeenCalled();
    expect(remote.http).not.toHaveBeenCalled();
    expect(remote.send).not.toHaveBeenCalled();
    expect(native.remove).not.toHaveBeenCalled();
    expect(item?.delivery).toBeUndefined();

    await click(".share-target");
    await click('.share-option[value="large_chat"]');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await click(".share-actions .primary");
    expect(prepare).toHaveBeenCalledExactlyOnceWith({ id, delivery: {
      hubKey: "large-host", deviceId: "large-host", conversationId: "large_chat", text: "Share",
    } });
    expect(local.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      clientMsgId: `share_${id}`, conversationId: "large_chat", attachments: ["small.txt", "large.txt"],
    }));
    expect(native.remove).toHaveBeenCalledExactlyOnceWith({ id });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
