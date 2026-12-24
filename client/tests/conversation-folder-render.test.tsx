import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationList, type ConversationListProps } from "../src/ConversationList.js";
import type { HubConnection } from "../src/connection.js";
import type { ConversationActivity } from "../src/storage.js";
import { setLocale } from "../src/i18n.js";

const rendered = vi.hoisted(() => vi.fn());
vi.mock("../src/Avatar.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/Avatar.js")>(),
  ConversationAvatar: ({ conversation }: { conversation: { id: string } }) => {
    rendered(conversation.id);
    return null;
  },
}));

let root: Root;
beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  root = createRoot(document.getElementById("root")!);
  setLocale("zh");
});
afterEach(async () => {
  await act(async () => root.unmount());
  setLocale("zh");
  vi.unstubAllGlobals();
  rendered.mockClear();
});

function fixture(): ConversationListProps {
  const conversations = Array.from({ length: 50 }, (_, i) => ({
    id: "c" + i, title: "Chat " + i, type: "direct" as const, botIds: ["bot"], ownerId: "owner", archived: false, createdAt: i + 1,
  }));
  const connection = {
    identity: {}, subscribe: () => () => {},
    state: { status: "online", foldersAvailable: true, user: { id: "owner" }, conversationFolders: {
      revision: 1, folders: [{ id: "work", name: "Work" }],
      assignments: conversations.map(c => ({ conversationId: c.id, folderId: "work" })),
    } },
    cache: { subscribeDrafts: () => () => {}, draftPreviews: async () => ({}) },
  } as unknown as HubConnection;
  return {
    connection, hostId: "host", hostName: "Host", showHostBadge: true, layout: "conversations", conversations,
    bots: [{ id: "bot", name: "Bot", online: 1, engine: "codex", model: "fixture", effort: "" }],
    selected: "c1", activity: {}, pins: [], select: vi.fn(), newChat: vi.fn(), openBotCapabilities: vi.fn(),
  };
}
const draw = (props: ConversationListProps) => act(async () => root.render(<ConversationList {...props}/>));
const row = (id: string) => document.querySelector<HTMLButtonElement>(`button[data-conversation-id="${id}"]`)!;
const message = (preview: string): ConversationActivity => ({ preview, at: 100, unread: { msg: 1 }, lastContentSeq: 1 });

it("moves a changed conversation without redrawing its 49 siblings or keeping their old click handlers", async () => {
  const props = fixture();
  await draw(props);
  expect(document.querySelectorAll(".conversation-folder .conversation-row")).toHaveLength(50);
  const select = vi.fn();
  for (const preview of ["first", "streamed", "done"]) {
    rendered.mockClear();
    await draw({ ...props, select, activity: { c12: message(preview) } });
    expect(rendered.mock.calls).toEqual([["c12"]]);
    expect(document.querySelector(".conversation-row")).toBe(row("c12"));
    expect(row("c12").textContent).toContain(preview);
    expect(row("c12").querySelector(".unread-badge")?.textContent).toBe("1");
  }
  await act(async () => row("c14").click());
  expect(select).toHaveBeenCalledWith("c14");
  expect(props.select).not.toHaveBeenCalled();
});

it("updates folded topic targets even when preview text, count and timestamps are identical", async () => {
  const props = fixture();
  const parent = { ...props.conversations[0]!, type: "group" as const };
  const topics = ["a", "b"].map(id => ({ ...parent, id, parentId: parent.id, title: "Topic" }));
  props.conversations = [parent, ...topics, ...props.conversations.slice(1)];
  for (const id of ["a", "b"]) {
    await draw({ ...props, activity: { [id]: message("same") } });
    expect(row(parent.id).querySelector(".unread-badge")?.textContent).toBe("1");
    await act(async () => row(parent.id).click());
    expect(props.select).toHaveBeenLastCalledWith(id);
  }
  await draw(props);
  expect(row(parent.id).querySelector(".unread-badge")).toBeNull();
});

it("refreshes the selected row, pins, translated host hints and local clock without a new message", async () => {
  const props = fixture();
  await draw(props);
  const label = () => row("c2").querySelector(".host-source-badge")?.getAttribute("aria-label");
  const original = label();
  expect(original).toContain("Host");
  await act(async () => { setLocale("en"); });
  expect(label()).not.toBe(original);
  expect(label()).toContain("Host");
  rendered.mockClear();
  await draw({ ...props, selected: "c3", pins: ["c4"] });
  expect(row("c1").hasAttribute("aria-current")).toBe(false);
  expect(row("c3").getAttribute("aria-current")).toBe("page");
  expect(document.querySelector(".conversation-row")).toBe(row("c4"));
  expect(rendered.mock.calls.flat().sort()).toEqual(["c1", "c3", "c4"]);
  const offset = new Date().getTimezoneOffset();
  const zone = vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(offset + 60);
  try {
    rendered.mockClear();
    await draw({ ...props, selected: "c3", pins: ["c4"] });
    expect(rendered).toHaveBeenCalledWith("c2");
  } finally { zone.mockRestore(); }
});

it("refreshes folded totals in a cross-host folder and shows the current row on expansion", async () => {
  const props = fixture();
  props.slice = { kind: "folder", folderId: "work", crossHost: {
    sources: [], visibleKeys: ["work"], itemKey: "work", hasAnyPinned: false,
  } };
  await draw(props);
  const heading = document.querySelector<HTMLButtonElement>(".folder-heading")!;
  await act(async () => heading.click());
  expect(heading.getAttribute("aria-expanded")).toBe("false");
  rendered.mockClear();
  await draw({ ...props, activity: { c7: message("while folded") } });
  expect(heading.querySelector(".unread-badge")?.textContent).toBe("1");
  expect(rendered.mock.calls).toEqual([["c7"]]);
  await act(async () => heading.click());
  expect(heading.getAttribute("aria-expanded")).toBe("true");
  expect(row("c7").textContent).toContain("while folded");
  await draw(props);
  expect(row("c7").querySelector(".unread-badge")).toBeNull();
});
