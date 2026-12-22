import os from "node:os";
import path from "node:path";
import { expandPiPath } from "../codex/pi-session-store.js";
import { executableCandidates, resolveEngineExecutable, scanEngineExecutable } from "./engine-process.js";
import { finishScan, type ExecutableScan } from "./executable-scan.js";
import type { EngineDiscoveryRule } from "../client-protocol/engine-settings.js";

/**
 * Resolve OpenCode's configuration directory, matching OpenCode v2 XDG paths:
 * - `OPENCODE_CONFIG_DIR` if explicitly set
 * - `$XDG_CONFIG_HOME/opencode` if `XDG_CONFIG_HOME` is set
 * - `~/.config/opencode` otherwise
 */
export function opencodeConfigDir(env: NodeJS.ProcessEnv, homeDir = os.homedir(), cwd?: string): string {
  const resolveDir = (raw: string) => {
    const expanded = expandPiPath(raw, homeDir);
    return cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);
  };
  const explicit = env.OPENCODE_CONFIG_DIR?.trim();
  if (explicit) return resolveDir(explicit);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(resolveDir(xdg), "opencode");
  return path.join(homeDir, ".config", "opencode");
}

/**
 * Resolve the file an `opencode` launch executes. A bare command name is resolved
 * strictly through absolute PATH directories (never relative to the workspace).
 * An explicit absolute path is returned unchanged.
 */
export function resolveOpenCodeLaunchCommand(command: string, env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  const windows = platform === "win32";
  const name = command.trim().replace(/^"(.*)"$/, "$1");
  if (!name) return undefined;
  if (windows ? /[\\/]/.test(name) : name.includes("/")) return command;
  const absolute = (file: string) => windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(file) : path.posix.isAbsolute(file);
  for (const file of executableCandidates(name, env, platform)) {
    const found = absolute(file) ? resolveEngineExecutable(file, env, platform) : undefined;
    if (found) return found;
  }
  return undefined;
}

type OpenCodeMatch =
  | { command: string; executable: string; rule: EngineDiscoveryRule; bundled?: true }
  | { command: string; executable?: undefined; rule?: undefined; bundled?: undefined };
type AutoOptions = {
  // Settings already walked PATH for diagnostics. A null hit is a completed miss.
  pathHit?: { executable: string | null; rule: EngineDiscoveryRule | null };
  terminal?: string | null;
  remembered?: string;
  standaloneOnly?: boolean;
};

function lookup(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform) {
  return env[key] ?? (platform === "win32" ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : undefined);
}

/** The Electron GUI on Windows and the packaged Linux GUI share the CLI's
 * name. A known Electron install root is still a GUI location when its
 * resources folder is temporarily absent during a Desktop update. */
export function* openCodeDesktopCompanion(file: string, platform: NodeJS.Platform): ExecutableScan<string | undefined> {
  if (platform === "win32" && /^[A-Za-z]:[\\/].*[\\/]opencode\.exe$/i.test(file)) {
    const dir = path.win32.dirname(file);
    const cli = path.win32.join(dir, "resources", "opencode-cli.exe");
    if (/[\\/]Programs[\\/](?:OpenCode|ai\.opencode\.desktop|@opencodedesktop)$/i.test(dir)
      || (yield { file: cli, platform }) === "ok") return cli;
  }
  if (platform === "linux" && (file === "/usr/bin/opencode" || file === "/bin/opencode")) {
    const cli = "/usr/share/opencode/opencode-cli";
    if ((yield { file: cli, platform }) === "ok") return cli;
  }
}

/** One search order for launch, catalog, Doctor and settings. Never add an
 * app's resources folder to PATH or look through versioned staging caches. */
