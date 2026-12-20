import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotMessageHostsContext, LocalHostKeyContext } from "../src/bot-message-hosts.js";
import type { ConnectedHost } from "../src/host-connections.js";
import { ChatInvitation, ProjectInvitation } from "../src/ProjectInvitation.js";
import { eligibleAfterReply, invitationReceipt, reserveInvitation, syncReceipt } from "../src/project-invitation.js";
import { ProjectStar } from "../src/ProjectStar.js";
import { isElectron, invoke, openDesktopUrl } from "../src/desktop-bridge.js";
import type { Message } from "../../src/client-protocol/index.js";
import type { UserReply } from "../src/user-reply-status.js";

vi.mock("../src/desktop-bridge.js", () => ({ openDesktopUrl: vi.fn(), isElectron: vi.fn(() => false), invoke: vi.fn() }));
const saved = new Map<string, string>();
const host = (key = "local", http = vi.fn().mockResolvedValue({ claimed: true })) => ({
  host: { publicKey: key }, connection: {
    identity: { hubPublicKey: key },
    state: { status: "online", user: { role: "owner" }, hostCapabilities: ["project.invitation.v1"] },
    http, subscribeOutboxQueued: vi.fn(() => () => {}),
  },
}) as unknown as ConnectedHost;
let root: Root, container: HTMLElement, local: ConnectedHost;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(isElectron).mockReturnValue(false);
  saved.clear(); local = host();
  const dom = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) });
  document.hasFocus = () => true;
  container = document.querySelector("main")!;
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const render = (content: React.ReactNode) => act(async () => {
  root.render(<LocalHostKeyContext.Provider value="local"><BotMessageHostsContext.Provider value={[local]}>
    {content}
  </BotMessageHostsContext.Provider></LocalHostKeyContext.Provider>);
});
const invite = () => container.querySelector(".project-invite");

it("requires the tenth successful send and three usage days, with no retroactive history credit", async () => {
  const messages = [{ authorType: "user", clientMsgId: "out", id: "m" }] as Message[];
  const chat = (state: UserReply["state"], idle: boolean) => <ChatInvitation connection={local.connection!} messages={messages} idle={idle}
    replies={new Map([["m", [{ state, messageId: "a", botId: "b" }]]])}/>;
  for (let i = 0; i < 9; i++) expect(eligibleAfterReply(new Date(2026, 0, 1 + i % 3))).toBe(false);
  await render(chat("done", true)); await wait(35_000); expect(invite()).toBeNull();
  const onSend = vi.mocked(local.connection!.subscribeOutboxQueued).mock.calls[0]![0];
  onSend({ v: 1, type: "message.send", conversationId: "c", clientMsgId: "out", text: "hello" } as Parameters<typeof onSend>[0]);
  for (const phase of ["error", "stopped", "interrupted", "partial"] as const) {
    await render(chat(phase, true)); expect(eligibleAfterReply()).toBe(false);
  }
  await render(chat("done", false)); await wait(31_000);
  expect(invite()).toBeNull(); expect(eligibleAfterReply()).toBe(true);
  await render(chat("done", true)); await wait(29_000);
  window.dispatchEvent(new window.Event("pointerdown")); await wait(29_500);
  expect(invite()).toBeNull(); await wait(500); expect(invite()).not.toBeNull();
  expect(openDesktopUrl).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "Escape" })); });
  expect(invite()).toBeNull();
  await render(null); await render(<ProjectInvitation placement="first"/>); await wait(40_000);
  expect(invite()).toBeNull();
});

it("ten completions on one day are insufficient and the idle reminder expires once", async () => {
  for (let i = 0; i < 12; i++) expect(eligibleAfterReply(new Date(2026, 0, 1))).toBe(false);
  expect(eligibleAfterReply(new Date(2026, 0, 2))).toBe(false);
  expect(eligibleAfterReply(new Date(2026, 0, 3))).toBe(true);
  await render(<ProjectInvitation/>); await wait(30_000); expect(invite()).not.toBeNull();
  await wait(20_000); expect(invite()).toBeNull();
  await wait(80_000); expect(invite()).toBeNull();
});

