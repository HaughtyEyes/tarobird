import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import { CliSetupPage } from "../src/CliSetupPage.js";
import { CLI_SETUP, detectClis } from "../src/cli-setup.js";
import { hostEngineSchema, type EngineSettingsState } from "../../src/client-protocol/engine-settings.js";

const mocks = vi.hoisted(() => ({ copy: vi.fn(async () => undefined), open: vi.fn(async () => undefined), reveal: vi.fn() }));
vi.mock("../src/clipboard-write.js", () => ({ writeClipboardText: mocks.copy }));
vi.mock("../src/desktop-bridge.js", async load => ({ ...await load<object>(), openDesktopUrl: mocks.open }));
vi.mock("../src/CustomAgentsSettings.js", () => ({ CustomAgentRegistrationDialog: () => null, CustomAgentsSettings: () => null }));
vi.mock("../src/EngineSettings.js", () => ({ EngineSettings: () => null }));

const settings = (available: string[] = []): EngineSettingsState => ({
  revision: "1", platform: "darwin", searchPaths: [], receipt: null,
  engines: hostEngineSchema.options.map(id => ({ id, override: null, source: "auto" as const, command: id, executable: null, available: available.includes(id) })),
});
const agent = (available: boolean) => ({ id: "mine", name: "Mine", protocol: "acp-stdio", executable: "/mine", args: [], available, resolvedExecutable: null, verifiedAt: null, capabilities: null });
let root: Root, container: HTMLElement;
beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window); vi.stubGlobal("document", dom.document); vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("matchMedia", () => ({ matches: false })); dom.HTMLElement.prototype.scrollIntoView = mocks.reveal;
  container = dom.document.getElementById("root") as unknown as HTMLElement; root = createRoot(container);
  mocks.copy.mockClear(); mocks.open.mockClear(); mocks.reveal.mockClear();
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

function host({ clis = [] as string[], agents = [] as ReturnType<typeof agent>[], platform = "darwin" } = {}) {
  const answer = { clis, agents, fail: false };
  const http = vi.fn(async (path: string, _init?: RequestInit) => {
    if (answer.fail) throw new Error("offline");
    return path.startsWith("/api/settings/custom-agents") ? { revision: "1", receipt: null, agents: answer.agents } : settings(answer.clis);
  });
  const state = { status: "online", hostPlatform: platform, customAgentsAvailable: true, engineSettingsAvailable: true };
  return { answer, http, connection: { state, http, subscribe: () => () => undefined } as unknown as HubConnection };
}
const button = (text: string) => [...container.querySelectorAll("button")].find(node => node.textContent?.includes(text))!;
const press = (node: Element) => act(async () => { node.dispatchEvent(new window.Event("click", { bubbles: true })); });
async function show(options?: Parameters<typeof host>[0]) {
  const fixture = host(options), found = vi.fn(), skip = vi.fn();
  await act(async () => root.render(<CliSetupPage connection={fixture.connection} rows={settings().engines} found={found} skip={skip}/>));
  return { ...fixture, found, skip };
}

it("covers every engine a host can detect, and repeats no command its vendor does not have", () => {
  expect(Object.keys(CLI_SETUP).sort()).toEqual([...hostEngineSchema.options].sort());
  expect(Object.entries(CLI_SETUP).filter(([, item]) => !item.install.win32).map(([id]) => id)).toEqual(["opencode"]);
  for (const item of Object.values(CLI_SETUP)) expect(item.docs).toMatch(/^https:\/\//);
  expect(CLI_SETUP.pi.install?.unix).toContain("--ignore-scripts");
});

it("starts the sign-in with the installed file when the installer leaves it off PATH", () => {
  // Seen on a Mac without any CLI: a new terminal finds neither of these by name.
  for (const id of ["claude", "antigravity", "omp"] as const) {
    expect(CLI_SETUP[id].run.unix).toBe(`~/.local/bin/${CLI_SETUP[id].command}`);
    expect(CLI_SETUP[id].run.win32).toMatch(new RegExp(`^& "\\$env:[A-Z]+\\\\.*\\\\${CLI_SETUP[id].command}\\.exe"$`));
  }
  for (const item of Object.values(CLI_SETUP)) for (const run of [item.run.unix, item.run.win32]) expect(run).toContain(item.command);
});

it("counts a working custom ACP agent as a usable CLI", async () => {
  const read = (options: Parameters<typeof host>[0]) => detectClis(host(options).connection, false, new AbortController().signal).then(result => result.usable);
  expect(await read({ clis: ["pi"] })).toBe(true);
  expect(await read({ agents: [agent(true)] })).toBe(true);
  expect(await read({ agents: [agent(false)] })).toBe(false);
  expect(await read({})).toBe(false);
});

it("starts on the host's system and shows the chosen engine's own command", async () => {
  await show({ platform: "win32" });
  expect(container.querySelector("[aria-pressed=true]")?.textContent).toBe("Windows");
  expect(container.querySelectorAll(".cli-setup-grid > button")).toHaveLength(8);
  expect(mocks.reveal).not.toHaveBeenCalled();
  expect(container.querySelector(".cli-setup-command div code")?.textContent).toBe("irm https://claude.ai/install.ps1 | iex");
  await press(button("macOS"));
  await press(container.querySelector("[data-engine=kimi]")!);
  await press(button("复制"));
  expect(mocks.copy).toHaveBeenCalledWith("curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash");
  expect(container.querySelector(".cli-setup-command button")?.textContent).toBe("已复制");
  const signIn = () => container.querySelectorAll(".cli-setup-detail li")[1]!;
  expect(signIn().textContent).toBe("运行 ~/.kimi-code/bin/kimi login，按提示完成登录");
  await press(signIn().querySelector("button")!);
  expect(mocks.copy).toHaveBeenLastCalledWith("~/.kimi-code/bin/kimi login");
  expect(signIn().querySelector("button")?.getAttribute("aria-label")).toBe("已复制");
  expect(container.querySelector(".cli-setup-command button")?.textContent).toBe("复制");
  await press(container.querySelector("[data-engine=pi]")!);
  expect(signIn().textContent).toBe("运行 pi，输入 /login 完成登录");
  await press(container.querySelector("[data-engine=opencode]")!);
  expect(container.querySelector(".cli-setup-command div code")?.textContent).toBe("curl -fsSL https://opencode.ai/v2/install | bash");
  await press(button("Windows"));
  expect(container.querySelector(".cli-setup-command code")).toBeNull();
  expect(container.querySelector(".cli-setup-detail li")?.textContent).toBe("打开官网文档，按对应系统安装");
  await press(button("打开官网文档"));
  expect(mocks.open).toHaveBeenCalledWith("https://opencode.ai/docs/");
});

it("checks again with a fresh detection and continues only when something was found", async () => {
  const page = await show();
  await press(button("装好了，重新检测"));
  expect(page.http.mock.calls[0]![0]).toContain("refresh=1");
  expect(container.querySelector("[role=status]")?.textContent).toContain("还没有检测到可用的 CLI");
  page.answer.fail = true;
  await press(button("装好了，重新检测"));
  expect(container.querySelector("[role=status]")?.textContent).toContain("这次检测没有完成");
  expect(page.found).not.toHaveBeenCalled();
  Object.assign(page.answer, { fail: false, clis: ["codex"] });
  await press(button("装好了，重新检测"));
  expect(page.found).toHaveBeenCalledTimes(1);
  await press(button("先跳过，进入界面"));
  expect(page.skip).toHaveBeenCalledTimes(1);
});
