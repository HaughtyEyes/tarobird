import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FirstChatSetup } from "../src/FirstChatSetup.js";
import { forgetFirstChat, rememberFirstChat, useFirstChat } from "../src/first-chat.js";
import { setLocale } from "../src/i18n.js";

let root: Root, container: HTMLElement;
const saved = new Map<string, string>();
beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  saved.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } });
  setLocale("zh");
  container = dom.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  setLocale("zh");
});

const actions = () => ({ openVoice: vi.fn(), askBot: vi.fn(), openMore: vi.fn(), openLink: vi.fn(), dismiss: vi.fn() });
const press = (label: string) => act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent!.includes(label))!.click(); });
const releases = "https://github.com/cloveric/tarovoice/releases/latest";

it("sends each card to its existing setup entry", async () => {
  const run = actions();
  // QingYu has no Linux build, so a Linux host keeps the earlier voice card.
  await act(async () => root.render(<FirstChatSetup platform="linux" {...run}/>));
  expect(container.textContent).not.toContain("清语");
  await press("前往部署"); expect(run.openVoice).toHaveBeenCalledOnce(); expect(run.askBot).not.toHaveBeenCalled();
  expect(run.openLink).not.toHaveBeenCalled();
  await press("配置搜索"); expect(run.askBot.mock.calls).toEqual([["search"]]);
  await press("更多能力"); expect(run.openMore).toHaveBeenCalledOnce();
  await press("收起"); expect(run.dismiss).toHaveBeenCalledOnce();
  // Plain title and outline icons only: four line icons plus the dismiss mark, no sparkles.
  expect([...container.querySelectorAll("svg")].map(icon => icon.getAttribute("class"))).toEqual([
    expect.stringContaining("lucide-x"), expect.stringContaining("lucide-audio-lines"), expect.stringContaining("lucide-arrow-right"),
    expect.stringContaining("lucide-globe"), expect.stringContaining("lucide-arrow-right")]);
  expect(container.querySelector("h3")!.children).toHaveLength(0);
});

it("recommends QingYu on a Mac host and keeps the voice settings entry beside it", async () => {
  const run = actions();
  await act(async () => root.render(<FirstChatSetup platform="darwin" {...run}/>));
  const voice = container.querySelector("article")!;
  expect(voice.textContent).toContain("推荐清语 · Apple 芯片 Mac");
  // It promises neither a bundled model nor use from another host.
  expect(voice.textContent).toContain("装在这台电脑并启用本机识别后");
  expect(voice.textContent).toContain("模型需另行配置；已有本机千问可直接共用，无需重复安装。");
  expect(voice.textContent).not.toContain("前往部署");
  await press("下载清语"); expect(run.openLink.mock.calls).toEqual([[releases]]);
  expect(run.openVoice).not.toHaveBeenCalled(); expect(run.askBot).not.toHaveBeenCalled();
  await press("打开语音设置"); expect(run.openVoice).toHaveBeenCalledOnce();
  // The search card and the two closing controls are as before.
  await press("配置搜索"); expect(run.askBot.mock.calls).toEqual([["search"]]);
  await press("更多能力"); expect(run.openMore).toHaveBeenCalledOnce();
  await press("收起"); expect(run.dismiss).toHaveBeenCalledOnce();
  expect([...container.querySelectorAll("svg")].map(icon => icon.getAttribute("class"))).toEqual([
    expect.stringContaining("lucide-x"), expect.stringContaining("lucide-audio-lines"), expect.stringContaining("lucide-external-link"),
    expect.stringContaining("lucide-globe"), expect.stringContaining("lucide-arrow-right")]);
  expect([...voice.querySelectorAll("button")].map(button => button.className)).toEqual(["first-chat-alt", "primary"]);
});

it("asks the Bot for voice help on Windows instead of opening the unsupported installer", async () => {
  const run = actions();
  await act(async () => root.render(<FirstChatSetup platform="win32" {...run}/>));
  expect(container.textContent).not.toContain("前往部署");
  expect(container.textContent).not.toContain("打开语音设置");
  expect(container.textContent).toContain("推荐清语 · Windows x64");
  await press("让 Bot 协助配置"); expect(run.askBot.mock.calls).toEqual([["asr"]]); expect(run.openVoice).not.toHaveBeenCalled();
  await press("下载清语"); expect(run.openLink.mock.calls).toEqual([[releases]]);
});

