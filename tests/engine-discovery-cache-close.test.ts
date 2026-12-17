import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { clearDiscoveryCaches, scanExecutableCandidates, type CommandRunner } from "../src/host-cli/engine-discovery.js";
import { HubEngineSettings } from "../src/hub/engine-settings.js";
import { engineDiscoveryCacheFile, catalogHostEnvironment, hostEngineEnvironment, readHostEngineSettings } from "../src/runtime/host-engine-settings.js";
import { withFileMutex } from "../src/state/file-mutex.js";

const roots: string[] = [];
afterEach(async () => {
  clearDiscoveryCaches();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

/** A state folder plus an environment whose PATH holds a `codex`, so discovery has a path to cache. */
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "engine-cache-close-"));
  roots.push(root);
  const state = path.join(root, "state"), bin = path.join(root, "bin");
  await mkdir(state, { recursive: true, mode: 0o700 }); await mkdir(bin);
  await writeFile(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n"); await chmod(path.join(bin, "codex"), 0o755);
  return { state, env: { HOME: root, PATH: bin } as NodeJS.ProcessEnv };
}
const cacheEntries = async (state: string) => (await readdir(state)).filter(name => name.startsWith("engine-discovery-cache"));
const until = async (check: () => boolean) => { while (!check()) await new Promise(resolve => setImmediate(resolve)); };

it.runIf(process.platform !== "win32")("close() stops a running probe, waits for it, and writes no discovery cache or lock", async () => {
  const { state, env } = await fixture();
  const started: string[] = [];
  let running = 0;
  // Stands in for a spawned child: it only "exits" when the owner's close aborts it.
  const runner: CommandRunner = (file, _args, options) => new Promise((_resolve, reject) => {
    started.push(file); running++;
    options.signal?.addEventListener("abort", () => setImmediate(() => { running--; reject(new Error("killed")); }), { once: true });
  });
  const settings = new HubEngineSettings(state, () => env);
  const warm = settings.warmDiscovery({ runner });
  await until(() => started.length > 0);
  await settings.close();
  expect(running).toBe(0);
  await expect(warm).rejects.toThrow("engine_discovery_aborted");
  // No discovery step starts once closing began.
  expect(await settings.warmDiscovery({ runner })).toEqual({});
  expect(started).toHaveLength(1);
  expect(await cacheEntries(state)).toEqual([]);
});

it.runIf(process.platform !== "win32")("yields between engine lookups and can close before publishing discovery", async () => {
  const { state, env } = await fixture();
  const settings = new HubEngineSettings(state, () => env);
  const warm = settings.warmDiscovery({ probeShell: false }).catch((error: unknown) => error);
  try {
    // No shell is running: the event-loop turn comes from the engine diagnosis.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settings.hasDiscoverySnapshot).toBe(false);
  } finally {
    await settings.close();
    await warm;
  }
  expect(await warm).toMatchObject({ message: "engine_discovery_aborted" });
  expect(await cacheEntries(state)).toEqual([]);
});

it.runIf(process.platform !== "win32")("close() waits for a cache write already in progress and leaves it complete", async () => {
  const { state, env } = await fixture();
  const file = engineDiscoveryCacheFile(state);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  // Hold the cache's mutex so the writer is provably in progress when close() starts.
  let locked!: () => void;
  const lockTaken = new Promise<void>(resolve => { locked = resolve; });
  const holder = withFileMutex(file, async () => { locked(); await held; });
  await lockTaken;
  const settings = new HubEngineSettings(state, () => env);
  const runner: CommandRunner = async () => ({ stdout: "", stderr: "" });
  const warm = settings.warmDiscovery({ runner });
  await until(() => settings.hasDiscoverySnapshot);
  let closed = false;
  const closing = settings.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(closed).toBe(false);
  release();
  await holder; await closing; await warm;
  expect(await cacheEntries(state)).toEqual(["engine-discovery-cache.json"]);
  const written = JSON.parse(await readFile(file, "utf8"));
  expect(written.paths.codex).toBe(path.join(env.PATH!, "codex"));
});

it.runIf(process.platform !== "win32")("yields inside one long PATH and aborts cached fallback resolution before the last entry", async () => {
  const { state, env } = await fixture();
  const paths = [...Array.from({ length: 32 }, (_, n) => path.join(state, "missing-" + n)), env.PATH!];
  const base = { ...env, PATH: paths.join(":") };
  const settings = readHostEngineSettings(state);
  const live = { paths: { codex: path.join(env.PATH!, "codex") } };
  const expected = hostEngineEnvironment(state, base, settings, { liveDiscovery: live });
  const controller = new AbortController();
  let now = 0;
  // Advance just the scan clock. No slow mounts or timing assertions needed.
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now += 20);
  try {
    const scan = scanExecutableCandidates("codex", paths.map(dir => ({ dir, rule: "path" })), base, process.platform);
    expect(scan.next().done).toBe(false);
    const read = catalogHostEnvironment(state, base, settings, live, controller.signal);
    controller.abort();
    await expect(read).rejects.toThrow("engine_discovery_aborted");
  } finally { clock.mockRestore(); }
  await expect(catalogHostEnvironment(state, base, settings, live, new AbortController().signal)).resolves.toEqual(expected);
});
