import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { inspectEngines } from "../src/host-cli/doctor.js";
import { CliUpdateChecker } from "../src/hub/cli-updates.js";
import { cliInstallPlan } from "../src/hub/cli-install-plan.js";
import { HubEngineSettings } from "../src/hub/engine-settings.js";
import { resolveEngineLaunchPath } from "../src/runtime/engine-cli-fingerprint.js";
import { readEngineDiscoveryCache, writeEngineDiscoveryCache } from "../src/runtime/host-engine-settings.js";
import { resolveOpenCodeExecutable, scanOpenCodeAuto } from "../src/runtime/opencode-executable.js";

// Drive the real search order against a deterministic filesystem, including
// case-insensitive Windows paths, regardless of what the test machine has installed.
function scan(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, files: string[], options?: Parameters<typeof scanOpenCodeAuto>[2]) {
  const key = (file: string) => platform === "win32" ? file.toLowerCase() : file;
  const present = new Set(files.map(key));
  const search = scanOpenCodeAuto(env, platform, options);
  let step = search.next();
  while (!step.done) step = search.next(present.has(key(step.value.file)) ? "ok" : "missing");
  return step.value;
}

const local = "D:\\Test User\\AppData\\Local";
const programs = path.win32.join(local, "Programs");
const gui = path.win32.join(programs, "OpenCode", "OpenCode.exe");
const electron = path.win32.join(programs, "OpenCode", "resources", "opencode-cli.exe");
const mac = "/Applications/OpenCode.app/Contents/Resources/opencode-cli";

it.each([
  "ai.opencode.desktop/opencode-cli.exe",
  "ai.opencode.desktop/resources/opencode-cli.exe",
  "@opencodedesktop/resources/opencode-cli.exe",
  "OpenCode/resources/opencode-cli.exe",
])("detects the Windows %s install layout", relative => {
  const file = path.win32.join(programs, relative);
  expect(scan("win32", { LocalAppData: local }, [file])).toMatchObject({ executable: file, command: file, bundled: true });
});

it("skips the case-insensitive GUI match, including an old cached launcher, without hiding an npm shim", () => {
  const env = { USERPROFILE: "D:\\Test User", Path: path.win32.dirname(gui), PATHEXT: ".exe;.cmd" };
  const files = [gui, electron];
  const partial = scan("win32", env, [gui], { remembered: gui });
  expect(partial?.executable).toBeUndefined();
  expect(partial?.command.toLowerCase()).toBe(electron.toLowerCase());
  const match = scan("win32", env, files, { remembered: gui });
  expect(match?.command.toLowerCase()).toBe(electron.toLowerCase());
  expect(match?.bundled).toBe(true);
  const shim = "D:\\npm\\opencode.cmd";
  expect(scan("win32", { ...env, Path: env.Path + ";D:\\npm" }, [...files, shim])?.command).toBe(shim);
  expect(scan("win32", { LocalAppData: "relative" }, ["relative\\Programs\\OpenCode\\resources\\opencode-cli.exe"])).toBeUndefined();
});

it("prefers standalone, terminal and remembered CLIs over the macOS app", () => {
  const env = { HOME: "/home/example", PATH: "/opt/cli" };
  const file = "/opt/cli/opencode";
  expect(scan("darwin", env, [mac, file])).toMatchObject({ command: "opencode", executable: file });
  const other = "/opt/local/bin/opencode";
  expect(scan("darwin", env, [mac, other], { terminal: other })?.rule).toBe("login-shell");
  expect(scan("darwin", env, [mac, other], { remembered: other })?.executable).toBe(other);
  expect(scan("darwin", env, [mac])?.command).toBe(mac);
  expect(scan("darwin", env, ["/Applications/OpenCode.app/Contents/MacOS/OpenCode", "/opt/cli/opencode-cli"])).toBeUndefined();
});

