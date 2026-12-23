// A first LAN pairing can restart the Hub. Use the same managed lifecycle
// as the CLI, keeping the container alive across that controlled restart.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { resolveHostDirectory } from "../../dist/src/host-cli/paths.js";
import { inspectHubService } from "../../dist/src/hub/service.js";

const directory = await resolveHostDirectory();
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown.abort());

async function cli(...args) {
  const { stdout } = await promisify(execFile)(process.execPath,
    ["/app/bin/tarobot.mjs", ...args, "--json"]);
  return JSON.parse(stdout);
}

async function initialize() {
  const entries = await readdir(directory).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length) {
    if (!["config.json", "identity.json", "hub.sqlite"].every(file => entries.includes(file))) {
      throw new Error("Incomplete Host data. Restore the original volume before starting.");
    }
    return;
  }
  // Only publish a fully initialized directory. A power loss while creating
  // keys must never look like a damaged, previously paired Host.
  const parent = path.dirname(directory);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(parent, ".initializing-"));
  try {
    await cli("init", "--state-dir", staging, "--name", process.env.TAROBIRD_HOST_NAME || "TaroBird");
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function run() {
  await initialize();
  if (shutdown.signal.aborted) return;
  const started = await cli("start");
  if (!started.running) throw new Error("Host did not start. Check the Host log in the volume.");
  console.log("TaroBird ready. Run inside this container: tarobird pair --lan --address <NAS-LAN-IP> (phone) or tarobird pair --browser (local browser or SSH tunnel).");
  if (!started.cliController?.ready) console.warn("CLI controller unavailable. Run tarobird enroll inside the container.");
  let absentSince;
  while (!shutdown.signal.aborted) {
    await sleep(3000, undefined, { signal: shutdown.signal }).catch(error => {
      if (error.name !== "AbortError") throw error;
    });
    if (shutdown.signal.aborted) break;
    // Do not tear down a busy Hub merely because a status check timed out.
    const status = await inspectHubService(directory).catch(() => undefined);
    if (status?.running === false) {
      absentSince ??= performance.now();
      if (performance.now() - absentSince >= 30000) throw new Error("Host stopped.");
    } else absentSince = undefined;
  }
  // Use the CLI's normal drain and guarded stop. Docker owns the final deadline.
  while (true) {
    try {
      await cli("stop");
      return;
    } catch {
      if ((await inspectHubService(directory).catch(() => undefined))?.running === false) return;
      console.warn("Still waiting for the Host to stop. Check active tasks before the container grace period ends.");
      await sleep(3000);
    }
  }
}

run().catch(error => {
  // Never echo CLI arguments, enrollment results or captured output.
  console.error(error.cmd ? "TaroBird startup failed. Check the Host name, volume permissions and Host log." : error.message);
  process.exitCode = 1;
});
