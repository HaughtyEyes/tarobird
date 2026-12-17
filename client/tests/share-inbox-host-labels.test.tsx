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
