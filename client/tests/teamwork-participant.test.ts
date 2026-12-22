import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TEAMWORK_PARTICIPANT_CAPABILITY } from "../../src/client-protocol/teamwork-participant.js";
import { TEAMWORK_STOP_CAPABILITY } from "../../src/client-protocol/teamwork-stop.js";
import { teamworkEdgeSchema, type TeamworkRun, type TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import { deferred } from "../../tests/helpers/deferred.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import type { HubConnection } from "../src/connection.js";
import { HubHttpError } from "../src/http-error.js";
import { TeamworkParticipants } from "../src/teamwork/participant-runtime.js";
import { listTeamworkWorkflows, teamworkStorageTarget, workflowConfig } from "../src/teamwork/storage.js";

const route = "/api/teamworks/participant";
const originApi = "/api/teamworks/tw_saved";

function owner(hostKey: string, status = "online", supports = true) {
  const state = { status, user: { id: `owner_${hostKey}`, role: "owner" },
    hostCapabilities: supports ? [TEAMWORK_PARTICIPANT_CAPABILITY, TEAMWORK_STOP_CAPABILITY] : [] };
  const http = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
  const connection = { identity: { hubPublicKey: hostKey }, state, isReadOnly: false, teamworkAvailable: true, http } as unknown as HubConnection;
  const entry: AdhdHost = {
    connection,
    host: { id: hostKey, name: hostKey, publicKey: hostKey, deviceId: hostKey, databaseName: hostKey, registrationId: hostKey, createdAt: 0, state: "ready" },
  };
  return { state, http, connection, entry };
}

function node(id: string, host: string) {
  return { id, kind: "bot" as const, hostId: host, hostPublicKey: host, hostName: host, botId: `bot_${host}`, botName: host, conversationTitle: "", role: "", x: 0, y: 0 };
}

const workflow: TeamworkWorkflow = {
  id: "tw_saved", revision: "rev_saved", createdAt: 1, updatedAt: 1, name: "Saved workflow", description: "",
  draftGoal: "Preserve the saved draft", triggerMode: "manual", questionPolicy: "pause_branch", layoutPreset: "free",
  nodes: [node("review", "peer"), node("draft", "coordinator")],
  edges: [teamworkEdgeSchema.parse({ id: "edge", fromNodeId: "draft", toNodeId: "review" })],
};

function snapshot(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: `twp_${"2".repeat(32)}`, workflowId: workflow.id, goal: "Fixture goal", triggerMode: "manual", questionPolicy: "pause_branch",
    status: "running", snapshotSequence: 2, startedAt: 10, nodeStates: {}, edgeStates: {}, resolvedQuestions: [], ...overrides,
  };
}

function rig(originOnline = false, peerSupports = true) {
  const source = owner("origin", originOnline ? "online" : "offline");
  const coordinator = owner("coordinator");
  const peer = owner("peer", "online", peerSupports);
  const hosts = [source.entry, coordinator.entry, peer.entry];
  const publish = vi.fn();
  return { source, coordinator, peer, hosts, publish, target: teamworkStorageTarget(source.connection), runtime: new TeamworkParticipants(() => hosts, publish) };
}

function body(init?: RequestInit) {
  return JSON.parse(String(init?.body));
}

async function previouslySaved(source: ReturnType<typeof owner>, saved = workflow) {
  const status = source.state.status;
  source.state.status = "online";
  source.http.mockResolvedValueOnce({ items: [saved] });
  await listTeamworkWorkflows(teamworkStorageTarget(source.connection));
  source.http.mockClear();
  source.state.status = status;
}

beforeEach(() => {
  const cache = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => cache.get(key) ?? null, setItem: (key: string, value: string) => cache.set(key, value) });
  vi.stubGlobal("window", new EventTarget());
});

afterEach(() => vi.unstubAllGlobals());

