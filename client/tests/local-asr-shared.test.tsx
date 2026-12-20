import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import { LocalAsrSetup } from "../src/LocalAsrSetup.js";
import { setLocale } from "../src/i18n.js";

/** What the host answers for a machine with no TaroBird speech service. */
const idle = { platform: "darwin", supported: true, installed: false, pythonPresent: true, modelPresent: false, running: false, managed: false,
  legacyService: false, activeRequests: null, watchdog: null, autostart: "disabled", job: null };
const own = { ...idle, installed: true, modelPresent: true, running: true, managed: true, autostart: "login" };

let root: Root, container: HTMLElement, answer: Record<string, unknown>, posts: string[];
const connection = () => ({
  state: { status: "online", user: { role: "owner" }, asrSetupAvailable: true }, identity: { hubPublicKey: "host_a" },
  subscribe: () => () => undefined,
  http: async (path: string, init?: { method?: string }) => { if (init?.method === "POST") { posts.push(path); throw new Error("fixture_no_install"); } return answer; },
}) as unknown as HubConnection;
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll("button")].find(value => (value.textContent ?? "").includes(label));
const refresh = () => act(async () => { (container.querySelector("button[aria-label]") as unknown as HTMLButtonElement).click(); });
async function show(state: Record<string, unknown>) {
  answer = state;
  await act(async () => root.render(<LocalAsrSetup connection={connection()}/>));
}

beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  posts = [];
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  setLocale("zh");
  container = dom.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("zh");
});

it("names a ready shared service instead of reporting a missing or managed one", async () => {
  await show({ ...idle, sharedLocal: "qingyu-qwen", ffmpegPresent: true });
  expect(text()).toContain("已检测到本机语音服务");
  expect(text()).toContain("清语 · Qwen3-ASR 0.6B");
  for (const absent of ["未安装", "尚未启用本地语音", "本地语音已启用", "内存回收", "检测到现有语音服务", "ffmpeg"]) expect(text()).not.toContain(absent);
  expect(container.querySelector("[role=alert]")).toBeNull();
  expect(button("安装并启用本地语音")).toBeUndefined();
  // The earlier installation is a stated second choice, and still asks first.
  await act(async () => button("改为安装 TaroBird 自带服务")!.click());
  expect(text()).toContain("这台主机已有可用的本机语音服务，通常无需再装。");
  expect(button("确认安装")).toBeDefined();
  expect(posts).toEqual([]);
});

it("follows the host as the shared service changes, appears or goes away", async () => {
  await show({ ...idle, sharedLocal: "qingyu-qwen" });
  await act(async () => button("改为安装 TaroBird 自带服务")!.click());
  expect(button("确认安装")).toBeDefined();
  // A confirmation written for one situation does not outlive it.
  answer = idle; await refresh();
  expect(text()).toContain("尚未启用本地语音");
  expect(text()).toContain("未安装");
  expect(text()).not.toContain("已检测到本机语音服务");
  expect(button("确认安装")).toBeUndefined();
  expect(button("安装并启用本地语音")).toBeDefined();
  answer = { ...idle, sharedLocal: "qingyu-sensevoice", ffmpegPresent: false }; await refresh();
  expect(text()).toContain("SenseVoice · 轻量");
  expect(container.querySelector("[role=alert]")!.textContent).toBe("主机未检测到 ffmpeg，语音可能无法转写。请在 Bot 所在主机安装 ffmpeg 后刷新。");
  // A kind this App does not know yet is still a shared service, not a missing one.
  answer = { ...idle, sharedLocal: "qingyu-next" }; await refresh();
  expect(text()).toContain("已检测到本机语音服务");
  expect(text()).toContain("本机兼容服务");
  expect(text()).not.toContain("未安装");
  expect(posts).toEqual([]);
});

it("keeps TaroBird's own and earlier services first when both are reported", async () => {
  await show({ ...own, sharedLocal: "qingyu-qwen" });
  expect(text()).toContain("本地语音已启用");
  expect(text()).toContain("语音模型");
  expect(text()).not.toContain("已检测到本机语音服务");
  answer = { ...idle, running: true, legacyService: true, modelPresent: true, sharedLocal: "qingyu-qwen" }; await refresh();
  expect(text()).toContain("检测到现有语音服务");
  expect(text()).not.toContain("已检测到本机语音服务");
  // TaroBird's service is registered but down: the shared one answers meanwhile.
  answer = { ...idle, installed: true, modelPresent: true, autostart: "login", sharedLocal: "qingyu-qwen" }; await refresh();
  expect(text()).toContain("已检测到本机语音服务");
  expect(text()).toContain("后台服务已注册，正在启动或暂时不可用");
  expect(button("改为安装 TaroBird 自带服务")).toBeUndefined();
});

it("shows a shared service on a Windows host without the unsupported installer note", async () => {
  await show({ ...idle, platform: "win32", supported: false, sharedLocal: "qingyu-qwen", ffmpegPresent: true });
  expect(text()).toContain("已检测到本机语音服务");
  expect(text()).not.toContain("Windows 暂不支持一键安装此服务");
  expect(button("改为安装 TaroBird 自带服务")).toBeUndefined();
  answer = { ...idle, platform: "win32", supported: false }; await refresh();
  expect(text()).toContain("Windows 暂不支持一键安装此服务");
  expect(text()).not.toContain("已检测到本机语音服务");
});

it("translates the shared state", async () => {
  await show({ ...idle, sharedLocal: "qingyu-qwen", ffmpegPresent: false });
  for (const [locale, status, service] of [["en", "Local speech service detected", "QingYu · Qwen3-ASR 0.6B"], ["ja", "このホストの音声サービスを検出しました", "QingYu · Qwen3-ASR 0.6B"]] as const) {
    await act(async () => setLocale(locale));
    expect(container.querySelector(".asr-status-line")!.textContent).toBe(status);
    expect(container.querySelector("dd")!.textContent).toBe(service);
    expect(container.querySelector("[role=alert]")!.textContent).toContain("ffmpeg");
    expect(text()).not.toMatch(/清语|本机|主机/);
  }
});
