import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdhdHost } from "../client/src/AdhdBoard.js";
import type { HubConnection } from "../client/src/connection.js";
import { HubHttpError } from "../client/src/http-error.js";
import { TeamworkParticipants } from "../client/src/teamwork/participant-runtime.js";
import { teamworkStorageTarget, workflowConfig } from "../client/src/teamwork/storage.js";
import { TEAMWORK_PARTICIPANT_CAPABILITY } from "../src/client-protocol/teamwork-participant.js";
import { TEAMWORK_STOP_CAPABILITY } from "../src/client-protocol/teamwork-stop.js";
import { teamworkWorkflowConfigSchema, type TeamworkRun } from "../src/client-protocol/teamwork.js";
import { HubError, HubStore } from "../src/hub/store.js";
import { HubTeamworkParticipants } from "../src/hub/teamwork-participants.js";
import { HubTeamworkRunner } from "../src/hub/teamwork-runner.js";
import { executionWorkflowId, HubTeamworkWorkflows } from "../src/hub/teamwork.js";

const participantApi = "/api/teamworks/participant", guard = async () => {};
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  const cache = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => cache.get(key) ?? null, setItem: (key: string, value: string) => cache.set(key, value) });
  vi.stubGlobal("window", new EventTarget());
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type HostName = "origin" | "coordinator" | "other";
/** Real run storage, stop and participant reads. Only the wire is simulated,
 * and runs are admitted without dispatching their steps to a Bot. */
async function openHost(key: HostName) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "teamwork-stop-")), store = await HubStore.open(dir);
  cleanups.push(() => rm(dir, { recursive: true, force: true }), () => store.db.close());
  const workflows = new HubTeamworkWorkflows(store, key);
  const runner = new HubTeamworkRunner(store, workflows, { localPublicKey: key, onConversationsCreated: () => {}, onBotDispatchNeeded: () => {} });
  const participants = new HubTeamworkParticipants(store, workflows, runner, { auth: { publicKey: key } } as any, {} as any);
  const state = { status: "online", user: { id: "owner", role: "owner" }, hostCapabilities: [TEAMWORK_PARTICIPANT_CAPABILITY, TEAMWORK_STOP_CAPABILITY] };
  const answer = async (url: string, init?: RequestInit): Promise<unknown> => {
    const { pathname, searchParams } = new URL(url, "http://host"), input = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (pathname === participantApi) return participants.detail("owner", Object.fromEntries(searchParams), guard);
    if (pathname === `${participantApi}/prepare`) return { ok: true };
    if (pathname === `${participantApi}/stop`) return participants.owner("owner", "device", "stop", input, guard);
    if (pathname === `${participantApi}/start`) {
      const { run } = await workflows.admitRun("owner", executionWorkflowId(key, input.originKey, input.workflowId),
        { goal: input.goal, revision: input.revision }, guard, input);
      return { ...run, workflowId: input.workflowId };
    }
    const [, id, runs, runId] = pathname.match(/^\/api\/teamworks\/([^/]+)(\/runs)?(?:\/([^/]+)\/stop)?$/)!;
    if (runId) return runner.stop("owner", id!, runId, input, guard);
    return runs ? workflows.saveRun("owner", id!, input, guard) : workflows.detail("owner", id!, guard);
  };
  const http = vi.fn((url: string, init?: RequestInit) => answer(url, init).catch(error => {
    throw error instanceof HubError ? new HubHttpError(error.status, error.code) : error;
  }));
  const connection = { identity: { hubPublicKey: key }, state, isReadOnly: false, teamworkAvailable: true, http } as unknown as HubConnection;
  const entry = { connection, host: { id: key, name: key, publicKey: key, deviceId: key, databaseName: key, registrationId: key, createdAt: 0, state: "ready" } } as AdhdHost;
  const status = async () => (await store.db.all<{ status: string }>("SELECT status FROM teamwork_runs ORDER BY started_at")).map(run => run.status);
  return { workflows, participants, state, http, entry, answer, status };
}

/** `starter` started the run on `coordinator`; the entry step is `entry` now. */
async function scene(coordinator: HostName, entry: HostName) {
  const hosts = { origin: await openHost("origin"), coordinator: await openHost("coordinator"), other: await openHost("other") };
  const names: HostName[] = ["origin", "coordinator", "other"], list = names.map(name => hosts[name].entry);
  const config = (first: HostName) => teamworkWorkflowConfigSchema.parse({ name: "Moved entry",
    nodes: names.map(name => ({ id: `node_${name}`, kind: "bot", hostId: name, hostName: name, hostPublicKey: name, botId: "bot", botName: "Bot", x: 0, y: 0 })),
    edges: names.filter(name => name !== first).map(name => ({ id: `edge_${name}`, fromNodeId: `node_${first}`, toNodeId: `node_${name}` })) });
  const openApp = () => new TeamworkParticipants(() => list, () => {});
  const starter = openApp(), target = teamworkStorageTarget(hosts.origin.entry.connection);
  let workflow = await hosts.origin.workflows.create("owner", { config: config(coordinator) });
  const run = (await starter.start(target, workflow, "Goal"))!;
  await vi.waitFor(async () => expect(await hosts.origin.status()).toEqual(["running"]));
  if (entry !== coordinator) workflow = await hosts.origin.workflows.update("owner", workflow.id, { revision: workflow.revision, config: { ...workflowConfig(workflow), ...config(entry) } });
  return { ...hosts, list, starter, openApp, target, workflow, run };
}
/** A Host from before coordinatedRunIds. */
function earlier(host: Awaited<ReturnType<typeof openHost>>) {
  host.http.mockImplementation(async (url, init) => {
    const result = await host.answer(url, init);
    return url.startsWith(`${participantApi}?`) ? { detail: (result as { detail?: unknown }).detail } : result;
  });
}