it("distinguishes the Linux desktop launcher from the standalone command", () => {
  const cli = "/usr/share/opencode/opencode-cli";
  const env = { PATH: "/usr/bin" };
  expect(scan("linux", env, ["/usr/bin/opencode", cli])?.command).toBe(cli);
  expect(scan("linux", env, ["/usr/bin/opencode"])?.command).toBe("opencode");
  expect(scan("linux", env, ["/opt/OpenCode/resources/opencode-cli"])?.bundled).toBe(true);
});

it.runIf(["win32", "darwin"].includes(process.platform))("keeps native settings, Doctor and workers aligned across refresh and installation changes", async (ctx) => {
  const win = process.platform === "win32";
  const home = await mkdtemp(path.join(os.tmpdir(), "oc desktop "));
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData", "Local"), PATHEXT: ".exe;.cmd", PATH: "" };
  const settings = new HubEngineSettings(home, () => env);
  const row = () => settings.status().engines.find(e => e.id === "opencode")!;
  const refresh = async () => (await settings.statusAsync(undefined, { probeShell: false, probeVersions: false, forceRefresh: true })).engines.find(e => e.id === "opencode")!;
  const make = async (file: string) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture", { mode: 0o700 });
  };
  try {
    if (row().available) return ctx.skip("A machine-wide installation takes precedence over this isolated user profile");
    const file = win ? path.join(env.LOCALAPPDATA, "Programs", "OpenCode", "resources", "opencode-cli.exe")
      : path.join(home, "Applications/OpenCode.app/Contents/Resources/opencode-cli");
    await make(file);
    if (win) {
      const launcher = path.resolve(file, "../../OpenCode.exe");
      await make(launcher);
      await writeEngineDiscoveryCache(home, { paths: { opencode: launcher } });
    }
    expect(resolveOpenCodeExecutable(settings.environment())).toBe(file);
    expect(row()).toMatchObject({ executable: file, rule: "known-directory" });
    expect(await refresh()).toMatchObject({ executable: file, rule: "known-directory" });
    expect(inspectEngines(settings.environment()).find(e => e.engine === "opencode")?.executable).toBe(file);
    expect(resolveEngineLaunchPath("opencode", await settings.catalogEnvironment()).resolvedPath).toBe(file);
    expect(readEngineDiscoveryCache(home).paths.opencode).toBeUndefined();
    expect(settings.environment().PATH).not.toContain(path.dirname(file));
    expect(await cliInstallPlan("opencode", file, "2.6.6", "2.6.7", env)).toBeUndefined();
    const lookup = vi.fn();
    const checker = new CliUpdateChecker({ status: () => ({ ...settings.status(), engines: [row()] }), environment: () => env, refresh: async () => {} }, lookup, lookup);
    try {
      expect(await checker.check()).toMatchObject({ updates: [], unavailable: [] });
      const standalone = path.join(home, ".opencode", "bin", win ? "opencode.exe" : "opencode");
      await make(standalone);
      expect(row().executable).toBe(standalone);
      expect((await refresh()).executable).toBe(standalone);
      await rm(standalone);
      if (!win) {
        await symlink(file, standalone);
        await checker.invalidate();
        expect(await checker.check()).toMatchObject({ updates: [], unavailable: [] });
        await rm(standalone);
      }
      expect(lookup).not.toHaveBeenCalled();
    } finally { await checker.close(); }
    expect((await refresh()).executable).toBe(file);
    const override = path.join(home, "custom", "opencode");
    expect(resolveOpenCodeExecutable({ ...env, OPENCODE_EXECUTABLE: override })).toBe(override);
    await rm(file);
    if (win) {
      // The Electron launcher remains on PATH during a partial install.
      env.PATH = path.resolve(file, "../..");
      expect(row().available).toBe(false);
      expect(inspectEngines(settings.environment()).find(e => e.engine === "opencode")?.installed).toBe(false);
      expect(resolveEngineLaunchPath("opencode", settings.environment()).resolvedPath).toBeUndefined();
    }
    expect((await refresh()).available).toBe(false);
  } finally {
    await settings.close();
    await rm(home, { recursive: true, force: true });
  }
});
