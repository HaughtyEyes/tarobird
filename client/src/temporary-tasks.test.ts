import { describe, expect, it } from "vitest";
import { TEMPORARY_TASKS_CAPABILITY } from "../../src/client-protocol/index.js";
import { matchTemporaryTasks, type TemporaryDirectory } from "../../src/client-protocol/temporary-tasks.js";
import type { HubConnection } from "./connection.js";
import {
  inferTemporaryTaskModel, temporaryMentionQuery, temporaryMentionSelected, temporaryNetworkHosts, temporaryTaskModels, temporaryTaskPrompt,
  verifyTemporaryDestination, temporaryHostLeft, temporaryRecoveryHost, readTemporaryDirectory, type TemporaryHost,
} from "./temporary-tasks.js";

function host(id: string, networkId?: string, role = "owner", supported = true): TemporaryHost {
  return { id, name: id, connection: {
    identity: { hubPublicKey: id }, state: { status: "online", user: { id: "owner", role },
      hostCapabilities: supported ? [TEMPORARY_TASKS_CAPABILITY] : [],
      network: networkId ? { sync: "current", membership: { manifest: { id: networkId } } } : { sync: "standalone" },
    },
  } as unknown as HubConnection };
}
function directory(hostId: string, effort: "low" | "high", activeTurns: number): TemporaryDirectory {
  return {
    hostId, networkId: "same-network", availableSlots: 2, preference: "normal",
    resources: { cpuPercent: 20, cpuCores: 8, loadAvg1m: 0, memoryUsedPercent: 20, memoryFreeBytes: 1024, memoryTotalBytes: 4096, activeTurns, activeTickets: 0, capturedAt: 100 },
    bots: [{ botId: hostId + "-bot", name: "助手", busy: false, enabled: true,
      choices: [{ engine: "codex", provider: "first", model: "fixture-model", effort, isDefault: true, exhausted: false }],
    }],
  };
}

describe("private network temporary task selection", () => {
  it("selects only owner-capable Hosts with the same verified network identity", () => {
    const own = host("a", "same-network"), peer = host("b", "same-network"), outside = host("c", "other-network");
    expect(temporaryNetworkHosts(own, [own, peer, outside, host("d", "same-network", "member"), host("e", "same-network", "owner", false)])).toEqual([own, peer]);
    const standalone = host("solo");
    expect(temporaryNetworkHosts(standalone, [own, peer, host("different-solo")])).toEqual([standalone]);
    expect(() => verifyTemporaryDestination({ host: outside, directory: directory("c", "high", 0), ownerId: "owner" }, own)).toThrow("temporary_task_access_changed");
  });

  it("prioritizes exact effort and switches the next recommendation when load changes", () => {
    const a = directory("a", "high", 2), b = directory("b", "high", 1), c = directory("c", "low", 0);
    const choice = a.bots[0]!.choices[0]!;
    expect(matchTemporaryTasks([a, b, c], choice, 100).map(item => item.hostId)).toEqual(["b", "a"]);
    b.resources.cpuPercent = 100;
    expect(matchTemporaryTasks([b], choice, 100)[0]?.reason).toBe("overloaded");
    b.resources.cpuPercent = 20;
    b.resources.activeTurns = 4;
    expect(matchTemporaryTasks([a, b, c], choice, 100).map(item => item.hostId)).toEqual(["a", "b"]);
    a.bots[0]!.enabled = false;
    expect(matchTemporaryTasks([a, b, c], choice, 100)[0]?.hostId).toBe("b");
  });

  it("keeps same-named providers separate and only recognizes the exact @ selection token", () => {
    const a = directory("a", "high", 0), b = directory("b", "low", 0);
    b.bots[0]!.choices[0]!.provider = "second";
    const entries = [{ host: host("a"), directory: a, ownerId: "owner" }, { host: host("b"), directory: b, ownerId: "owner" }];
    const models = temporaryTaskModels(entries);
    expect(models.size).toBe(2);
    expect(inferTemporaryTaskModel(models, "用 fixture-model 写摘要")).toBe("");
    expect(inferTemporaryTaskModel(temporaryTaskModels(entries.slice(0, 1)), "用 fixture-model 写摘要")).not.toBe("");
    expect(temporaryMentionQuery.test("@")).toBe(true);
    expect(temporaryMentionQuery.test("引用 @自动")).toBe(false);
    expect(temporaryMentionSelected("@自动化讨论")).toBe(false);
    expect(temporaryTaskPrompt("@自动 用 fixture-model effort 选 high，写摘要")).toEqual({ text: "用 fixture-model effort 选 high，写摘要", effort: "high" });
  });
});

describe("temporary task recovery", () => {
  it("accepts a new connection only for the original paired Host, owner and network", () => {
    const origin = host("a", "network"), replacement = host("b", "network");
    const record = { destinationKey: "b", destinationOwner: "owner", networkId: "network" };
    expect(temporaryRecoveryHost(origin, [replacement], record)).toBe(replacement);
    expect(temporaryRecoveryHost(origin, [host("b", "other")], record)).toBeUndefined();
    expect(temporaryRecoveryHost(origin, [replacement], { ...record, destinationOwner: "other" })).toBeUndefined();
    expect(temporaryRecoveryHost(origin, [host("c", "network")], record)).toBeUndefined();
  });

  it("still finds this Host after it joins or leaves a network", () => {
    const record = { destinationKey: "a", destinationOwner: "owner", networkId: "a" };
    for (const origin of [host("a"), host("a", "network")]) expect(temporaryRecoveryHost(origin, [], record)).toBe(origin);
  });

  it("tells a Host that has left the network from one that is offline", () => {
    const origin = (hosts: object[], sync = "current") => ({ identity: { hubPublicKey: "a" },
      state: { network: { sync, membership: { manifest: { id: "network", hosts } } } } }) as unknown as HubConnection;
    const record = { destinationKey: "b", networkId: "network" };
    const member = { publicKey: "b", state: "active" };
    expect(temporaryHostLeft(origin([member]), record)).toBe(false);
    expect(temporaryHostLeft(origin([]), record)).toBe(true);
    expect(temporaryHostLeft(origin([{ ...member, revoked: true }]), record)).toBe(true);
    expect(temporaryHostLeft(origin([member]), { ...record, networkId: "previous" })).toBe(true);
    expect(temporaryHostLeft(origin([], "waiting"), record)).toBe(false);
    expect(temporaryHostLeft(host("a").connection, record)).toBe(true);
    expect(temporaryHostLeft(host("a", "network").connection, { ...record, destinationKey: "a" })).toBe(false);
  });

  it("normalizes clock skew without reviving stale samples or counting two efforts twice", async () => {
    for (const skew of [-45000, 45000]) for (const age of [500, 45000]) {
      const peer = host("a", "same-network");
      const raw = directory("a", "high", 0);
      raw.serverTime = Date.now() + skew;
      raw.resources.capturedAt = raw.serverTime - age;
      const choice = raw.bots[0]!.choices[0]!;
      raw.bots[0]!.choices.push({ ...choice, effort: "low" });
      Object.assign(peer.connection, { http: async () => raw });
      const result = await readTemporaryDirectory(peer);
      expect(matchTemporaryTasks([result.directory], choice)[0]?.reason).toBe(age > 30000 ? "offline" : undefined);
      const entry = [...temporaryTaskModels([result]).values()][0]!;
      expect(entry.eligible.size).toBe(1);
      expect(entry.idle.size).toBe(age > 30000 ? 0 : 1);
    }
  });
});
