import { createHash, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import { ENGINE_QUOTA_CAPABILITY, nativeQuotaReplySchema, type QuotaAvailability } from "../src/client-protocol/engine-quota.js";
import type { Conversation, Message } from "../src/client-protocol/index.js";
import type { ModelSettings } from "../src/client-protocol/model.js";
import { networkCanonical } from "../src/client-protocol/private-network.js";
import {
  TEMPORARY_TASKS_PATH, temporaryDirectorySchema, temporaryReceiptSchema,
  type TemporaryReceipt, type TemporaryRequest,
} from "../src/client-protocol/temporary-tasks.js";
import { encodeDeepSeekModel } from "../src/codex/deepseek-models.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";

const botId = "temporary_worker";
const defaultModel = "gpt-5.4-mini";
const requestedModel = "gpt-5.4";
const modelProvider = "openai";

type Delivery = { type: "instance.message"; message: Message; conversation: Conversation };
type BotCall = { type: "instance.call"; id: string; method: string };
type ServerFrame = Delivery | BotCall | { type: "instance.ready" } | { type: "error"; error: string };

describe("temporary tasks through authenticated HTTP and Gateway WebSocket (#961)", () => {
  let root: string;
  let hub: HubServer;
  let socket: WebSocket | undefined;
  let token: string;
  let owner: ReturnType<typeof testDevice>;
  let project: string;
  let calls: string[];
  let deliveries: Delivery[];
  let settings: ModelSettings;
  let availability: QuotaAvailability;
  let needsLogin: boolean;
  let holdModel: ((call: BotCall) => void) | undefined;

  function api(method: string, payload?: unknown, suffix = "", bearer: string | null = token) {
    return fetch(hub.url + TEMPORARY_TASKS_PATH + suffix, {
      method,
      headers: {
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  }

  async function directory() {
    const response = await api("GET");
    expect(response.status).toBe(200);
    return temporaryDirectorySchema.parse(await response.json());
  }

  async function toggle(enabled: boolean) {
    const response = await api("PUT", { botId, enabled });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  }

  async function task(fields: Partial<TemporaryRequest> = {}): Promise<TemporaryRequest> {
    const { hostId, networkId } = await directory();
    return {
      requestId: randomBytes(16).toString("hex"), hostId, networkId, botId, engine: "codex",
      provider: modelProvider, model: requestedModel, effort: "high",
      text: "Summarize the fixture in one paragraph.", title: "Fixture summary",
      ...fields,
    };
  }

  async function accepted(response: Response): Promise<TemporaryReceipt> {
    const body = await response.json();
    expect(response.ok, JSON.stringify(body)).toBe(true);
    return temporaryReceiptSchema.parse(body);
  }

  async function rejected(response: Response, expectedStatus?: number) {
    const body = await response.json();
    if (expectedStatus !== undefined) expect(response.status, JSON.stringify(body)).toBe(expectedStatus);
    else expect(response.ok, JSON.stringify(body)).toBe(false);
    expect(body).toMatchObject({ error: expect.any(String) });
    return body.error as string;
  }

  async function empty() {
    expect(await hub.store.conversations("owner")).toHaveLength(0);
    expect(deliveries).toEqual([]);
  }

  async function closeSocket() {
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    const closing = socket;
    const closed = new Promise<void>(resolve => closing.once("close", () => resolve()));
    closing.terminate();
    await closed;
  }

  function quotaReply() {
    const observedAt = new Date().toISOString();
    const scopeId = botId;
    const revision = "fixture_quota_generation";
    return nativeQuotaReplySchema.parse({ scopeId, revision, value: {
      id: scopeId, revision, engine: settings.engine, label: "Fixture quota", botIds: [scopeId], sharing: "unverified",
      authMode: "subscription", capability: { mode: "active" }, state: needsLogin ? "login_required" : "ready",
      ...(needsLogin ? { reason: "login_required" } : {}), availability,
      observedAt, lastAttemptAt: observedAt, pools: [], constraints: [],
    } });
  }

  function replyToBotCall(call: BotCall, result?: unknown, error?: string) {
    socket?.send(JSON.stringify({ v: 1, type: "instance.result", id: call.id, ...(error ? { error } : { result }) }));
  }

  async function connectBot() {
    const secret = randomBytes(32).toString("hex");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort,workspace_path) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret_hash=excluded.secret_hash",
      [botId, "Fixture worker", hashSecret(secret), settings.engine, settings.model, settings.effort, project],
    );
    const connected = new WebSocket(hub.instanceUrl.replace(/^http/, "ws") + "/instance");
    socket = connected;
    const ready = Promise.withResolvers<void>();
    connected.on("error", error => ready.reject(error));
    connected.once("close", (code, data) => ready.reject(new Error(`Fixture worker disconnected during handshake: ${code} ${data}`)));
    connected.once("open", () => connected.send(JSON.stringify({
      v: 1, type: "instance.hello", botId, secret, engine: settings.engine, model: settings.model,
      effort: settings.effort, workspacePath: project, capabilities: [ENGINE_QUOTA_CAPABILITY],
    })));
    connected.on("message", bytes => {
      const frame = JSON.parse(bytes.toString()) as ServerFrame;
      if (frame.type === "instance.ready") ready.resolve();
      else if (frame.type === "instance.message") deliveries.push(frame);
      else if (frame.type === "instance.call") {
        calls.push(frame.method);
        if (frame.method === "model.get") {
          if (holdModel) holdModel(frame);
          else replyToBotCall(frame, { ok: true, settings });
        } else if (frame.method === "quota.get") replyToBotCall(frame, quotaReply());
        else replyToBotCall(frame, undefined, "fixture_unexpected_gateway_call");
      }
    });
    await ready.promise;
  }

  // Admission uses real CPU tick deltas. Keep the test machine's concurrent
  // builds out of these delivery races, as in the browser suite.
  let ticks = 0;
  beforeEach(async () => {
    vi.spyOn(os, "cpus").mockImplementation(() => {
      ticks += 1000;
      return Array.from({ length: 4 }, () => ({ model: "Fixture CPU", speed: 1000,
        times: { user: ticks, idle: 4 * ticks, nice: 0, sys: 0, irq: 0 } }));
    });
    root = await mkdtemp(path.join(os.tmpdir(), "temporary-task-host-"));
    project = path.join(root, "worker-project");
    await mkdir(project);
    hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    owner = testDevice("temporary_fixture_owner");
    await enrollTrusted(hub.auth, owner);
    await hub.auth.markLocalDesktopController(deviceFields(owner));
    const alice = await loginFor(hub.auth, owner);
    token = alice.token;
    const command = { operation: "create", name: "Fixture network" } as const;
    const target = hashSecret(networkCanonical(command));
    const statement = await hub.auth.prepareDeviceAction({ operation: "network", target }, token, alice.session);
    const signature = sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64");
    const network = await hub.network.command(command, alice.session, { nonce: statement.nonce, signature });
    expect(network.membership?.manifest.hosts).toHaveLength(1);
    settings = {
      scope: "bot", revision: "a".repeat(64), engine: "codex", model: defaultModel, effort: "low",
      choices: [
        { id: defaultModel, provider: modelProvider, efforts: ["low", "high"] },
        { id: requestedModel, provider: modelProvider, efforts: ["low", "high"] },
      ],
      customEfforts: [], activeTurns: 0, catalogStatus: "ready",
    };
    availability = "allowed";
    needsLogin = false;
    holdModel = undefined;
    calls = [];
    deliveries = [];
    await connectBot();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeSocket();
    socket = undefined;
    await hub?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("defaults automatic intake to off and restricts directory, configuration and receipts to authenticated owners", async () => {
    const initial = await directory();
    expect(initial.bots).toEqual([expect.objectContaining({ botId, enabled: false })]);
    const request = await task();
    await rejected(await api("POST", request));
    await rejected(await api("GET", undefined, "/" + request.requestId), 404);
    await rejected(await api("GET", undefined, "", null), 401);
    await rejected(await api("PUT", { botId, enabled: true }, "", null), 401);
    await rejected(await api("POST", request, "", null), 401);

    await hub.store.db.run("INSERT INTO users(id,name,role) VALUES('fixture_member','Fixture Member','member')");
    const member = testDevice("temporary_fixture_member");
    await enrollTrusted(hub.auth, member, "fixture_member");
    const memberToken = (await loginFor(hub.auth, member)).token;
    await rejected(await api("GET", undefined, "", memberToken), 403);
    await rejected(await api("POST", request, "", memberToken), 403);
    await rejected(await api("PUT", { botId, enabled: true }, "", memberToken), 403);
    await rejected(await api("GET", undefined, "/" + request.requestId, memberToken), 403);
    await rejected(await api("POST", undefined, "/" + request.requestId + "/abandon", memberToken), 403);
    await rejected(await api("GET", undefined, "/settings/" + botId, memberToken), 403);
    await empty();
  });

  it("reads one Bot's opt-in without probing any engines or quota", async () => {
    await toggle(true);
    const response = await api("GET", undefined, "/settings/" + botId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ botId, enabled: true, revision: 1 });
    const off = await api("PUT", { botId, enabled: false, revision: 1 });
    expect(await off.json()).toEqual({ ok: true, revision: 2 });
    await rejected(await api("PUT", { botId, enabled: true, revision: 1 }), 409);
    expect(await (await api("GET", undefined, "/settings/" + botId)).json()).toEqual({ botId, enabled: false, revision: 2 });
    expect(calls).not.toContain("model.get");
    expect(calls).not.toContain("quota.get");
    await rejected(await api("GET", undefined, "/settings/unknown"), 403);
  });

  it("serializes abandonment with a late submission and preserves the decision across restart", async () => {
    await toggle(true);
    const request = await task();
    const suffix = "/" + request.requestId + "/abandon";
    const held = Promise.withResolvers<BotCall>();
    holdModel = held.resolve;
    const posting = api("POST", request);
    const call = await held.promise;
    const expected = { abandoned: true, requestId: request.requestId };
    expect(await (await api("POST", undefined, suffix)).json()).toEqual(expected);
    replyToBotCall(call, { ok: true, settings });
    expect(await rejected(await posting, 410)).toBe("temporary_task_abandoned");
    await empty();
    await closeSocket();
    await hub.close();
    hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    token = (await loginFor(hub.auth, owner)).token;
    expect(await (await api("POST", undefined, suffix)).json()).toEqual(expected);
    await rejected(await api("POST", request), 410);
    await empty();
  });

  it("abandons a prepared request without retiring its already visible conversation", async () => {
    await toggle(true);
    for (const edited of [false, true]) {
      const request = await task();
      const draft = await accepted(await api("POST", { ...request, prepare: true }));
      if (edited) await hub.store.updateConversation("owner", draft.conversationId, { title: "Repurposed" });
      expect(await (await api("POST", undefined, "/" + request.requestId + "/abandon")).json()).toEqual({
        abandoned: true, requestId: request.requestId,
      });
      expect((await hub.store.conversation("owner", draft.conversationId)).archived).toBe(false);
      await rejected(await api("POST", request), 410);
    }
    expect(deliveries).toEqual([]);
  });

  it("atomically sends the exact model and effort on one first message despite concurrent retries", async () => {
    await toggle(true);
    const request = await task();
    const worker = (await directory()).bots.find(bot => bot.botId === botId)!;
    expect(worker.choices).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: modelProvider, model: defaultModel, effort: "low", isDefault: true }),
      expect.objectContaining({ provider: modelProvider, model: requestedModel, effort: "high", isDefault: false, exhausted: false }),
    ]));
    const responses = await Promise.all(Array.from({ length: 6 }, () => api("POST", request)));
    const receipts = await Promise.all(responses.map(accepted));
    const receipt = receipts[0]!;
    expect(receipt).toMatchObject({
      requestId: request.requestId, hostId: request.hostId, botId, model: requestedModel,
      effort: "high", provider: modelProvider, title: request.title, messageId: expect.any(String),
    });
    expect(receipts).toEqual(Array.from({ length: 6 }, () => receipt));
    expect(calls).toContain("model.get");
    expect(calls).toContain("quota.get");
    await expect.poll(() => deliveries.length).toBe(1);
    expect(deliveries[0]).toMatchObject({
      message: { id: receipt.messageId, authorType: "user", conversationId: receipt.conversationId,
        blocks: [{ type: "text", text: request.text }] },
      conversation: {
        id: receipt.conversationId, botIds: [botId],
        modelOverrides: { [botId]: requestedModel }, effortOverrides: { [botId]: "high" },
      },
    });
    expect((await hub.store.snapshot("owner", receipt.conversationId)).messages.map(message => message.id)).toEqual([receipt.messageId]);
    expect(await hub.store.conversations("owner")).toHaveLength(1);
    expect((await hub.store.bots("owner")).find(bot => bot.id === botId)).toMatchObject({ model: defaultModel, effort: "low" });
    expect(calls).not.toContain("model.set");
    expect(calls).not.toContain("effort.set");

    await toggle(false);
    expect(await (await api("POST", undefined, "/" + request.requestId + "/abandon")).json()).toEqual({ abandoned: false, receipt });
    expect(await accepted(await api("GET", undefined, "/" + request.requestId))).toEqual(receipt);
    expect(await accepted(await api("POST", request))).toEqual(receipt);
    await rejected(await api("POST", { ...request, text: "Different task under the same request id." }), 409);
    expect(deliveries).toHaveLength(1);

    await closeSocket();
    await hub.close();
    hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    token = (await loginFor(hub.auth, owner)).token;
    expect(await accepted(await api("GET", undefined, "/" + request.requestId))).toEqual(receipt);
    expect(await accepted(await api("POST", request))).toEqual(receipt);
    expect((await hub.store.snapshot("owner", receipt.conversationId)).messages.map(item => item.id)).toEqual([receipt.messageId]);
    expect(await hub.store.conversations("owner")).toHaveLength(1);
  });

  it("prepares an empty independent conversation, binds attachments to it, and finalizes once", async () => {
    await toggle(true);
    const request = await task();
    const prepare = { ...request, prepare: true };
    const staged = await Promise.all([api("POST", prepare), api("POST", prepare)]).then(replies => Promise.all(replies.map(accepted)));
    const draft = staged[0]!;
    expect(staged).toEqual([draft, draft]);
    expect(draft.messageId).toBeUndefined();
    expect((await hub.store.snapshot("owner", draft.conversationId)).messages).toEqual([]);
    expect(await accepted(await api("GET", undefined, "/" + request.requestId))).toEqual(draft);
    expect(deliveries).toEqual([]);

    const other = await hub.store.createConversation("owner", [botId], "Separate fixture", "unrelated_fixture");
    const bytes = Buffer.from("Synthetic attachment used for the temporary task.");
    const metadata = { name: "fixture.txt", mime: "text/plain", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const foreign = await hub.attachments.importForBot(botId, { ...metadata, conversationId: other.id }, bytes);
    await rejected(await api("POST", { ...request, attachments: [foreign] }));
    expect((await hub.store.snapshot("owner", draft.conversationId)).messages).toEqual([]);
    const file = await hub.attachments.importForBot(botId, { ...metadata, conversationId: draft.conversationId }, bytes);
    const finalize = { ...request, attachments: [file] };
    const posted = await Promise.all([api("POST", finalize), api("POST", finalize)]).then(replies => Promise.all(replies.map(accepted)));
    const receipt = posted[0]!;
    expect(posted).toEqual([receipt, receipt]);
    expect(receipt.conversationId).toBe(draft.conversationId);
    expect(receipt.messageId).toEqual(expect.any(String));
    expect(await accepted(await api("GET", undefined, "/" + request.requestId))).toEqual(receipt);
    await expect.poll(() => deliveries.length).toBe(1);
    expect(deliveries[0]?.message.blocks).toContainEqual(expect.objectContaining({ type: "file", attachmentId: file }));
    expect(await hub.store.conversations("owner")).toHaveLength(2);
    expect((await hub.store.snapshot("owner", other.id)).messages).toEqual([]);
  });

  it("rejects wrong Host, network, provider, effort or bound project before creating a task", async () => {
    await toggle(true);
    const request = await task();
    for (const override of [
      { hostId: "other_host" },
      { networkId: "other_network" },
      { provider: "other_provider" },
      { effort: "max" as const },
      { sourceConversationId: "missing_source" },
    ]) {
      const changed = { ...request, ...override };
      await rejected(await api("POST", changed));
      await rejected(await api("GET", undefined, "/" + changed.requestId), 404);
      await empty();
    }
    const differentProject = path.join(root, "other-project");
    await mkdir(differentProject);
    const otherBot = "other_worker";
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')",
      [otherBot, "Other Project Worker", hashSecret(randomBytes(32).toString("hex"))]);
    const wrongBot = await hub.store.createConversation("owner", [otherBot], "Bound to another Bot", "unrelated_project",
      { workspacePath: differentProject });
    const missingFolder = await hub.store.createConversation("owner", [botId], "Missing project directory", "missing_project",
      { workspacePath: path.join(root, "removed-project") });
    await rejected(await api("POST", { ...request, sourceConversationId: wrongBot.id }), 409);
    await rejected(await api("POST", { ...request, sourceConversationId: missingFolder.id }));
    expect((await hub.store.conversations("owner")).map(conversation => conversation.id).sort()).toEqual([wrongBot.id, missingFolder.id].sort());
    expect((await hub.store.snapshot("owner", wrongBot.id)).messages).toEqual([]);
    expect((await hub.store.snapshot("owner", missingFolder.id)).messages).toEqual([]);
    expect(deliveries).toEqual([]);
  });

  it("binds an explicitly selected existing workspace without copying the source conversation or changing preferences", async () => {
    await toggle(true);
    const selectedProject = path.join(root, "selected-project");
    await mkdir(selectedProject);
    const source = await hub.store.createConversation("owner", [botId], "Source conversation", "fixture_source_chat",
      { workspacePath: selectedProject });
    await hub.store.updateConversationModel("owner", source.id, botId, defaultModel);
    await hub.store.publishBotMessage(botId, { conversationId: source.id, status: "complete",
      blocks: [{ type: "text", text: "Source transcript stays in its original chat." }] });
    const request = await task({ sourceConversationId: source.id });

    const receipt = await accepted(await api("POST", request));
    expect(receipt.conversationId).not.toBe(source.id);
    const canonicalProject = await realpath(selectedProject);
    await expect.poll(() => deliveries[0]?.conversation).toMatchObject({
      id: receipt.conversationId, workspacePath: canonicalProject, modelOverrides: { [botId]: requestedModel },
    });
    expect(deliveries[0]?.message.blocks).toEqual([{ type: "text", text: request.text }]);
    expect((await hub.store.snapshot("owner", source.id)).messages).toHaveLength(1);
    expect((await hub.store.conversation("owner", source.id)).modelOverrides).toEqual({ [botId]: defaultModel });
    expect((await hub.store.bots("owner"))[0]).toMatchObject({ model: defaultModel, effort: "low", workspacePath: project });
  });

  it("blocks exhausted quota, busy workers with pre-existing deliveries, and an offline target", async () => {
    await toggle(true);
    const request = await task();
    availability = "blocked";
    expect((await directory()).bots[0]?.choices).toContainEqual(expect.objectContaining({ model: requestedModel, effort: "high", exhausted: true }));
    await rejected(await api("POST", request));
    await empty();

    availability = "allowed";
    needsLogin = true;
    expect((await directory()).bots[0]).toMatchObject({ reason: "login_required" });
    expect(await rejected(await api("POST", request), 409)).toBe("temporary_task_login_required");
    await empty();

    needsLogin = false;
    settings.activeTurns = 1;
    expect((await directory()).bots[0]).toMatchObject({ busy: true });
    await rejected(await api("POST", request));
    await empty();

    settings.activeTurns = 0;
    const old = await hub.store.createConversation("owner", [botId], "Existing manual task", "fixture_manual_conversation");
    const queued = await hub.store.sendMessage("owner", { conversationId: old.id, clientMsgId: "fixture_manual_input", text: "Waiting for the worker", attachments: [] });
    await expect.poll(() => deliveries.map(delivery => delivery.message.id)).toEqual([queued.message.id]);
    expect(await hub.store.pendingForBot(botId)).toEqual([expect.objectContaining({ id: queued.message.id })]);
    expect((await directory()).bots[0]).toMatchObject({ busy: true });
    await rejected(await api("POST", request));

    await closeSocket();
    await expect.poll(async () => Boolean((await hub.store.bots("owner"))[0]?.online)).toBe(false);
    expect((await directory()).bots[0]).toMatchObject({ reason: "offline" });
    await rejected(await api("POST", request));
    await rejected(await api("GET", undefined, "/" + request.requestId), 404);
    expect((await hub.store.conversations("owner")).map(conversation => conversation.id)).toEqual([old.id]);
    expect(deliveries.map(delivery => delivery.message.id)).toEqual([queued.message.id]);
  });

  it("counts shared capacity across Bots and distinguishes replies linked to an already-counted delivery", async () => {
    await toggle(true);
    const request = await task();
    const peer = "other_busy_worker";
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')",
      [peer, "Other fixture worker", hashSecret(randomBytes(32).toString("hex"))]);
    const queuedChat = await hub.store.createConversation("owner", [peer], "Other Bot waiting turn", "fixture_waiting_chat");
    const unrelatedChat = await hub.store.createConversation("owner", [peer], "Other Bot background turn", "fixture_running_chat");
    const { message } = await hub.store.sendMessage("owner", { conversationId: queuedChat.id,
      clientMsgId: "fixture_peer_input", text: "Waiting manual task", attachments: [] });
    const overlapping = await hub.store.publishBotMessage(peer, { conversationId: queuedChat.id,
      status: "streaming", replyTo: message.id, blocks: [{ type: "text", text: "A reply to the queued input" }] });
    const related = await directory();
    expect(related.resources.activeTurns).toBe(1);
    expect(related.availableSlots).toBe(1);

    await hub.store.publishBotMessage(peer, { id: overlapping.id, conversationId: queuedChat.id,
      status: "complete", replyTo: message.id, blocks: [{ type: "text", text: "A reply to the queued input" }] });
    await hub.store.publishBotMessage(peer, { conversationId: unrelatedChat.id, status: "streaming",
      blocks: [{ type: "text", text: "An independent background result" }] });
    const unrelated = await directory();
    expect(unrelated.resources.activeTurns).toBe(2);
    expect(unrelated.availableSlots).toBe(0);
    expect(await rejected(await api("POST", request), 409)).toBe("temporary_task_busy");
    await rejected(await api("GET", undefined, "/" + request.requestId), 404);
    expect((await hub.store.conversations("owner")).map(conversation => conversation.id).sort()).toEqual([queuedChat.id, unrelatedChat.id].sort());
    expect(deliveries).toEqual([]);
  });

  it("does not admit a Pi task when the requested combination requires per-conversation overrides", async () => {
    await closeSocket();
    const model = "fixture-provider/alternate-model";
    settings = { ...settings, engine: "pi", model: "fixture-provider/default-model", choices: [
      { id: "fixture-provider/default-model", provider: "fixture-provider", efforts: ["low"] },
      { id: model, provider: "fixture-provider", efforts: ["high"] },
    ] };
    await connectBot();
    await toggle(true);
    const request = await task({ engine: "pi", model, provider: "fixture-provider", effort: "high" });
    const view = await directory();
    const pi = view.bots.find(bot => bot.botId === botId)!;
    expect(pi.reason || !pi.choices.some(choice => choice.model === model && choice.effort === "high")).toBeTruthy();
    await rejected(await api("POST", request), 409);
    await rejected(await api("GET", undefined, "/" + request.requestId), 404);
    await empty();
  });

  it("sends only an exact advertised Antigravity preset and effort on the first turn", async () => {
    await closeSocket();
    const concrete = "fixture-agy-preset-high", opaque = "fixture-agy-family";
    settings = { ...settings, engine: "antigravity", model: "fixture-agy-default-low", choices: [
      { id: concrete, efforts: ["low"] },
      { id: opaque, efforts: ["high"] },
    ] };
    await connectBot();
    await toggle(true);
    const request = await task({ engine: "antigravity", provider: "", effort: "high" });
    for (const model of [concrete, opaque]) {
      await rejected(await api("POST", { ...request, model }), 409);
      await rejected(await api("GET", undefined, "/" + request.requestId), 404);
    }
    await empty();
    settings.model = concrete;
    settings.effort = "";
    settings.choices = [{ id: concrete, efforts: ["high"] }];
    expect((await directory()).bots[0]?.choices).toContainEqual(expect.objectContaining({
      model: concrete, effort: "high", isDefault: true,
    }));
    const receipt = await accepted(await api("POST", { ...request, model: concrete }));
    expect(receipt).toMatchObject({ model: concrete, effort: "high", messageId: expect.any(String) });
    await expect.poll(() => deliveries[0]?.conversation).toMatchObject({
      modelOverrides: { [botId]: concrete }, effortOverrides: { [botId]: "high" },
    });
  });

  it("uses the live DeepSeek provider-qualified identity and rejects a mismatched provider stamp", async () => {
    await closeSocket();
    const provider = "fixture/provider";
    const model = encodeDeepSeekModel(provider, "alternate/model");
    const malformed = encodeDeepSeekModel("actual-provider", "another-model");
    settings = { ...settings, engine: "deepseek", model: "fixture/default-model", choices: [
      { id: model, provider, modelId: "alternate/model", efforts: ["high"] },
      { id: malformed, provider: "different-provider", modelId: "another-model", efforts: ["high"] },
    ] };
    await connectBot();
    await toggle(true);
    const request = await task({ engine: "deepseek", model, provider, effort: "high" });
    await rejected(await api("POST", { ...request, provider: "wrong-provider" }), 409);
    await rejected(await api("POST", { ...request, model: malformed, provider: "different-provider" }), 409);
    settings.catalogStatus = undefined;
    await rejected(await api("POST", request), 409);
    await empty();
    settings.catalogStatus = "ready";
    const receipt = await accepted(await api("POST", request));
    expect(receipt).toMatchObject({ model, provider, effort: "high", messageId: expect.any(String) });
    await expect.poll(() => deliveries[0]?.conversation).toMatchObject({
      modelOverrides: { [botId]: model }, effortOverrides: { [botId]: "high" },
    });
  });

  it.each(["disabling the Bot", "losing the worker socket", "revoking the owner session"] as const)("does not admit an in-flight dispatch after %s", async change => {
    await toggle(true);
    const request = await task();
    const waiting = Promise.withResolvers<BotCall>();
    holdModel = waiting.resolve;
    const sending = api("POST", request);
    const call = await waiting.promise;
    try {
      if (change === "disabling the Bot") await toggle(false);
      else if (change === "losing the worker socket") await closeSocket();
      else await hub.auth.revoke(owner.deviceId, "local-owner");
    } finally {
      holdModel = undefined;
      if (socket?.readyState === WebSocket.OPEN) replyToBotCall(call, { ok: true, settings });
    }
    await rejected(await sending, change === "revoking the owner session" ? 401 : 409);
    await rejected(await api("GET", undefined, "/" + request.requestId), change === "revoking the owner session" ? 401 : 404);
    await empty();
  });
});
