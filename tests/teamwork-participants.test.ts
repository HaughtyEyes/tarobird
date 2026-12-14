import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { networkManifestSchema } from "../src/client-protocol/private-network.js";
import { teamworkWorkflowConfigSchema } from "../src/client-protocol/teamwork.js";
import { hashSecret } from "../src/hub/auth.js";
import { networkId } from "../src/hub/private-network.js";
import { HubServer } from "../src/hub/server.js";
import { HubError } from "../src/hub/store.js";

const guard = async () => {};
const hosts: HubServer[] = [];
let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map(h => h.close()));
  if (root) await rm(root, { recursive: true, force: true });
});

async function setup() {
  root = await mkdtemp(path.join(os.tmpdir(), "participant-"));
  let [a, b] = await Promise.all(["Writer", "Editor"].map(async name => {
    const host = await HubServer.start({ stateDir: path.join(root, name) });
    hosts.push(host);
    await host.profile.update({ name, revision: 0 });
    await host.store.db.transaction(async () => {
      await host.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot',?,'codex',?)", [name, hashSecret("fixture")]);
      await host.store.db.run("INSERT INTO devices VALUES('device','owner','Test','desktop',?,0,0,0,NULL)", [host.auth.publicKey]);
    });
    return host;
  })) as [HubServer, HubServer];
  const nonce = randomBytes(32).toString("base64url");
  const manifest = networkManifestSchema.parse({ v: 2, id: networkId(a.auth.publicKey, nonce), name: "Test", authorityKey: a.auth.publicKey,
    genesisNonce: nonce, revision: 1, hosts: [a, b].map((hub, i) => ({ publicKey: hub.auth.publicKey, name: i ? "Editor" : "Writer",
      state: "active", routes: [], protocol: 2, revoked: false })), devices: [], blockedBindings: [], revokedMembers: [] });
  const membership = { manifest, signature: a.auth.signNetworkManifest(manifest) };
  for (const hub of [a, b]) {
    await hub.store.db.serial(() => hub.store.db.run("INSERT INTO meta(key,value) VALUES('private-network:v1',?)", [JSON.stringify({
      v: 1, routes: [], membership, imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], admissions: [],
      peers: [], proofs: [], intents: {}, lastSyncedAt: Date.now(), waiting: false,
    })]));
    const peer = hub === a ? b : a;
    hub.crossHostGroups.registerPeer({ hostId: "peer", publicKey: peer.auth.publicKey, hostName: "Peer", url: peer.url });
    await hub.botMessages.grant({ sourceHost: hub === a ? "Editor" : "Writer", sourceBot: "bot", targetBot: "bot" }, guard);
  }
  const chats = await Promise.all([a, b, a].map((hub, i) => hub.store.createConversation("owner", ["bot"], "Test", "conv_" + i)));
  const config = teamworkWorkflowConfigSchema.parse({ name: "Handoff", nodes: [a, b, a].map((hub, i) => ({
    id: "node_" + i, kind: "conversation", hostId: "host" + i, hostName: "Test", hostPublicKey: hub.auth.publicKey,
    botId: "bot", botName: "Member", conversationId: chats[i]!.id, x: 0, y: 0,
  })), edges: [0, 1].map(i => ({ id: "edge_" + i, fromNodeId: "node_" + i, toNodeId: "node_" + (i + 1) })) });
  // The origin is not listening anywhere. The initiating App makes no requests after admission.
  const lookup = { originKey: randomBytes(32).toString("base64"), workflowId: "tw_example" };
  const request = { ...lookup, config, goal: "Prepare a draft", revision: "revision_1", runId: "twp_" + randomBytes(16).toString("hex") };
  const act = (hub: HubServer, action: string, raw: unknown = request) =>
    hub.teamworkParticipants.owner("owner", "device", action, raw, guard);
  const latest = async () => (await a.teamworkParticipants.detail("owner", lookup, guard)).detail?.runs[0];
  const inputs = async (index: number) => (index === 1 ? b : a).store.db.all<{id: string; blocks_json: string}>(
    "SELECT id,blocks_json FROM messages WHERE conversation_id=? AND author_type='user'", [chats[index]!.id]);
  const reply = async (index: number, text: string, file?: string) => {
    const hub = index === 1 ? b : a;
    const conversationId = chats[index]!.id;
    await expect.poll(async () => (await inputs(index)).length, { timeout: 12_000 }).toBe(1);
    const input = (await inputs(index))[0]!;
    const blocks: import("../src/client-protocol/index.js").Block[] = [{ type: "text", text }];
    if (file) {
      const bytes = Buffer.from(file);
      const { id } = await hub.attachments.create("owner", { conversationId, size: bytes.length, name: "note.txt",
        mime: "text/plain", sha256: createHash("sha256").update(bytes).digest("hex") });
      await hub.attachments.putChunk("owner", id, 0, bytes);
      await hub.attachments.complete("owner", id);
      blocks.push({ type: "file", attachmentId: id, name: "note.txt", size: bytes.length, mime: "text/plain" });
    }
    await hub.store.publishBotMessage("bot", { conversationId, replyTo: input.id, blocks });
    await hub.store.acknowledgeDelivery("bot", input.id);
    return input;
  };
  const restartCoordinator = async () => {
    const port = Number(new URL(a.url).port);
    await a.close();
    hosts.splice(hosts.indexOf(a), 1);
    a = await HubServer.start({ stateDir: path.join(root, "Writer"), port });
    hosts.push(a);
    a.crossHostGroups.registerPeer({ hostId: "peer", publicKey: b.auth.publicKey, hostName: "Peer", url: b.url });
    return a;
  };
  return { a, b, act, latest, inputs, reply, request, lookup, restartCoordinator };
}