it("keeps the earlier card when the host's system is unknown, and translates the new one", async () => {
  const run = actions();
  await act(async () => root.render(<FirstChatSetup {...run}/>));
  expect(container.textContent).toContain("前往部署");
  expect(container.textContent).not.toContain("清语");
  await act(async () => root.render(<FirstChatSetup platform="darwin" {...run}/>));
  for (const [locale, system, download, settings] of [["en", "QingYu recommended · Apple silicon Mac", "Download QingYu", "Open voice settings"], ["ja", "おすすめ：QingYu · Apple シリコン Mac", "QingYu をダウンロード", "音声設定を開く"]] as const) {
    await act(async () => setLocale(locale));
    const voice = container.querySelector("article")!;
    expect(voice.querySelector("small")!.textContent).toBe(system);
    expect([...voice.querySelectorAll("button")].map(button => button.textContent)).toEqual([settings, download]);
    // No source-language text is left in a translated card.
    expect(voice.textContent).not.toMatch(/清语|千问|本机/);
  }
});

it("matches exactly one chat on one host until it is forgotten", async () => {
  const shown: string[] = [];
  const Probe = ({ host, chat }: { host?: string; chat?: string }) => { if (useFirstChat(host, chat).isFirstChat) shown.push(`${host}/${chat}`); return null; };
  const view = <><Probe host="host_a" chat="chat_1"/><Probe host="host_b" chat="chat_1"/><Probe host="host_a" chat="chat_2"/><Probe host="host_a"/><Probe chat="chat_1"/></>;
  await act(async () => root.render(view));
  expect(shown).toEqual([]);
  await act(async () => rememberFirstChat(undefined, "chat_1"));
  expect(saved.size).toBe(0);
  await act(async () => rememberFirstChat("host_a", "chat_1"));
  expect(new Set(shown)).toEqual(new Set(["host_a/chat_1"]));
  shown.length = 0;
  await act(async () => forgetFirstChat());
  expect(shown).toEqual([]);
  expect(saved.size).toBe(0);
});

it("only opens the device dialog on request and keeps the three actions independent", async () => {
  const run = actions(), phonePairing = { open: vi.fn(), dismiss: vi.fn() };
  await act(async () => root.render(<FirstChatSetup {...run} platform="darwin" phonePairing={phonePairing}/>));
  expect(container.querySelectorAll("article")).toHaveLength(3);
  expect(phonePairing.open).not.toHaveBeenCalled();
  await press("连接手机");
  expect(phonePairing.open).toHaveBeenCalledOnce();
  expect(phonePairing.dismiss).not.toHaveBeenCalled();
  await press("稍后再说");
  expect(phonePairing.dismiss).toHaveBeenCalledOnce();
  for (const action of Object.values(run)) expect(action).not.toHaveBeenCalled();
});

it("keeps legacy suggestions and never recreates a used or replaced first-chat marker", async () => {
  const key = "tarobird:first-chat:v1";
  const legacy = JSON.stringify({ hostKey: "host", conversationId: "one" });
  saved.set(key, legacy);
  let state!: ReturnType<typeof useFirstChat>;
  const Probe = () => { state = useFirstChat("host", "one"); return null; };
  await act(async () => root.render(<Probe/>));
  expect(state).toEqual({ isFirstChat: true });
  await act(async () => rememberFirstChat("host", "one"));
  const defer = state.dismissPhone!;
  await act(async () => defer());
  expect(saved.get(key)).toEqual(legacy);
  expect(state).toEqual({ isFirstChat: true });
  await act(async () => forgetFirstChat());
  await act(async () => defer());
  expect(saved.size).toBe(0);
  await act(async () => rememberFirstChat("other", "two"));
  const other = saved.get(key);
  await act(async () => defer());
  expect(saved.get(key)).toEqual(other);
  expect(state.isFirstChat).toBe(false);
});