it("prepares the peer before coordinating a saved workflow whose storage host is offline", async () => {
  const { source, coordinator, peer, runtime, target } = rig();
  await previouslySaved(source);
  const ready = deferred<void>();
  peer.http.mockImplementation(async (path) => {
    if (path === `${route}/prepare`) await ready.promise;
    return { ok: true };
  });
  let run: TeamworkRun | undefined;
  coordinator.http.mockImplementation(async (path, init) => {
    if (path === `${route}/start`) return run = snapshot({ id: body(init).runId });
    if (path === `${route}/stop`) return run = { ...run!, status: "stopped", snapshotSequence: 3 };
    return run ? { detail: { workflow, runs: [run] } } : {};
  });
  const admission = runtime.start(target, workflow, "Fixture goal");
  await vi.waitFor(() => expect(peer.http).toHaveBeenCalledWith(`${route}/prepare`, expect.anything()));
  expect(coordinator.http.mock.calls.some(([path]) => path === `${route}/start`)).toBe(false);
  ready.resolve();
  const accepted = await admission;
  expect(accepted?.id).toMatch(/^twp_[a-f0-9]{32}$/);
  const request = { originKey: "origin", workflowId: workflow.id, revision: workflow.revision,
    config: workflowConfig(workflow), goal: "Fixture goal", runId: accepted?.id };
  expect(body(peer.http.mock.calls[0]?.[1])).toEqual(request);
  expect(body(coordinator.http.mock.calls.find(([path]) => path === `${route}/start`)?.[1])).toEqual(request);
  expect(accepted?.status).toBe("running");
  await runtime.reply(target, workflow, accepted!, "peer", { nodeId: "review", messageId: "msg_question", text: "Continue" });
  expect(body(peer.http.mock.calls.find(([path]) => path === `${route}/reply`)?.[1])).toEqual({
    originKey: "origin", workflowId: workflow.id, runId: accepted?.id,
    input: { nodeId: "review", messageId: "msg_question", text: "Continue" },
  });
  await expect(runtime.stop(target, workflow, accepted!)).resolves.toMatchObject({ status: "stopped" });
  expect(source.http).not.toHaveBeenCalled();
});

it("keeps watch, upstream-resolve and older participant owners on the existing execution path", async () => {
  const { coordinator, peer, runtime, target } = rig();
  await expect(runtime.start(target, { ...workflow, triggerMode: "watch" }, "Fixture goal")).resolves.toBeUndefined();
  await expect(runtime.start(target, { ...workflow, questionPolicy: "upstream_resolve" }, "Fixture goal")).resolves.toBeUndefined();
  peer.state.hostCapabilities = [];
  await expect(runtime.start(target, workflow, "Fixture goal")).resolves.toBeUndefined();
  peer.state.hostCapabilities = [TEAMWORK_PARTICIPANT_CAPABILITY];
  peer.state.user.role = "member";
  await expect(runtime.start(target, workflow, "Fixture goal")).resolves.toBeUndefined();
  expect(coordinator.http).not.toHaveBeenCalled();
  expect(peer.http).not.toHaveBeenCalled();
});

it("halts after a failed prepare and reuses the same run ID after an unconfirmed start", async () => {
  const { source, coordinator, peer, runtime, target } = rig();
  await previouslySaved(source);
  coordinator.http.mockResolvedValue({});
  peer.http.mockRejectedValueOnce(new HubHttpError(409, "fixture_prepare_rejected"));
  await expect(runtime.start(target, workflow, "Fixture goal")).rejects.toThrow("fixture_prepare_rejected");
  expect(coordinator.http.mock.calls.some(([path]) => path === `${route}/start`)).toBe(false);
  peer.http.mockResolvedValue({ ok: true });
  const requests: string[] = [];
  coordinator.http.mockImplementation(async (path, init) => {
    if (path !== `${route}/start`) return {};
    requests.push(body(init).runId);
    if (requests.length === 1) throw new TypeError("Connection lost");
    return snapshot({ id: requests[0] });
  });
  await expect(runtime.start(target, workflow, "Fixture goal")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "Another goal")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "Fixture goal")).resolves.toMatchObject({ id: requests[0] });
  expect(requests).toEqual([requests[0], requests[0]]);
});

it("retains progress from the coordinator and mirrors only the compatible binding on origin reconnect", async () => {
  const { source, coordinator, runtime, target, publish } = rig();
  const run = snapshot({ status: "completed", finishedAt: 20 });
  const copy = { ...workflow, revision: "rev_hidden", nodes: [
    { ...workflow.nodes[0]!, conversationId: "review_chat" },
    { ...workflow.nodes[1]!, conversationId: "copy_draft_chat" },
  ] };
  const origin = { ...workflow, revision: "rev_new", nodes: [workflow.nodes[0]!, { ...workflow.nodes[1]!, conversationId: "owner_draft_chat" }] };
  await previouslySaved(source, origin);
  coordinator.http.mockResolvedValue({ detail: { workflow: copy, runs: [run] } });
  await expect(runtime.read(target, origin)).resolves.toMatchObject({ workflow: { revision: "rev_new" }, runs: [run] });
  expect(source.http).not.toHaveBeenCalled();
  source.state.status = "online";
  source.http.mockImplementation(async (path, init) => {
    if (path === `${originApi}/runs`) return body(init).run;
    if (init?.method === "PUT") return { ...origin, ...body(init).config, revision: "rev_bound" };
    return { workflow: origin, runs: [] };
  });
  await expect(runtime.read(target, origin)).resolves.toMatchObject({
    workflow: { revision: "rev_bound", draftGoal: workflow.draftGoal,
      nodes: [{ conversationId: "review_chat" }, { conversationId: "owner_draft_chat" }] },
    runs: [run],
  });
  expect(body(source.http.mock.calls.find(([path]) => path === `${originApi}/runs`)?.[1])).toEqual({ run });
  expect(body(source.http.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]).revision).toBe("rev_new");
  expect(publish).toHaveBeenCalledTimes(1);
});