it("finishes a round trip after the initiator exits and recovers a lost step receipt exactly once", async () => {
  const { a, b, act, latest, inputs, reply, request } = await setup();
  await act(b, "prepare");
  const call = a.crossHostGroups.teamworkRequest.bind(a.crossHostGroups);
  let dropped = false;
  vi.spyOn(a.crossHostGroups, "teamworkRequest").mockImplementation(async (...args) => {
    const value = await call(...args);
    if (!dropped) {
      dropped = true;
      throw new HubError("teamwork_peer_unreachable", 503);
    }
    return value;
  });
  await expect(act(a, "start")).resolves.toMatchObject({ id: request.runId, workflowId: request.workflowId });
  await expect(act(a, "start")).resolves.toMatchObject({ id: request.runId });
  await reply(0, "First output", "one");
  await expect.poll(async () => (await latest())?.nodeStates.node_1?.status, { timeout: 6000 }).toBe("disconnected");
  const second = await reply(1, "Second output", "two");
  expect(second.blocks_json).toContain("First output");
  expect(second.blocks_json).toContain("note.txt");
  const third = await reply(2, "All done");
  expect(third.blocks_json).toContain("Second output");
  expect(third.blocks_json).toContain("note.txt");
  await expect.poll(async () => (await latest())?.status, { timeout: 6000 }).toBe("completed");
  expect((await latest())?.edgeStates.edge_1?.transfers).toBe(1);
  for (const index of [0, 1, 2]) expect(await inputs(index)).toHaveLength(1);
  expect(await a.teamworks.list("owner")).toEqual([]);
  expect(await b.teamworks.list("owner")).toEqual([]);
}, 30_000);

it("requires matching owner plans and rejects a different coordinator or a revoked device", async () => {
  const { a, b, act, request } = await setup();
  await act(b, "prepare");
  await expect(act(b, "prepare", { ...request, goal: "Another goal" })).rejects.toThrow("teamwork_request_conflict");
  const digest = (await b.store.db.get<{digest: string}>("SELECT digest FROM teamwork_plans"))!.digest;
  const op = { action: "step", step: { nodeId: "node_1", round: 1, upstream: [] } };
  const command = { runId: request.runId, digest, op };
  await expect(b.teamworkParticipants.receive("other", command)).rejects.toThrow("teamwork_invalid_coordinator");
  await expect(b.teamworkParticipants.receive(a.auth.publicKey, command)).rejects.toThrow("teamwork_step_invalid");
  await b.store.db.run("UPDATE devices SET revoked=1 WHERE id='device'");
  await expect(b.teamworkParticipants.receive(a.auth.publicKey, command)).rejects.toThrow("teamwork_consent_expired");
});

it("checks the directed grant at handoff, even when both plan preparations succeeded", async () => {
  const { a, b, act, latest, inputs, reply } = await setup();
  await act(b, "prepare");
  await act(a, "start");
  await b.botMessages.grant({ sourceHost: "Writer", sourceBot: "bot", targetBot: "bot", revoke: true }, guard);
  await reply(0, "Private");
  await expect.poll(async () => (await latest())?.status, { timeout: 10_000 }).toBe("failed");
  expect(await inputs(1)).toHaveLength(0);
  expect((await latest())?.nodeStates.node_1?.error).toMatch(/not_authorized|revoked/);
}, 15_000);

