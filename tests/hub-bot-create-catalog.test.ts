import os from "node:os";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setOpenCodeCatalogReaderForTest } from "../src/runtime/opencode-model-discovery.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HostManagement } from "../src/host-cli/management.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubEngineSettings } from "../src/hub/engine-settings.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { BOT_CATALOG_DEFER_DEEPSEEK_QUERY, BOT_CATALOG_FAILURE_REASON_QUERY, BOT_CATALOG_WORKSPACE_METADATA_QUERY, type BotCatalog } from "../src/client-protocol/bots.js";

// Bot creation reads a model list only when a check needs it, and then only
// the chosen engine's (here a fixture `agy models` that records each run).
const hosts: { directory: string; hub: HubServer; closeControl: () => Promise<void>; trace: string }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { directory, hub, closeControl } of hosts.splice(0)) { await closeControl(); await hub.close(); await rm(directory, { recursive: true, force: true }); }
});
async function host(agyDelayMs: number, openCode?: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taro-catalog-")), trace = path.join(directory, "agy-trace");
  const missing = path.join(directory, "missing-engine");
  const hub = await HubServer.start({ stateDir: directory, managedBots: {
    entrypoint: path.resolve("tests/fixtures/managed-bot-worker.mjs"),
    env: {
      HOME: directory, USERPROFILE: directory, PATH: path.dirname(process.execPath),
      SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      TAROBOT_MODEL_DISCOVERY: "0",
      CODEX_EXECUTABLE: process.execPath, DSH_EXECUTABLE: process.execPath,
      CLAUDE_EXECUTABLE: missing, KIMI_EXECUTABLE: missing, PI_EXECUTABLE: missing,
      OMP_EXECUTABLE: missing, OPENCODE_EXECUTABLE: openCode ?? missing,
      ANTIGRAVITY_EXECUTABLE: path.resolve("tests/fixtures/agy-models-slow.mjs"),
      AGY_FIXTURE_DELAY_MS: String(agyDelayMs), AGY_FIXTURE_TRACE: trace,
    },
  } });
  const closeControl = await startHubControl(directory, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
  const result = { directory, hub, closeControl, trace }; hosts.push(result);
  const local = await LocalHostClient.connect(directory, { enroll: true });
  return { ...result, local, management: new HostManagement(local), runs: async () => (await readFile(trace, "utf8").catch(() => "")).split("\n").filter(Boolean).length };
}

it("validates OpenCode creation against the selected model and only returns the requested row", async () => {
  const root = await host(0, process.execPath);
  try {
    setOpenCodeCatalogReaderForTest(async () => ({
      status: "ready", defaultModel: "test/basic", models: [
        { id: "test/basic", efforts: ["", "low"] },
        { id: "test/long", efforts: ["", "max", "persistent"] },
      ],
    }));
    expect(await root.local.request("/api/bots/catalog/opencode?model=test%2Flong"))
      .toEqual({ id: "test/long", efforts: ["", "max", "persistent"] });
    expect(await root.local.request("/api/bots/catalog/opencode?model=test%2Fmissing")).toBeNull();
    const spec = { name: "OpenCode", engine: "opencode", workspace: "", effort: "persistent" } as const;
    await expect(root.management.createBot({ ...spec, requestId: "oc_no", model: "test/basic" }))
      .rejects.toMatchObject({ code: "bot_effort_incompatible" });
    await expect(root.management.createBot({ ...spec, requestId: "oc_yes", model: "test/long" }))
      .resolves.toBeDefined();
  } finally { setOpenCodeCatalogReaderForTest(undefined); root.local.close(); }
});

it("creates a Bot without reading any model list unless a check needs one", async () => {
  const root = await host(0);
  try {
    const read = vi.spyOn(BotManager.prototype, "engineCatalog");
    await root.management.createBot({ requestId: "codex_once", name: "Codex", engine: "codex", model: "gpt-6-astra", effort: "high", workspace: "" });
    await root.management.createBot({ requestId: "agy_default", name: "Default", engine: "antigravity", model: "", effort: "", workspace: "" });
    expect(read).not.toHaveBeenCalled(); expect(await root.runs()).toBe(0);
    // An Antigravity effort is validated against that engine's list, and only that one.
    await expect(root.management.createBot({ requestId: "agy_low", name: "Low", engine: "antigravity", model: "gemini-3.8-flash-high", effort: "low", workspace: "" })).rejects.toMatchObject({ code: "bot_effort_incompatible" });
    expect(read.mock.calls.map(call => call[0])).toEqual(["antigravity"]);
  } finally { root.local.close(); }
});

it("uses one effective Host environment for the first New Bot catalog on an empty Hub", async () => {
  const root = await host(0);
  try {
    const environment = vi.spyOn(HubEngineSettings.prototype, "catalogEnvironment");
    const syncEnvironment = vi.spyOn(HubEngineSettings.prototype, "environment");
    const options = new URLSearchParams({
      includePi: "1", includeOmp: "1", includeOpenCode: "1", includeCustomAgents: "1",
      [BOT_CATALOG_DEFER_DEEPSEEK_QUERY]: "1", [BOT_CATALOG_FAILURE_REASON_QUERY]: "1", [BOT_CATALOG_WORKSPACE_METADATA_QUERY]: "1",
    });
    const catalog = await root.local.request<BotCatalog>(`/api/bots/catalog?${options}`);
    expect(catalog.engines.map(engine => engine.id)).toEqual(["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp", "opencode"]);
    expect(catalog.engines.find(engine => engine.id === "codex")).toMatchObject({ available: true });
    expect(catalog.engines.find(engine => engine.id === "deepseek")).toMatchObject({ available: true, catalogDeferred: true });
    expect(catalog.customAgents).toEqual([]);
    expect(catalog.managedPrivateWorkspaces).toEqual([]);
    expect(environment).toHaveBeenCalledTimes(1);
    expect(syncEnvironment).not.toHaveBeenCalled();
  } finally { root.local.close(); }
});
