import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchTemporaryTasks, type TemporaryDirectory } from "../src/client-protocol/temporary-tasks.js";
import { HostCliError } from "../src/host-cli/client.js";
import { runTemporaryCommand } from "../src/host-cli/temporary-tasks.js";

const target = { engine: "codex", provider: "provider", model: "fixture-model", effort: "high" } as const;
function fixture(): TemporaryDirectory {
  return {
    hostId: "local", networkId: "sample", preference: "normal", availableSlots: 1,
    resources: { cpuPercent: 5, cpuCores: 4, loadAvg1m: 0, memoryUsedPercent: 25,
      memoryFreeBytes: 750, memoryTotalBytes: 1000, activeTurns: 0, activeTickets: 0, capturedAt: Date.now() },
    bots: ["first", "second"].map(botId => ({
      botId, name: botId, enabled: true, busy: false,
      choices: [{ ...target, isDefault: botId === "second", exhausted: false }],
    })),
  };
}

it("keeps exact provider, preference, freshness and shared capacity checks ahead of defaults", () => {
  const a = fixture(), b = fixture();
  b.hostId = "remote";
  a.preference = "prefer";
  a.bots[1]!.choices[0]!.provider = "other";
  b.bots[0]!.choices[0]!.effort = "low";
  expect(matchTemporaryTasks([a, b], target).map(x => x.botId)).toEqual(["second", "first"]);
  b.availableSlots = 0;
  expect(matchTemporaryTasks([a, b], target).map(x => x.reason)).toEqual([undefined, "busy"]);
  a.resources.capturedAt -= 60000;
  b.preference = "manual_only";
  expect(matchTemporaryTasks([a, b], target).map(x => x.reason).sort()).toEqual(["manual_only", "offline"]);
});

it("submits from the enrolled CLI and checks a retry on the original Bot even if another one is idle", async () => {
  const directory = fixture(), root = await mkdtemp(join(tmpdir(), "cli-"));
  const path = join(root, "task.json");
  const task = { ...target, requestId: "sample_task_001", text: "inspect fixture", title: "Inspection" };
  const receipt = { ...target, requestId: task.requestId, hostId: directory.hostId, botId: "second",
    title: task.title, conversationId: "standalone", messageId: "message", createdAt: Date.now() };
  let sends = 0, lost = false;
  const client = {
    async request<T>(route: string, method?: string, body?: unknown): Promise<T> {
      if (route.endsWith("/" + task.requestId)) {
        if (lost) throw new HostCliError("connection_lost");
        if (!sends) throw new HostCliError("temporary_task_not_found", 404);
        return receipt as T;
      }
      if (method !== "POST") return directory as T;
      expect(body).toEqual({ ...task, hostId: "local", networkId: "sample", botId: "second" });
      sends++;
      return receipt as T;
    },
  };
  try {
    await writeFile(path, JSON.stringify(task));
    expect(await runTemporaryCommand(client, "list")).toEqual(directory);
    const submit = () => runTemporaryCommand(client, "submit", undefined, path);
    expect(await submit()).toEqual(receipt);
    directory.bots[1]!.busy = true;
    expect(await submit()).toEqual(receipt);
    expect(await runTemporaryCommand(client, "show", task.requestId)).toEqual(receipt);
    lost = true;
    await expect(submit()).rejects.toThrow("connection_lost");
    expect(sends).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});
