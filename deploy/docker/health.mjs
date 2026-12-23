import { readFile } from "node:fs/promises";
import { resolveHostDirectory } from "../../dist/src/host-cli/paths.js";
import { inspectHubService } from "../../dist/src/hub/service.js";

async function healthy() {
  const directory = await resolveHostDirectory();
  const status = await inspectHubService(directory);
  if (!status.running || !status.instanceUrl) return false;
  // Even a TLS Host has a local instance listener. Never follow redirects
  // or count a different process that happened to take the same port.
  const url = new URL(status.instanceUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) return false;
  const { publicKey } = JSON.parse(await readFile(directory + "/identity.json", "utf8"));
  if (!publicKey || status.publicKey !== publicKey) return false;
  const response = await fetch(new URL("/health", url.origin), {
    signal: AbortSignal.timeout(3000), redirect: "error",
  });
  const health = await response.json();
  return response.ok && health.ok && health.publicKey === publicKey;
}

if (!await healthy().catch(() => false)) process.exitCode = 1;