it("leaves a copy running while its coordinator is offline, then stops the real run", async () => {
  const { origin, coordinator, openApp, target, workflow, run } = await scene("coordinator", "origin");
  coordinator.state.status = "offline";
  const app = openApp();
  await app.read(target, workflow);
  await expect(app.stop(target, workflow, run)).rejects.toThrow("teamwork_run_host_unknown");
  expect([await origin.status(), await coordinator.status()]).toEqual([["running"], ["running"]]);
  await expect(app.start(target, workflow, "Second goal")).rejects.toThrow("teamwork_active_run");
  coordinator.state.status = "online";
  await expect(app.stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
  expect(await coordinator.status()).toEqual(["stopped"]);
  await vi.waitFor(async () => expect(await origin.status()).toEqual(["stopped"]));
});

it.each(["unlisted", "blocked", "member"] as const)("does not take a coordinator that is %s for proof that the origin runs it", async reason => {
  const { origin, coordinator, list, openApp, target, workflow, run } = await scene("coordinator", "origin"), app = openApp();
  const { entry, state } = coordinator;
  if (reason === "unlisted") list.splice(list.indexOf(entry), 1);
  if (reason === "blocked") Object.assign(entry, { blocked: true });
  if (reason === "member") state.user.role = "member";
  await app.observe(target, workflow);
  await expect(app.stop(target, workflow, run)).rejects.toThrow("teamwork_run_host_unknown");
  expect([await origin.status(), await coordinator.status()]).toEqual([["running"], ["running"]]);
  // The failed search left nothing behind that could misdirect the next stop.
  if (reason === "unlisted") list.push(entry);
  Object.assign(entry, { blocked: false }); state.user.role = "owner";
  await expect(app.stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
  expect(await coordinator.status()).toEqual(["stopped"]);
});

it.each(["origin", "coordinator"] as const)("stops the origin's own run without the other Hosts while the entry step is on the %s", async entry => {
  const { origin, coordinator, other, openApp, target, workflow, run } = await scene("origin", entry);
  other.state.status = "offline";
  coordinator.http.mockImplementation(() => new Promise(() => {}));
  await expect(openApp().stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
  expect(await origin.status()).toEqual(["stopped"]);
});

it("needs its own start as proof when the origin is an earlier Host", async () => {
  const { origin, starter, openApp, target, workflow, run } = await scene("origin", "origin");
  earlier(origin);
  await expect(openApp().stop(target, workflow, run)).rejects.toThrow("teamwork_run_host_unknown");
  expect(await origin.status()).toEqual(["running"]);
  await expect(starter.stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
});

it("still finds the coordinator when the origin is an earlier Host", async () => {
  const { origin, coordinator, openApp, target, workflow, run } = await scene("coordinator", "origin");
  earlier(origin);
  await expect(openApp().stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
  expect(await coordinator.status()).toEqual(["stopped"]);
});

it("keeps the start as proof when only a poll sees the admitted run", async () => {
  const { origin, starter, target, workflow, run } = await scene("origin", "origin");
  earlier(origin);
  await starter.stop(target, workflow, run);
  const send = origin.http.getMockImplementation()!;
  origin.http.mockImplementation(async (url, init) => {
    const result = await send(url, init);
    if (!url.endsWith("/start")) return result;
    await starter.read(target, workflow);
    throw new HubHttpError(503, "reply_lost");
  });
  const second = (await starter.start(target, workflow, "Second goal"))!;
  expect(second.status).toBe("running");
  await expect(starter.stop(target, workflow, second)).resolves.toMatchObject({ id: second.id, status: "stopped" });
});

it("names only its own participant runs and refuses to stop a running copy", async () => {
  const { origin, coordinator, workflow, run } = await scene("coordinator", "coordinator"), { workflows, participants } = origin;
  const lookup = { originKey: "origin", workflowId: workflow.id };
  const read = await participants.detail("owner", lookup, guard);
  expect(read).toMatchObject({ detail: { runs: [{ id: run.id }] }, coordinatedRunIds: [] });
  expect(await coordinator.participants.detail("owner", lookup, guard)).toMatchObject({ coordinatedRunIds: [run.id] });
  // The App of an earlier version, or the CLI, asks the origin directly.
  const stop = (id: string, attempt?: string) => workflows.stopRun("owner", workflow.id, id, guard, attempt);
  await expect(stop(run.id)).rejects.toThrow("teamwork_run_on_another_host");
  expect((await workflows.detail("owner", workflow.id)).runs).toEqual(read.detail!.runs);
  // The coordinator's own final state is still saved, and a settled copy is only returned.
  const failed: TeamworkRun = { ...run, status: "failed", snapshotSequence: 5, finishedAt: Date.now(),
    nodeStates: { ...run.nodeStates, node_origin: { status: "failed", roundsCompleted: 0 } } };
  await workflows.saveRun("owner", workflow.id, { run: failed });
  await expect(stop(run.id)).resolves.toMatchObject({ status: "failed" });
  // A retry is carried out by the App that claimed it.
  const claim = { revision: workflow.revision, nodeId: "node_origin", expectedSequence: 5, claimId: "twretry_claim" };
  await workflows.claimRetry("owner", workflow.id, run.id, claim, guard);
  await expect(stop(run.id, "twretry_claim")).resolves.toMatchObject({ status: "stopped" });
  // An ordinary App run is saved the same way as a copy, but belongs here.
  await workflows.saveRun("owner", workflow.id, { run: { ...run, id: "twr_app", startedAt: run.startedAt + 1 } });
  await expect(stop("twr_app")).resolves.toMatchObject({ status: "stopped" });
  expect((await participants.detail("owner", lookup, guard)).coordinatedRunIds).toEqual([]);
});
