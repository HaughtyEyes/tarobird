import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { probePackageManagerBinDirectories } from "../src/host-cli/engine-discovery.js";
import { HubCustomAgents } from "../src/hub/custom-agents.js";
import { HubEngineSettings } from "../src/hub/engine-settings.js";
import { customAgentsFile } from "../src/runtime/custom-acp-agents.js";
import { findCatalogExecutable, resolveEngineExecutable } from "../src/runtime/engine-process.js";
import { readHostEngineSettings, resolveDiscoveredEngines, resolveDiscoveredEnginesAsync } from "../src/runtime/host-engine-settings.js";
import { deferred } from "./helpers/deferred.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, access: vi.fn(fs.access) };
});
const roots: string[] = [];
afterEach(async () => {
  vi.mocked(access).mockReset();
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "async-engine-"));
  roots.push(home);
  const first = path.join(home, "slow mount"), next = path.join(home, "next");
  await mkdir(first); await mkdir(next);
  const env = { HOME: home, PATH: [first, next].join(path.delimiter), PATHEXT: ".cmd" };
  const install = async (dir: string, name: string) => {
    const file = path.join(dir, process.platform === "win32" ? name + ".cmd" : name);
    await writeFile(file, ""); await chmod(file, 0o755);
    return file;
  };
  return { home, first, next, env, install };
}

it("does not skip a slow first match or launch a later copy while checking a catalog", async () => {
  const { first, next, env, install } = await fixture();
  const winner = await install(first, "codex");
  await install(next, "codex");
  const gate = deferred<void>(), entered = deferred<void>();
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(access).mockImplementation(async (file, mode) => {
    if (file === winner) { entered.resolve(); await gate.promise; }
    return real.access(file, mode);
  });
  const lookup = findCatalogExecutable("codex", env);
  try {
    expect(await Promise.race([entered.promise.then(() => "waiting"), lookup.then(() => "finished")])).toBe("waiting");
    expect(vi.mocked(access).mock.calls.some(([file]) => path.dirname(String(file)) === next)).toBe(false);
  } finally { gate.resolve(); }
  const found = await lookup;
  expect(found).toBe(winner);
  expect(found).toBe(resolveEngineExecutable("codex", env));
});

it("does not start a package manager if the host closed during the path check", async () => {
  const { first, install } = await fixture();
  const npm = await install(first, "npm");
  const controller = new AbortController(), runner = vi.fn(async () => ({ stdout: "", stderr: "" }));
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(access).mockImplementation(async (file, mode) => {
    if (file === npm) controller.abort();
    return real.access(file, mode);
  });
  await expect(probePackageManagerBinDirectories({ searchDirs: [first], signal: controller.signal, runner }))
    .rejects.toThrow("engine_discovery_aborted");
  expect(runner).not.toHaveBeenCalled();
});

it("waits for a running package manager on abort without starting a slower sibling", async () => {
  const { first, install } = await fixture();
  const npm = await install(first, "npm"), pnpm = await install(first, "pnpm");
  const controller = new AbortController();
  const started = deferred<void>(), exited = deferred<void>(), checking = deferred<void>();
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(access).mockImplementation(async (file, mode) => {
    if (file === pnpm) {
      await started.promise;
      controller.abort();
      checking.resolve();
    }
    return real.access(file, mode);
  });
  const launched: string[] = [];
  let settled = false;
  const result = probePackageManagerBinDirectories({
    searchDirs: [first], signal: controller.signal,
    runner: async file => {
      launched.push(file);
      started.resolve();
      await exited.promise;
      return { stdout: "", stderr: "" };
    },
  }).catch((error: unknown) => error).finally(() => { settled = true; });
  try {
    await checking.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { exited.resolve(); }
  expect(await result).toMatchObject({ message: "engine_discovery_aborted" });
  expect(launched).toEqual([npm]);
});

it("checks custom agents asynchronously with the same PATH, order and missing entries as launch", async () => {
  const { home, first, next, env, install } = await fixture();
  const executable = await install(next, "agent");
  const agents = new HubCustomAgents(home, () => env);
  await writeFile(customAgentsFile(home), JSON.stringify({ version: 1, agents: ["missing", "agent"].map(id => ({
    id, name: id, executable: id, protocol: "acp-stdio", args: [], capabilities: null, verifiedAt: null,
  })) }));
  const found = await agents.catalog(env);
  expect(found).toEqual(agents.list().agents);
  expect(found.map(row => row.resolvedExecutable)).toEqual([executable, null]);
  expect(vi.mocked(access).mock.calls.some(([file]) => path.dirname(String(file)) === first)).toBe(true);
});

it.runIf(process.platform !== "win32")("keeps link diagnostics, manual overrides and cache fallback identical", async () => {
  const { home, first, next, env, install } = await fixture();
  const target = await install(next, "codex");
  const onlyCached = await install(home, "old-kimi");
  const missing = path.join(home, "missing-claude");
  await install(next, "claude");
  await symlink("../broken", path.join(first, "codex"));
  await symlink(target, path.join(first, "agy"));
  const noExecute = await install(home, "text");
  await chmod(noExecute, 0o600);
  await symlink(noExecute, path.join(first, "omp"));
  const settings = readHostEngineSettings(home);
  settings.paths.claude = missing;
  const options = {
    directory: home, base: env, settings,
    cache: { format: 1 as const, paths: { kimi: onlyCached, codex: onlyCached } },
    probe: { at: 0, shell: { ok: false, status: "skipped" as const, pathDirs: [], resolvedCommands: {} }, packageManagerDirs: [], windowsRegistryDirs: [] },
  };
  const result = await resolveDiscoveredEnginesAsync(options, new AbortController().signal);
  expect(result).toEqual(resolveDiscoveredEngines(options));
  const rows = Object.fromEntries(result.engines.map(row => [row.id, row]));
  expect(rows.codex).toMatchObject({ executable: target, danglingLinks: [{ linkPath: path.join(first, "codex"), targetPath: path.join(home, "broken") }] });
  expect(rows.kimi.executable).toBe(onlyCached);
  expect(rows.claude).toMatchObject({ available: false, command: missing });
  expect(rows.antigravity.executable).toBe(path.join(first, "agy"));
  expect(rows.omp.danglingLinks).toEqual([]);
  const hub = new HubEngineSettings(home, () => env);
  try {
    vi.mocked(access).mockClear();
    await hub.statusAsync(undefined, { probeShell: false, probeVersions: false });
    expect(vi.mocked(access).mock.calls.some(([file]) => file === target)).toBe(true);
  } finally { await hub.close(); }
});