it("restores the active graph after a coordinator restart without repeating a completed node", async () => {
  const { a, b, act, latest, inputs, reply, restartCoordinator } = await setup();
  await act(b, "prepare");
  await act(a, "start");
  await reply(0, "Already completed");
  await expect.poll(async () => (await inputs(1)).length, { timeout: 9000 }).toBe(1);
  const next = await restartCoordinator();
  await reply(1, "While recovering", "file");
  const third = await reply(2, "All done");
  expect(third.blocks_json).toContain("While recovering");
  await expect.poll(async () => (await latest())?.status, { timeout: 9000 }).toBe("completed");
  for (const index of [0, 1, 2]) expect(await inputs(index)).toHaveLength(1);
  expect((await latest())?.edgeStates.edge_0?.transfers).toBe(1);
  expect(await next.teamworks.list("owner")).toEqual([]);
}, 30_000);

it("wakes only the requested wait and recovers the original remote step without replay", async () => {
  const { a, b, act, latest, inputs, reply, request, lookup } = await setup();
  await act(b, "prepare");
  const transport = a.crossHostGroups.teamworkRequest.bind(a.crossHostGroups);
  let loseReceipt = true;
  vi.spyOn(a.crossHostGroups, "teamworkRequest").mockImplementation(async (...args) => {
    const result = await transport(...args);
    if (loseReceipt) throw new HubError("teamwork_peer_unreachable", 503);
    return result;
  });
  const resume = { ...lookup, runId: request.runId, input: { nodeId: "node_1", round: 1 } };
  await act(a, "start");
  await reply(0, "Original task");
  await expect.poll(async () => (await latest())?.nodeStates.node_1?.status, { timeout: 9000 }).toBe("disconnected");
  await reply(1, "Already delivered", "unique");
  await expect(act(a, "resume", { ...resume, workflowId: "tw_other" })).rejects.toMatchObject({ code: "teamwork_run_mismatch" });
  await expect(act(a, "resume", { ...resume, input: { nodeId: "node_1", round: 2 } })).rejects.toMatchObject({ code: "teamwork_retry_conflict" });
  await expect(act(b, "resume", resume)).rejects.toMatchObject({ code: "teamwork_retry_conflict" });
  loseReceipt = false;
  await expect(act(a, "resume", resume)).resolves.toEqual({ ok: true });
  await expect(act(a, "resume", resume)).rejects.toMatchObject({ code: "teamwork_retry_conflict" });
  expect((await reply(2, "Done")).blocks_json).toContain("Already delivered");
  await expect.poll(async () => (await latest())?.status, { timeout: 9000 }).toBe("completed");
  for (const index of [0, 1, 2]) expect(await inputs(index)).toHaveLength(1);
}, 25_000);

it("keeps a stopped run stopped across a restart while a participant is disconnected", async () => {
  const { a, b, act, latest, inputs, reply, restartCoordinator, request, lookup } = await setup();
  await act(b, "prepare");
  vi.spyOn(a.crossHostGroups, "teamworkRequest").mockRejectedValue(new HubError("teamwork_peer_unreachable", 503));
  await act(a, "start");
  await reply(0, "Keep this result");
  await expect.poll(async () => (await latest())?.nodeStates.node_1?.status, { timeout: 9000 }).toBe("disconnected");
  await act(a, "stop", { ...lookup, runId: request.runId, input: { cancellationReceipt: true } });
  await restartCoordinator();
  expect((await latest())?.status).toBe("stopped");
  expect(await inputs(0)).toHaveLength(1);
  expect(await inputs(1)).toHaveLength(0);
}, 20_000);

it("allows an independent branch to finish while its sibling waits, then retires the peer plan", async () => {
  const { a, b, act, latest, inputs, reply, request } = await setup();
  request.config.edges[1]!.fromNodeId = "node_0";
  let offline = true;
  const transport = a.crossHostGroups.teamworkRequest.bind(a.crossHostGroups);
  vi.spyOn(a.crossHostGroups, "teamworkRequest").mockImplementation(async (...args) => {
    if (offline) throw new HubError("teamwork_peer_unreachable", 503);
    return transport(...args);
  });
  await act(b, "prepare");
  await act(a, "start");
  await reply(0, "Branch");
  await reply(2, "Independent");
  await expect.poll(async () => (await latest())?.nodeStates.node_2?.status, { timeout: 6000 }).toBe("completed");
  expect((await latest())?.nodeStates.node_1?.status).toBe("disconnected");
  expect(await inputs(1)).toHaveLength(0);
  offline = false;
  await reply(1, "Returned");
  await expect.poll(async () => (await latest())?.status, { timeout: 6000 }).toBe("completed");
  await expect.poll(() => b.store.db.get("SELECT sealed,plan_json FROM teamwork_plans WHERE run_id=?", [request.runId]))
    .toEqual({ sealed: 1, plan_json: "{}" });
  expect(await b.store.db.all("SELECT * FROM teamwork_steps")).toHaveLength(0);
  await act(b, "prepare");
  await expect(act(a, "start")).resolves.toMatchObject({ id: request.runId, status: "completed" });
  expect(await inputs(1)).toHaveLength(1);
}, 25_000);