it("never shows if storage is blocked, silently fails to persist, or a common host vetoes", async () => {
  const original = localStorage;
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error(); } });
  expect(await reserveInvitation([local], "local")).toBe(false);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  expect(await reserveInvitation([local], "local")).toBe(false);
  expect(local.connection!.http).not.toHaveBeenCalled();
  vi.stubGlobal("localStorage", original);
  const second = host("shared", vi.fn().mockResolvedValue({ claimed: false }));
  expect(await reserveInvitation([local, second], "local")).toBe(false);
  expect(await reserveInvitation([host("other")], "other")).toBe(false);
  expect(saved.get(invitationReceipt)).toBe("1");
});

it("coalesces reservations and syncs a receipt once to a newly available owner host only", async () => {
  const winner = await Promise.all([reserveInvitation([local], "local"), reserveInvitation([local], "local")]);
  expect(winner).toEqual([true, false]);
  const second = host("shared"), offline = host("offline"), old = host("legacy");
  offline.connection!.state.status = "offline"; old.connection!.state.hostCapabilities = [];
  for (let i = 0; i < 2; i++) syncReceipt([second, old, offline, local]);
  expect(local.connection!.http).toHaveBeenCalledOnce();
  expect(second.connection!.http).toHaveBeenCalledOnce();
  expect(offline.connection!.http).not.toHaveBeenCalled();
  expect(old.connection!.http).not.toHaveBeenCalled();
});

it("fails closed on an ambiguous grant and ignores a late reply after unmount", async () => {
  const failed = host("lost", vi.fn().mockRejectedValue(new Error("offline")));
  expect(await reserveInvitation([failed], "lost")).toBe(false);
  expect(await reserveInvitation([local], "local")).toBe(false);
  saved.clear();
  let resolve!: (value: { claimed: boolean }) => void;
  local = host("local", vi.fn(() => new Promise(done => { resolve = done; })));
  await render(<ProjectInvitation placement="first"/>); await wait(0); await render(null);
  await act(async () => { resolve({ claimed: true }); });
  await render(<ProjectInvitation placement="first"/>); await wait(0);
  expect(invite()).toBeNull();
});

it("keeps the close control available while opening the browser, with no automatic retry", async () => {
  vi.mocked(openDesktopUrl).mockReturnValueOnce(new Promise(() => {}));
  await render(<ProjectInvitation placement="first"/>); await wait(0);
  const star = container.querySelector<HTMLButtonElement>(".project-star")!;
  await act(async () => { star.click(); star.click(); container.querySelector<HTMLButtonElement>(".project-dismiss")!.click(); });
  expect(invite()).toBeNull(); expect(openDesktopUrl).toHaveBeenCalledOnce();
  expect(openDesktopUrl).toHaveBeenCalledWith("https://github.com/cloveric/tarobird");
});

it("counts the welcome footer once, even if ignored before first chat", async () => {
  await render(<ProjectInvitation placement="welcome"/>); await wait(0);
  expect(invite()?.textContent).toContain("打开 GitHub");
  await render(null);
  for (const placement of ["welcome", "first", "idle"] as const) {
    await render(<ProjectInvitation placement={placement}/>); await wait(31_000);
    expect(invite()).toBeNull();
    await render(null);
  }
  expect(local.connection!.http).toHaveBeenCalledOnce();
  expect(openDesktopUrl).not.toHaveBeenCalled();
});

it("never renders the account name in the welcome page, chat, reminder or About", async () => {
  vi.mocked(isElectron).mockReturnValue(true);
  vi.mocked(invoke).mockResolvedValue({ mode: "direct", login: "sample-login" });
  for (const placement of ["welcome", "first", "idle", "about"] as const) {
    local = host();
    saved.clear();
    await render(placement === "about" ? <ProjectStar/> : <ProjectInvitation placement={placement}/>);
    await wait(placement === "idle" ? 30_000 : 0);
    const button = container.querySelector<HTMLButtonElement>(".project-star")!;
    expect(button.textContent).toContain("在 GitHub 加星");
    expect(container.innerHTML).not.toContain("sample-login");
    await act(async () => button.click());
    await render(null);
  }
  expect(vi.mocked(invoke).mock.calls).toEqual(Array(4).fill(["desktop_project_star", {}]));
  expect(openDesktopUrl).not.toHaveBeenCalled();
});

it("never flashes the star action during the check or for an already-starred account", async () => {
  vi.mocked(isElectron).mockReturnValue(true);
  let finish!: (value: { mode: "starred" }) => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise(done => { finish = done; }));
  await render(<ProjectInvitation placement="welcome"/>); await wait(0);
  expect(container.querySelector(".project-star")).toBeNull();
  await act(async () => finish({ mode: "starred" }));
  expect(invite()).toBeNull();
});
