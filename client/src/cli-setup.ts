import { engineSettingsSchema, type EngineSettingsState, type HostEngine } from "../../src/client-protocol/engine-settings.js";
import { customAgentsStateSchema } from "../../src/client-protocol/custom-agents.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";

export type SetupPlatform = "darwin" | "win32" | "linux";
export const SETUP_PLATFORMS: Record<SetupPlatform, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

type Install = { unix: string; win32?: string };
/** Vendor instructions, each checked against the vendor's own page on
 * 2026-12-19; every `unix` command was also run on a Mac without any CLI.
 * `run` starts the sign-in. Several installers leave their folder off PATH, so
 * a plain `claude` would not be found: those entries name the installed file. */
export const CLI_SETUP: Record<HostEngine, {
  command: string; vendor: string; method: string; note: string; foot: string; before: string; docs: string; install: Install;
  run: { unix: string; win32: string; slashLogin?: true };
}> = {
  codex: {
    command: "codex", vendor: "OpenAI", method: "官方脚本",
    note: "OpenAI 官方 CLI，支持 ChatGPT 订阅或密钥。", foot: "另支持 Homebrew / npm",
    before: "需要 ChatGPT 付费订阅，或按官网文档配置 API 密钥。",
    docs: "https://developers.openai.com/codex/cli",
    install: { unix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", win32: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' },
    run: { unix: "~/.local/bin/codex", win32: "codex" },
  },
  claude: {
    command: "claude", vendor: "Anthropic", method: "原生安装器",
    note: "Anthropic 官方 CLI，需订阅或 Console 账号。", foot: "另支持 Homebrew / WinGet",
    before: "需要 Claude 付费订阅或 Anthropic Console 账号。优先使用官方原生安装器；用 npm 12 安装需要额外步骤。",
    docs: "https://code.claude.com/docs/en/setup",
    install: { unix: "curl -fsSL https://claude.ai/install.sh | bash", win32: "irm https://claude.ai/install.ps1 | iex" },
    run: { unix: "~/.local/bin/claude", win32: '& "$env:USERPROFILE\\.local\\bin\\claude.exe"' },
  },
  antigravity: {
    command: "agy", vendor: "Google", method: "官方脚本",
    note: "Google 官方 CLI（非 npm 包），使用 Google 账号登录。", foot: "≥ 1.5.10 走 ACP",
    before: "需要 Google 账号。请使用官方脚本安装，它不是 npm 包。",
    docs: "https://antigravity.google/docs/cli/install",
    install: { unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash", win32: "irm https://antigravity.google/cli/install.ps1 | iex" },
    run: { unix: "~/.local/bin/agy", win32: '& "$env:LOCALAPPDATA\\agy\\bin\\agy.exe"' },
  },
  // The README names these code.kimi.com commands in every language; the English
  // guide shows the same script on code.kimi.ai.
  kimi: {
    command: "kimi", vendor: "月之暗面", method: "官方脚本",
    note: "无需 Node；Windows 需先安装 Git。", foot: "Kimi 账号或 API 密钥",
    before: "需要 Kimi 账号或 Moonshot 开放平台 API 密钥。Windows 首次启动前请先安装 Git for Windows。",
    docs: "https://github.com/MoonshotAI/kimi-code#readme",
    install: { unix: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash", win32: "irm https://code.kimi.com/kimi-code/install.ps1 | iex" },
    run: { unix: "~/.kimi-code/bin/kimi login", win32: '& "$env:USERPROFILE\\.kimi-code\\bin\\kimi.exe" login' },
  },
  // The vendor's README only shows `npx`, which leaves no `dsh` for the host to
  // find; this is the same package installed globally.
  deepseek: {
    command: "dsh", vendor: "DeepSeek", method: "npm",
    note: "需先在终端初始化 Web 或 Desktop 配置，TaroBird 不代建。", foot: "需 Node 环境",
    before: "需要 Node.js 24.22.3 及以上的 24 版，或 26.13.1 及以上。官网示例用 npx 临时运行；TaroBird 需要全局安装的 dsh 命令。",
    docs: "https://github.com/deepseek-ai/deepseek-harness",
    install: { unix: "npm install -g @deepseek-ai/dsh", win32: "npm install -g @deepseek-ai/dsh" },
    run: { unix: "dsh web", win32: "dsh web" },
  },
  pi: {
    command: "pi", vendor: "多模型", method: "npm",
    note: "轻量多模型代理，支持接入多家 API 服务。", foot: "Node ≥ 22.19",
    before: "需要 Node.js 22.19 或更高版本，以及任一模型服务的订阅或 API 密钥。",
    docs: "https://pi.dev/docs",
    install: { unix: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent", win32: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent" },
    run: { unix: "pi", win32: "pi", slashLogin: true },
  },
  omp: {
    command: "omp", vendor: "社区发行", method: "官方脚本",
    note: "Pi 增强发行版，官方脚本安装后无需 Node。", foot: "支持多家模型服务",
    before: "需要任一模型服务的账号或 API 密钥。请使用官方脚本安装；npm 包还需要另装 Bun。",
    docs: "https://omp.sh/docs/install",
    install: { unix: "curl -fsSL https://omp.sh/install | sh", win32: "irm https://omp.sh/install.ps1 | iex" },
    run: { unix: "~/.local/bin/omp", win32: '& "$env:LOCALAPPDATA\\omp\\omp.exe"' },
  },
  // The vendor has no Windows installer or package, only a program to download.
  opencode: {
    command: "opencode", vendor: "开源", method: "官方脚本",
    note: "开源终端代理，支持接入多家模型服务。", foot: "Windows 需下载程序",
    before: "需要任一模型服务的账号或 API 密钥。Windows 没有安装命令，请从官网文档下载程序。",
    docs: "https://opencode.ai/docs/",
    install: { unix: "curl -fsSL https://opencode.ai/v2/install | bash" },
    run: { unix: "~/.opencode/bin/opencode auth login", win32: "opencode auth login" },
  },
};

export type EngineRows = EngineSettingsState["engines"];
/** Which supported CLIs this host has. This reads the same detection as the
 * path settings and starts no model catalog, so a first launch stays quick. */
export async function detectClis(connection: HubConnection, refresh: boolean, signal: AbortSignal): Promise<{ rows: EngineRows; usable: boolean }> {
  const bounded = anySignal([signal, timeoutSignal(20_000)]);
  const { engines: rows } = engineSettingsSchema.parse(await connection.http(`/api/settings/engines?includePi=1&includeOmp=1&includeOpenCode=1${refresh ? "&refresh=1" : ""}`, { signal: bounded }));
  if (rows.some(row => row.available)) return { rows, usable: true };
  if (!connection.state.customAgentsAvailable) return { rows, usable: false };
  const { agents } = customAgentsStateSchema.parse(await connection.http("/api/settings/custom-agents", { signal: bounded }));
  return { rows, usable: agents.some(agent => agent.available) };
}