it("isolates an unreadable checkpoint on startup, without replaying its original input", async () => {
  const { a, b, act, request, inputs, latest, restartCoordinator } = await setup();
  await act(b, "prepare");
  await act(a, "start");
  await expect.poll(async () => (await latest())?.nodeStates.node_0?.lastInputMessageId, { timeout: 6_000 }).toBeTruthy();
  await a.store.db.serial(() => a.store.db.run("UPDATE teamwork_plans SET checkpoint='broken' WHERE run_id=?", [request.runId]));
  const restarted = await restartCoordinator();
  expect((await latest())?.status).toBe("failed");
  expect((await latest())?.error).toBe("teamwork_hub_interrupted");
  expect(await inputs(0)).toHaveLength(1);
  expect(await inputs(1)).toHaveLength(0);
  expect(await restarted.store.db.get("SELECT sealed FROM teamwork_plans WHERE run_id=?", [request.runId])).toEqual({ sealed: 1 });
  const fresh = await restarted.store.createConversation("owner", ["bot"], "Another job", "another_job");
  expect(fresh.id).toBeTruthy();
}, 15_000);

it("retries a lost final seal after coordinator shutdown without replaying any node", async () => {
  const { a, b, act, request, inputs, reply, latest, restartCoordinator } = await setup();
  const call = a.crossHostGroups.teamworkRequest.bind(a.crossHostGroups);
  let interrupted = false;
  vi.spyOn(a.crossHostGroups, "teamworkRequest").mockImplementation(async (...args) => {
    if ((args[1] as { op: { action: string } }).op.action === "seal") {
      interrupted = true;
      throw new HubError("teamwork_peer_unreachable", 503);
    }
    return call(...args);
  });
  await act(b, "prepare");
  await act(a, "start");
  await reply(0, "One");
  await reply(1, "Two");
  await reply(2, "Three");
  await expect.poll(() => interrupted, { timeout: 6_000 }).toBe(true);
  expect((await latest())?.status).toBe("completed");
  const sealed = () => b.store.db.get("SELECT sealed,plan_json FROM teamwork_plans WHERE run_id=?", [request.runId]);
  expect(await sealed()).toMatchObject({ sealed: 0 });
  await b.store.db.run("UPDATE devices SET revoked=1 WHERE id='device'");
  const restarted = await restartCoordinator();
  await expect.poll(sealed, { timeout: 8_000 }).toEqual({ sealed: 1, plan_json: "{}" });
  await expect.poll(() => restarted.store.db.get("SELECT 1 FROM teamwork_pending_seals WHERE run_id=?", [request.runId]))
    .toBeUndefined();
  expect((await latest())?.status).toBe("completed");
  for (const i of [0, 1, 2]) expect(await inputs(i)).toHaveLength(1);
}, 30_000);

it("answers the coordinator and peer with the public workflow id while the origin is offline", async () => {
  const { a, b, act, latest, reply, request, lookup, inputs } = await setup();
  await act(b, "prepare");
  await act(a, "start");
  const stored = await a.store.db.get<{ workflow_id: string }>("SELECT workflow_id FROM teamwork_runs WHERE id=?", [request.runId]);
  expect(stored?.workflow_id).toMatch(/^twx_/);
  for (const [index, host] of [a, b].entries()) {
    const nodeId = "node_" + index;
    await reply(index, "要不要现在发布？");
    const waiting = async () => (await latest())?.nodeStates[nodeId]?.pendingApproval;
    await expect.poll(async () => (await waiting())?.kind, { timeout: 8000 }).toBe("text_reply");
    const control = { ...lookup, runId: request.runId, input: { nodeId, messageId: (await waiting())!.messageId, text: "Do not publish" } };
    await expect(act(host, "reply", { ...control, workflowId: "wrong" })).rejects.toMatchObject({ code: "teamwork_run_mismatch" });
    await expect(act(host, "reply", control)).resolves.toEqual({ ok: true });
    const sent = await inputs(index);
    expect(sent).toHaveLength(2);
    const answer = sent.find(row => row.blocks_json.includes("Do not publish"))!;
    const conversationId = request.config.nodes[index]!.conversationId!;
    await host.store.publishBotMessage("bot", { conversationId, replyTo: answer.id, blocks: [{ type: "text", text: "Draft only" }] });
    await host.store.acknowledgeDelivery("bot", answer.id);
  }
  await reply(2, "Done");
  await expect.poll(async () => (await latest())?.status, { timeout: 8000 }).toBe("completed");
}, 30_000);
