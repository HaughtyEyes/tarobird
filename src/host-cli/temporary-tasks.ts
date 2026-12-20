import {
  matchTemporaryTasks, TEMPORARY_TASKS_PATH, temporaryDirectorySchema, temporaryReceiptSchema, temporaryRequestSchema,
} from "../client-protocol/temporary-tasks.js";
import { readInput } from "./bounded-input.js";
import { HostCliError, type LocalHostClient } from "./client.js";

const job = temporaryRequestSchema.omit({ botId: true, hostId: true, networkId: true, prepare: true, attachments: true });
const base = TEMPORARY_TASKS_PATH;

/** Use the enrolled controller only. Never discover credentials on other Hosts. */
export async function runTemporaryCommand(client: Pick<LocalHostClient, "request">, sub?: string, id?: string, from?: string) {
  const directory = async () => temporaryDirectorySchema.parse(await client.request(base));
  const find = async (requestId: string) => temporaryReceiptSchema.parse(await client.request(base + "/" + requestId));
  if (sub === "list" && !id && !from) return directory();
  if (sub === "show" && id && !from) return find(job.shape.requestId.parse(id));
  if (sub !== "submit" || id || !from) throw new Error("用法：tarobot temporary list | show REQUEST_ID | submit --from FILE");
  const input = job.parse(JSON.parse(await readInput(from, 256 * 1024)));
  // Reuse the original destination even if a different Bot is idle now. The
  // server still checks the input fingerprint before acknowledging a replay.
  const prior = await find(input.requestId).catch((error: unknown) => {
    if (error instanceof HostCliError && error.status === 404 && error.code === "temporary_task_not_found") return;
    throw error;
  });
  const current = await directory();
  const best = matchTemporaryTasks([current], input)[0];
  if (!prior && (!best || best.reason)) throw new Error("temporary_task_" + (best?.reason ?? "unavailable"));
  const body = temporaryRequestSchema.parse({ ...input, hostId: current.hostId, networkId: current.networkId, botId: prior?.botId ?? best?.botId });
  return temporaryReceiptSchema.parse(await client.request(base, "POST", body));
}