it("syncs matching origin stops and leaves a newer App retry attempt in control", async () => {
  const { source, coordinator, runtime, target } = rig(true);
  const run = snapshot();
  const stopped = { ...run, status: "stopped", snapshotSequence: 3, finishedAt: 20 } satisfies TeamworkRun;
  let originRun: TeamworkRun = stopped;
  source.http.mockImplementation(async () => ({ workflow, runs: [originRun] }));
  coordinator.http.mockImplementation(async (path) => path === `${route}/stop` ? stopped : { detail: { workflow, runs: [run] } });
  await expect(runtime.read(target, workflow)).resolves.toMatchObject({ runs: [stopped] });
  expect(coordinator.http.mock.calls.filter(([path]) => path === `${route}/stop`)).toHaveLength(1);
  originRun = { ...run, cancellationAttempt: "twretry_fixture", snapshotSequence: 5 };
  await expect(runtime.read(target, workflow)).resolves.toMatchObject({ runs: [originRun] });
  expect(coordinator.http.mock.calls.filter(([path]) => path === `${route}/stop`)).toHaveLength(1);
  expect(source.http.mock.calls.every(([path]) => path === originApi)).toBe(true);
});

it("uses the ordinary workflow history and stop APIs when the origin is the coordinator", async () => {
  const { coordinator, peer, runtime } = rig();
  const target = teamworkStorageTarget(coordinator.connection);
  let current: TeamworkRun | undefined;
  peer.http.mockResolvedValue({ ok: true });
  coordinator.http.mockImplementation(async (path, init) => {
    if (path === `${route}/start`) return current = snapshot({ id: body(init).runId });
    if (path.endsWith("/stop")) return current = { ...current!, status: "stopped", snapshotSequence: 3 };
    return { workflow, runs: current ? [current] : [] };
  });
  const run = (await runtime.start(target, workflow, "Fixture goal"))!;
  await expect(runtime.read(target, workflow)).resolves.toMatchObject({ runs: [run] });
  await expect(runtime.stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
  expect(coordinator.http.mock.calls.map(([path]) => path)).toEqual([
    originApi, `${route}/start`, originApi, `${originApi}/runs/${run.id}/stop`,
  ]);
});

it("requires the original owner cache and rejects a peer owner change during preparation", async () => {
  const { source, coordinator, peer, runtime, target } = rig();
  await expect(runtime.start(target, workflow, "Fixture goal")).rejects.toThrow("teamwork_host_offline");
  expect(peer.http).not.toHaveBeenCalled();
  await previouslySaved(source);
  const preparing = deferred<void>();
  peer.http.mockImplementation(async () => { await preparing.promise; return { ok: true }; });
  const launch = runtime.start(target, workflow, "Fixture goal");
  await vi.waitFor(() => expect(peer.http).toHaveBeenCalledTimes(1));
  peer.state.user.id = "different_owner";
  preparing.resolve();
  await expect(launch).rejects.toThrow("teamwork_owner_required");
  expect(coordinator.http).not.toHaveBeenCalled();
});

it("mirrors a terminal snapshot after reconnect while the canvas is closed", async () => {
  vi.useFakeTimers();
  try {
    const { source, coordinator, runtime, target } = rig();
    await previouslySaved(source);
    const run = snapshot({ status: "completed", finishedAt: 20 });
    coordinator.http.mockResolvedValue({ detail: { workflow, runs: [run] } });
    await runtime.read(target, workflow);
    const stopWatching = runtime.watch();
    try {
      source.state.status = "online";
      source.http.mockImplementation(async (path, init) => path.endsWith("/runs") ? body(init).run : { workflow, runs: [] });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(body(source.http.mock.calls.find(([path]) => path === `${originApi}/runs`)?.[1])).toEqual({ run });
    } finally {
      stopWatching();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("observes a coordinator on a phone without mirroring its bindings, snapshots or stop signals", async () => {
  const { source, coordinator, runtime, target, publish } = rig(true);
  const run = snapshot();
  const copy = { ...workflow, revision: "rev_hidden", nodes: [
    { ...workflow.nodes[0]!, conversationId: "new_binding" }, workflow.nodes[1]!,
  ] };
  source.http.mockResolvedValue({ workflow, runs: [] });
  coordinator.http.mockResolvedValue({ detail: { workflow: copy, runs: [run] } });
  const observed = await runtime.observe(target, workflow);
  expect(observed?.runs).toEqual([run]);
  expect(observed?.workflow.nodes[0]?.conversationId).toBeUndefined();
  const stopped = snapshot({ status: "stopped", finishedAt: 20 });
  source.http.mockResolvedValue({ workflow, runs: [stopped] });
  expect((await runtime.observe(target, workflow))?.runs).toEqual([stopped]);
  expect(source.http).toHaveBeenCalledTimes(2);
  expect(coordinator.http).toHaveBeenCalledTimes(2);
  for (const [, init] of [...source.http.mock.calls, ...coordinator.http.mock.calls]) {
    expect(init?.method ?? "GET").toBe("GET");
  }
  expect(publish).not.toHaveBeenCalled();
});

it("uses the exact coordinator completion before starting again from stale saved history", async () => {
  const { source, coordinator, peer, runtime, target } = rig(true);
  const old = snapshot();
  source.http.mockImplementation(async (path, init) => path === originApi + "/runs" ? body(init).run :
    { workflow: { ...workflow, latestRun: old }, runs: [old] });
  let live = snapshot({ status: "completed", finishedAt: 30, snapshotSequence: 1 });
  coordinator.http.mockImplementation(async (path, init) => path.endsWith("/start") ? snapshot({ id: body(init).runId, startedAt: 40 }) :
    { detail: { workflow: { ...workflow, latestRun: live }, runs: [live] } });
  peer.http.mockResolvedValue({ ok: true });
  await expect(runtime.start(target, workflow, "again")).rejects.toThrow("teamwork_active_run");
  live = { ...live, snapshotSequence: 3, cancellationAttempt: "twretry_new" };
  await expect(runtime.start(target, workflow, "again")).rejects.toThrow("teamwork_active_run");
  expect(peer.http).not.toHaveBeenCalled();
  live = { ...live, cancellationAttempt: undefined };
  const run = await runtime.start(target, workflow, "again");
  expect(run?.id).not.toBe(old.id);
  expect(run?.status).toBe("running");
  expect(body(source.http.mock.calls.find(([p]) => p.endsWith("/runs"))![1]).run.status).toBe("completed");
});

/** The entry step moved to the peer after the run had started on the coordinator. */
const movedEntry: TeamworkWorkflow = { ...workflow, edges: [teamworkEdgeSchema.parse({ id: "edge", fromNodeId: "review", toNodeId: "draft" })] };

function movedRig(live: () => TeamworkRun, saved = movedEntry) {
  const parts = rig(true);
  let mirrored = snapshot();
  parts.source.http.mockImplementation(async (path, init) => path === `${originApi}/runs` ? mirrored = body(init).run
    : { workflow: { ...saved, latestRun: mirrored }, runs: [mirrored] });
  parts.coordinator.http.mockImplementation(async path => path.endsWith("/stop") ? { ...live(), status: "stopped", snapshotSequence: 9 }
    : path.endsWith("/prepare") ? { ok: true } : { detail: { workflow, runs: [live()] } });
  parts.peer.http.mockImplementation(async (path, init) => path.endsWith("/start") ? snapshot({ id: body(init).runId, startedAt: 40 })
    : path.endsWith("/prepare") ? { ok: true } : {});
  return parts;
}
const posts = (http: ReturnType<typeof owner>["http"]) => http.mock.calls.filter(([, init]) => init?.method === "POST").map(([path]) => path);

it("starts again after the entry step moved to another Host and the earlier run has ended", async () => {
  let live = snapshot({ snapshotSequence: 5 });
  const { source, coordinator, peer, runtime, target } = movedRig(() => live);
  await expect(runtime.start(target, movedEntry, "again")).rejects.toThrow("teamwork_active_run");
  coordinator.state.status = "offline"; live = { ...live, status: "completed", finishedAt: 30, snapshotSequence: 6 };
  await expect(runtime.start(target, movedEntry, "again")).rejects.toThrow("teamwork_participant_offline");
  expect([...posts(source.http), ...posts(coordinator.http), ...posts(peer.http)]).toEqual([]);
  coordinator.state.status = "online";
  const run = await runtime.start(target, movedEntry, "again");
  expect(run).toMatchObject({ status: "running" }); expect(run?.id).not.toBe(live.id);
  expect(body(source.http.mock.calls.find(([path]) => path.endsWith("/runs"))![1]).run).toEqual(live);
  expect(posts(peer.http)).toEqual([`${route}/start`]);
});

it("starts again after the entry step moved to the workflow's own Host", async () => {
  const saved = { ...movedEntry, nodes: [node("review", "origin"), workflow.nodes[1]!] };
  let live = snapshot({ snapshotSequence: 5 });
  const { source, coordinator, runtime, target } = movedRig(() => live, saved);
  const read = source.http.getMockImplementation()!;
  source.http.mockImplementation(async (path, init) => path.endsWith("/start") ? snapshot({ id: body(init).runId, startedAt: 40 }) : read(path, init));
  await expect(runtime.start(target, saved, "again")).rejects.toThrow("teamwork_active_run");
  live = { ...live, status: "failed", finishedAt: 30, snapshotSequence: 6 };
  await expect(runtime.start(target, saved, "again")).resolves.toMatchObject({ status: "running" });
  expect(posts(source.http)).toEqual([`${originApi}/runs`, `${route}/start`]);
  expect(posts(coordinator.http)).toEqual([`${route}/prepare`]);
});

it("follows and stops a run on the Host that coordinates it after the entry step moved", async () => {
  let live = snapshot({ snapshotSequence: 5 });
  const { source, coordinator, peer, runtime, target } = movedRig(() => live);
  await vi.waitFor(async () => expect(await runtime.read(target, movedEntry)).toMatchObject({ runs: [{ id: live.id, snapshotSequence: 5 }] }));
  await expect(runtime.stop(target, movedEntry, live)).resolves.toMatchObject({ status: "stopped" });
  expect(posts(coordinator.http)).toEqual([`${route}/stop`]); expect(posts(peer.http)).toEqual([]);
  expect(posts(source.http)).toContain(`${originApi}/runs`);
  // A phone only reads, and still stops the run where it is.
  const phone = movedRig(() => live);
  live = { ...live, snapshotSequence: 7 };
  await vi.waitFor(async () => expect(await phone.runtime.observe(phone.target, movedEntry)).toMatchObject({ runs: [{ id: live.id, snapshotSequence: 7 }] }));
  expect([...posts(phone.source.http), ...posts(phone.coordinator.http)]).toEqual([]);
  await expect(phone.runtime.stop(phone.target, movedEntry, live)).resolves.toMatchObject({ status: "stopped" });
  expect(posts(phone.coordinator.http)).toEqual([`${route}/stop`]);
});

it("stops a run its own Host coordinates after the entry step moved away", async () => {
  const live = snapshot({ snapshotSequence: 5 });
  const { source, coordinator, runtime, target } = movedRig(() => live);
  coordinator.http.mockResolvedValue({});
  const read = source.http.getMockImplementation()!;
  source.http.mockImplementation(async (path, init) => path.includes("/stop") ? { ...live, status: "stopped", finishedAt: 30 }
    : path.startsWith(`${route}?`) ? { detail: { workflow: movedEntry, runs: [live] }, coordinatedRunIds: [live.id] } : read(path, init));
  await expect(runtime.stop(target, movedEntry, live)).resolves.toMatchObject({ status: "stopped" });
  expect(posts(source.http)).toEqual([expect.stringContaining(`/runs/${live.id}/stop`)]);
  expect(posts(coordinator.http)).toEqual([]);
});

it("refuses another start while the Host of an earlier run cannot be asked", async () => {
  const { source, coordinator, peer, runtime, target } = movedRig(() => snapshot());
  coordinator.state.status = "offline";
  await expect(runtime.start(target, movedEntry, "again")).rejects.toThrow("teamwork_active_run");
  expect([...posts(source.http), ...posts(coordinator.http), ...posts(peer.http)]).toEqual([]);
});

it("does not ask every Host again on each poll for a run it cannot find", async () => {
  const { coordinator, runtime, target } = movedRig(() => snapshot({ id: `twp_${"9".repeat(32)}` }));
  for (let count = 0; count < 4; count++) await runtime.read(target, movedEntry);
  expect(coordinator.http).toHaveBeenCalledTimes(1);
});

it.each([undefined, "archived"])("resolves a mobile question without saving over binding %s", async previous => {
  const { source, coordinator, runtime, target, publish } = rig(true);
  const pendingApproval = { messageId: "question", title: "Question" };
  const live = snapshot({ snapshotSequence: 4, nodeStates: {
    draft: { status: "blocked", roundsCompleted: 0, pendingApproval },
  } });
  const saved = { ...workflow, nodes: [workflow.nodes[0]!, { ...workflow.nodes[1]!, conversationId: previous }], latestRun: snapshot() };
  const hidden = { ...workflow, nodes: [workflow.nodes[0]!, { ...workflow.nodes[1]!, conversationId: "fresh" }] };
  source.http.mockImplementation(async (path, init) => path.endsWith("/runs") ? body(init).run : { workflow: saved, runs: [saved.latestRun] });
  coordinator.http.mockResolvedValue({ detail: { workflow: hidden, runs: [live] } });
  const read = await runtime.observe(target, saved);
  expect(read!.workflow.nodes[1]!.conversationId).toBe(previous);
  expect(runtime.questionNodes(saved.nodes, read!.runs[0])[1]?.conversationId).toBe("fresh");
  expect(runtime.questionNodes([{ ...saved.nodes[1]!, botId: "other" }], read!.runs[0])[0]?.conversationId).toBe(previous);
  expect(runtime.questionNodes([{ ...saved.nodes[1]!, conversationId: "owner" }], read!.runs[0])[0]?.conversationId).toBe("owner");
  expect(runtime.questionNodes(saved.nodes, live)[1]?.conversationId).toBe(previous);
  await runtime.reconcileListedRun(target, saved, () => false);
  expect(source.http).toHaveBeenCalledTimes(1);
  await runtime.reconcileListedRun(target, saved, () => true);
  expect(source.http).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledWith(target, expect.objectContaining({ snapshotSequence: 4 }));
});

it("admits an edited goal only after a definitive first rejection", async () => {
  const { source, coordinator, peer, runtime, target } = rig(true);
  source.http.mockResolvedValue({ workflow, runs: [] });
  peer.http.mockResolvedValue({ ok: true });
  coordinator.http.mockRejectedValueOnce(new HubHttpError(503, "hub_stopping"))
    .mockRejectedValueOnce(new TypeError("missing receipt"))
    .mockRejectedValueOnce(new HubHttpError(503, "hub_stopping"));
  await expect(runtime.start(target, workflow, "original")).rejects.toThrow("hub_stopping");
  await expect(runtime.start(target, workflow, "edited")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "edited")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "different")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  expect(coordinator.http).toHaveBeenCalledTimes(3);
  expect(body(coordinator.http.mock.calls[2]![1]).runId).toBe(body(coordinator.http.mock.calls[1]![1]).runId);
});

it("changes the goal only after the coordinator has fenced the unconfirmed ID", async () => {
  const { source, coordinator, peer, runtime, target } = rig(true);
  Object.assign(coordinator.state, { hostCapabilities: [...coordinator.state.hostCapabilities, "teamwork.reconcile.v1"] });
  source.http.mockResolvedValue({ workflow, runs: [] });
  peer.http.mockResolvedValue({ ok: true });
  const ids: string[] = [];
  let withdrawn = false;
  coordinator.http.mockImplementation(async (path, init) => {
    if (path === route + "/resolve-start") {
      expect(body(init)).toMatchObject({ goal: "first", runId: ids[0] });
      return { withdrawn };
    }
    ids.push(body(init).runId);
    if (ids.length === 1) throw new TypeError("lost response");
    return snapshot({ id: ids[1]!, goal: "second" });
  });
  await expect(runtime.start(target, workflow, "first")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "second")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  expect(ids).toHaveLength(1);
  withdrawn = true;
  await expect(runtime.start(target, workflow, "second")).resolves.toHaveProperty("goal", "second");
  expect(new Set(ids).size).toBe(2);
});

it("releases a sealed start after a lost rejection even on earlier participant Hosts", async () => {
  const { source, coordinator, peer, runtime, target } = rig(true);
  source.http.mockResolvedValue({ workflow, runs: [] });
  peer.http.mockResolvedValue({ ok: true });
  coordinator.http.mockRejectedValueOnce(new TypeError("missing receipt"))
    .mockRejectedValueOnce(new HubHttpError(409, "teamwork_consent_expired"))
    .mockImplementation(async (_, init) => snapshot({ id: body(init).runId }));
  await expect(runtime.start(target, workflow, "original")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "original")).rejects.toThrow("teamwork_consent_expired");
  await expect(runtime.start(target, workflow, "edited")).resolves.toMatchObject({ status: "running" });
});

async function lostStart(reconcile: boolean) {
  const ctx = rig(true);
  const { source, coordinator, peer, runtime, target } = ctx;
  if (reconcile) Object.assign(coordinator.state, { hostCapabilities: [...coordinator.state.hostCapabilities, "teamwork.reconcile.v1"] });
  source.http.mockImplementation(async (path, init) => path.endsWith("/runs") ? body(init).run : { workflow, runs: [] });
  peer.http.mockResolvedValue({ ok: true });
  coordinator.http.mockRejectedValueOnce(new TypeError("response lost"));
  await expect(runtime.start(target, workflow, "original")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  const first = body(coordinator.http.mock.calls[0]![1]);
  return { ...ctx, first, retry: () => runtime.start(target, workflow, "original") };
}

it.each([false, true])("surfaces a missing coordinator Bot and allows a replacement after a lost start (reconcile %s)", async reconcile => {
  const { coordinator, runtime, target, source, retry, first } = await lostStart(reconcile);
  coordinator.http.mockRejectedValueOnce(new HubHttpError(404, "bot_not_found"));
  await expect(retry()).rejects.toMatchObject({ status: 404, code: "bot_not_found" });
  expect(body(coordinator.http.mock.calls[1]![1])).toEqual(first);
  const edited = { ...workflow, revision: "rev_new", nodes: [workflow.nodes[0]!, { ...workflow.nodes[1]!, botId: "replacement" }] };
  source.http.mockResolvedValueOnce({ workflow: edited, runs: [] });
  coordinator.http.mockImplementationOnce(async (_, init) => snapshot({ id: body(init).runId }));
  await expect(runtime.start(target, edited, "edited")).resolves.toHaveProperty("status", "running");
  expect(body(coordinator.http.mock.calls[2]![1]).runId).not.toBe(first.runId);
});

it.each([false, true])("preserves the busy rejection when the original start is sealed (reconcile %s)", async reconcile => {
  const { coordinator, runtime, target, retry, first } = await lostStart(reconcile);
  coordinator.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_active_run"));
  if (reconcile) coordinator.http.mockResolvedValueOnce({ withdrawn: true });
  else coordinator.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_consent_expired"));
  await expect(retry()).rejects.toMatchObject({ status: 409, code: "teamwork_active_run" });
  expect(coordinator.http.mock.calls.map(([url]) => url)).toEqual([route + "/start", route + "/start",
    route + (reconcile ? "/resolve-start" : "/start")]);
  for (const [, init] of coordinator.http.mock.calls) expect(body(init)).toEqual(first);
  coordinator.http.mockImplementationOnce(async (_, init) => snapshot({ id: body(init).runId }));
  await expect(runtime.start(target, workflow, "edited")).resolves.toHaveProperty("status", "running");
  expect(body(coordinator.http.mock.calls[3]![1]).runId).not.toBe(first.runId);
});

it.each([false, true])("recovers the exact late admission after a busy rejection (reconcile %s)", async reconcile => {
  const { coordinator, first, retry, publish } = await lostStart(reconcile);
  const admitted = snapshot({ id: first.runId, goal: "original" });
  coordinator.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_active_run"));
  if (reconcile) coordinator.http.mockResolvedValueOnce({ withdrawn: false })
    .mockResolvedValueOnce({ detail: { workflow, runs: [snapshot(), admitted] } });
  else coordinator.http.mockResolvedValueOnce(admitted);
  await expect(retry()).resolves.toEqual(admitted);
  expect(publish).toHaveBeenCalledTimes(1);
  for (const [, init] of coordinator.http.mock.calls) if (init?.body) expect(body(init)).toEqual(first);
});

it.each([false, true])("keeps a busy retry's cause and original ID when reconciliation fails (reconcile %s)", async reconcile => {
  const { coordinator, runtime, target, retry, first } = await lostStart(reconcile);
  coordinator.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_active_run"))
    .mockRejectedValueOnce(new TypeError("lost confirmation"));
  await expect(retry()).rejects.toMatchObject({ message: "teamwork_participant_start_unconfirmed", cause: { code: "teamwork_active_run" } });
  expect(coordinator.http).toHaveBeenCalledTimes(3);
  coordinator.http.mockResolvedValueOnce({ withdrawn: false });
  await expect(runtime.start(target, workflow, "edited")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  coordinator.http.mockReset().mockResolvedValueOnce(snapshot({ id: first.runId }));
  await expect(retry()).resolves.toHaveProperty("id", first.runId);
  expect(body(coordinator.http.mock.calls[0]![1])).toEqual(first);
});

it("keeps an admission seen by a poll while the busy retry is resolving", async () => {
  const { coordinator, runtime, target, retry, first, publish } = await lostStart(true);
  const outstanding = deferred<unknown>();
  const admitted = snapshot({ id: first.runId, goal: "original" });
  coordinator.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_active_run"))
    .mockImplementationOnce(() => outstanding.promise)
    .mockResolvedValueOnce({ detail: { workflow, runs: [admitted] } });
  const pending = retry();
  await expect.poll(() => coordinator.http.mock.calls.length).toBe(3);
  await runtime.read(target, workflow);
  outstanding.reject(new TypeError("missing reply"));
  await expect(pending).resolves.toEqual(admitted);
  expect(publish).toHaveBeenCalledTimes(1);
});

it.each([[401, "token_expired_or_invalid"], [403, "teamwork_owner_required"], [408, "timeout"],
  [404, "not_found"], [409, "teamwork_request_conflict"], [429, "rate_limited"], [503, "hub_stopping"]] as const)(
  "does not release a lost start on %s %s", async (status, code) => {
    const { coordinator, first, retry } = await lostStart(false);
    coordinator.http.mockRejectedValueOnce(new HubHttpError(status, code)).mockResolvedValueOnce(snapshot({ id: first.runId }));
    await expect(retry()).rejects.toThrow("teamwork_participant_start_unconfirmed");
    await expect(retry()).resolves.toHaveProperty("id", first.runId);
    expect(coordinator.http.mock.calls.map(([, init]) => body(init).runId)).toEqual(Array(3).fill(first.runId));
  });

it("does not take a peer prepare failure as proof the coordinator rejected an earlier launch", async () => {
  const { peer, coordinator, first, retry, runtime, target } = await lostStart(false);
  peer.http.mockRejectedValueOnce(new HubHttpError(404, "bot_not_found"));
  await expect(retry()).rejects.toThrow("bot_not_found");
  await expect(runtime.start(target, workflow, "edited")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  expect(coordinator.http).toHaveBeenCalledTimes(1);
  coordinator.http.mockResolvedValueOnce(snapshot({ id: first.runId }));
  await expect(retry()).resolves.toHaveProperty("id", first.runId);
  expect(body(coordinator.http.mock.calls[1]![1])).toEqual(first);
});

it("does not substitute a different run when the coordinator cannot withdraw the pending start", async () => {
  const { coordinator, first, retry, publish } = await lostStart(true);
  coordinator.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_active_run"))
    .mockResolvedValueOnce({ withdrawn: false })
    .mockResolvedValueOnce({ detail: { workflow, runs: [snapshot({ goal: "original" })] } })
    .mockResolvedValueOnce(snapshot({ id: first.runId }));
  await expect(retry()).rejects.toMatchObject({ message: "teamwork_participant_start_unconfirmed", cause: { code: "teamwork_active_run" } });
  expect(publish).not.toHaveBeenCalled();
  await expect(retry()).resolves.toHaveProperty("id", first.runId);
  expect(body(coordinator.http.mock.calls[4]![1])).toEqual(first);
});

it("does not restore an old pending ID after a poll recovers it during peer preparation", async () => {
  const { coordinator, peer, runtime, target, retry, first } = await lostStart(true);
  const ready = deferred<{ ok: boolean }>();
  peer.http.mockImplementationOnce(() => ready.promise);
  const completed = snapshot({ id: first.runId, goal: "original", status: "completed", finishedAt: 20 });
  coordinator.http.mockImplementation(async (url, init) => {
    if (!url.endsWith("/start")) return { detail: { workflow, runs: [completed] } };
    const id = body(init).runId;
    if (id === first.runId) throw new TypeError("retry lost");
    return snapshot({ id });
  });
  const pending = retry();
  await runtime.read(target, workflow);
  ready.resolve({ ok: true });
  await expect(pending).resolves.toMatchObject({ id: first.runId });
  const next = await retry();
  expect(next?.id).toBeTruthy();
  expect(next?.id).not.toBe(first.runId);
});

it("keeps a failed withdrawal's reason without dispatching the edited input", async () => {
  const { coordinator, first, runtime, target, retry } = await lostStart(true);
  coordinator.http.mockRejectedValueOnce(new HubHttpError(503, "hub_stopping"));
  await expect(runtime.start(target, workflow, "edited")).rejects.toMatchObject({
    message: "teamwork_participant_start_unconfirmed", cause: { code: "hub_stopping" },
  });
  coordinator.http.mockResolvedValueOnce(snapshot({ id: first.runId }));
  await expect(retry()).resolves.toHaveProperty("id", first.runId);
  expect(coordinator.http.mock.calls.map(([url]) => url)).toEqual([route + "/start", route + "/resolve-start", route + "/start"]);
});
