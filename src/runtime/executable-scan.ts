import { accessSync, constants, readlinkSync, statSync } from "node:fs";
import { access, readlink, stat } from "node:fs/promises";
import path from "node:path";

export class DiscoveryAbortedError extends Error {
  constructor() { super("engine_discovery_aborted"); this.name = "DiscoveryAbortedError"; }
}

type Check = { file: string; platform: NodeJS.Platform; diagnose?: boolean };
type Result = "ok" | "missing" | { dangling: string };

/** The generator owns search order. A synchronous launcher and a live Hub can
 * walk exactly the same candidates without making the Hub wait on a mount. */
export type ExecutableScan<T> = Generator<Check, T, Result>;

function mode(platform: NodeJS.Platform) {
  return platform === "win32" ? constants.F_OK : constants.X_OK;
}

function brokenTarget(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function dangling({ file, platform }: Check, target: string): Result {
  const p = platform === "win32" ? path.win32 : path.posix;
  return { dangling: p.isAbsolute(target) ? target : p.resolve(p.dirname(file), target) };
}

function inspectSync(check: Check): Result {
  const { file, platform } = check;
  try {
    accessSync(file, mode(platform));
    return statSync(file).isFile() ? "ok" : "missing";
  } catch (error) {
    // readlink itself distinguishes a broken symlink from a missing path.
    // Access denied on an existing target is not a broken link.
    if (check.diagnose && brokenTarget(error)) {
      try { return dangling(check, readlinkSync(file)); } catch { /* no link */ }
    }
    return "missing";
  }
}

export async function inspectExecutable(check: Check): Promise<Result> {
  const { file, platform } = check;
  try {
    await access(file, mode(platform));
    return (await stat(file)).isFile() ? "ok" : "missing";
  } catch (error) {
    if (check.diagnose && brokenTarget(error)) {
      try { return dangling(check, await readlink(file)); } catch { /* no link */ }
    }
    return "missing";
  }
}

export function finishScan<T>(scan: ExecutableScan<T>): T {
  let step = scan.next();
  while (!step.done) step = scan.next(inspectSync(step.value));
  return step.value;
}

export async function finishScanAsync<T>(scan: ExecutableScan<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new DiscoveryAbortedError();
  let step = scan.next();
  while (!step.done) {
    const result = await inspectExecutable(step.value);
    if (signal?.aborted) throw new DiscoveryAbortedError();
    step = scan.next(result);
  }
  return step.value;
}