export function* scanOpenCodeAuto(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, options: AutoOptions = {}): ExecutableScan<OpenCodeMatch | undefined> {
  const windows = platform === "win32", p = windows ? path.win32 : path.posix;
  const value = (key: string) => lookup(env, key, platform);
  const first = options.pathHit ? options.pathHit.executable : (yield* scanEngineExecutable("opencode", env, platform));
  let companion: string | undefined;
  if (first) {
    companion = yield* openCodeDesktopCompanion(first, platform);
    if (!companion) return { command: "opencode", executable: first, rule: options.pathHit?.rule ?? "path" };
    // A bare launch would reopen the GUI. Use the absolute path of a later CLI.
    for (const file of executableCandidates("opencode", env, platform)) {
      if (file === first || !p.isAbsolute(file) || (yield { file, platform }) !== "ok") continue;
      if (!(yield* openCodeDesktopCompanion(file, platform))) return { command: file, executable: file, rule: "path" };
    }
  }
  const absolute = (candidate: string | undefined) => candidate && !/[\x00-\x1f\x7f]/.test(candidate)
    && (windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(candidate) : p.isAbsolute(candidate)) ? candidate : undefined;
  const home = absolute(value(windows ? "USERPROFILE" : "HOME"));
  const bunInstall = absolute(value("BUN_INSTALL"));
  const localAppData = absolute(value("LOCALAPPDATA")) ?? (home && p.join(home, "AppData", "Local"));
  const roaming = absolute(value("APPDATA")) ?? (home && p.join(home, "AppData", "Roaming"));
  const binNames = windows ? ["opencode.exe", "opencode.cmd", "opencode.ps1"] : ["opencode"];
  const dirs = [
    ...(home ? [p.join(home, ".opencode", "bin")] : []),
    ...(bunInstall ? [p.join(bunInstall, "bin")] : []),
    ...(home ? [p.join(home, ".bun", "bin"), p.join(home, ".local", "bin")] : []),
    ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : platform === "linux" ? [path.posix.join("/", "home", "linuxbrew", ".linuxbrew", "bin"), "/usr/local/bin", "/snap/bin", "/var/lib/snapd/snap/bin"] : !windows ? ["/usr/local/bin"] : []),
    ...(windows && localAppData ? [p.join(localAppData, "opencode", "bin"), p.join(localAppData, "Programs", "OpenCode")] : []),
    ...(windows && roaming ? [p.join(roaming, "npm")] : []),
    ...(windows && home ? [p.join(home, "scoop", "shims")] : []),
  ];
  for (const dir of dirs) {
    for (const bin of binNames) {
      const candidate = p.join(dir, bin);
      if ((yield { file: candidate, platform }) !== "ok") continue;
      const cli = yield* openCodeDesktopCompanion(candidate, platform);
      if (cli) { companion ??= cli; continue; }
      return { command: candidate, executable: candidate, rule: "known-directory" };
    }
  }
  if (options.standaloneOnly) return;
  for (const [file, rule] of [[options.terminal, "login-shell"], [options.remembered, "auto-discovered"]] as const) {
    if (!file || (yield { file, platform }) !== "ok" || (yield* openCodeDesktopCompanion(file, platform))) continue;
    return { command: file, executable: file, rule };
  }

  const bundles: string[] = companion ? [companion] : [];
  if (platform === "darwin") {
    for (const root of ["/Applications", ...(home ? [p.join(home, "Applications")] : [])]) {
      bundles.push(p.join(root, "OpenCode.app", "Contents", "Resources", "opencode-cli"));
    }
  } else if (windows && localAppData) {
    // Current installer and earlier Electron installations, including in-place migrations.
    for (const folder of ["ai.opencode.desktop", "OpenCode", "@opencodedesktop"]) {
      const root = p.join(localAppData, "Programs", folder);
      bundles.push(p.join(root, "opencode-cli.exe"), p.join(root, "resources", "opencode-cli.exe"));
    }
  } else if (platform === "linux") {
    bundles.push("/usr/share/opencode/opencode-cli", "/opt/OpenCode/resources/opencode-cli");
  }
  for (const file of new Set(bundles)) {
    if ((yield { file, platform }) === "ok") return { command: file, executable: file, rule: "known-directory", bundled: true };
  }
  // Do not fall back to bare "opencode" when that would run the GUI. Report
  // the missing companion to launchers without marking it installed.
  if (companion) return { command: companion };
}

export function openCodeExecutableOverride(env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  const explicit = lookup(env, "OPENCODE_EXECUTABLE", platform);
  return explicit ? explicit.trim().replace(/^"(.*)"$/, "$1") : undefined;
}

export function resolveOpenCodeExecutable(env: NodeJS.ProcessEnv, platform = process.platform): string {
  return openCodeExecutableOverride(env, platform) ?? finishScan(scanOpenCodeAuto(env, platform))?.command ?? "opencode";
}
