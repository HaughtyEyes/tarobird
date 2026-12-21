import { randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { expect, test } from "vitest";
import { blocksText, type ClientFrame, type Message } from "../src/client-protocol/index.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { buildCoreConversationKey } from "../src/core/message-normalizer.js";
import { gatewaySteering } from "../src/gateway/steering.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { handlePluginRequest, pluginBinding, type PluginDelivery, type PluginHostRequest } from "../client/src/plugin-conversations.js";
import type { HubConnection } from "../client/src/connection.js";
import type { ConnectedHost } from "../client/src/host-connections.js";
import { sendSteering } from "../client/src/steering-request.js";
import { bootstrapTrusted, deviceFields, testDevice } from "./helpers/pairing-invite.js";

type WireFrame = { type: string; id: string; method?: string; nonce: string; sessionToken: string; error?: string; message?: Message;
  clientMsgId?: string; params?: { conversationId: string; targetId: string; requestId: string; text: string }; result?: unknown };
class Peer {
  readonly socket: WebSocket;
  readonly seen: WireFrame[] = [];
  readonly keep: WireFrame[] = [];
  onFrame?: (frame: WireFrame) => void;
  readonly ready: Promise<void>;
  constructor(url: string) {
    this.socket = new WebSocket(url.replace(/^http/u, "ws"));
    this.ready = new Promise((resolve, reject) => { this.socket.once("open", resolve); this.socket.once("error", reject); });
    this.socket.on("message", packet => {
      const frame = JSON.parse(packet.toString()) as WireFrame;
      this.seen.push(frame); this.keep.push(frame);
      if (frame.type === "snapshot.message") this.send({ type: "snapshot.ack", id: frame.id, count: (frame as WireFrame & { index: number }).index + 1 });
      this.onFrame?.(frame);
    });
  }
  send(frame: object) { this.socket.send(JSON.stringify({ v: 1, ...frame })); }
  async next(type: string, matches: (frame: WireFrame) => boolean = () => true): Promise<WireFrame> {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const index = this.keep.findIndex(frame => frame.type === type && matches(frame));
      if (index >= 0) return this.keep.splice(index, 1)[0]!;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("Missing " + type + " after " + this.seen.map(frame => frame.type + (frame.error ? ":" + frame.error : "")).join(","));
  }
  async botRequest(method: string, params: object) {
    const id = "request_" + randomBytes(6).toString("hex");
    this.send({ type: "instance.request", id, method, params });
    const reply = await this.next("instance.result", frame => frame.id === id);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  }
}

test("a native plugin queues, supplements and opens messages in the chat it was given", async () => {
  const folder = await mkdtemp(join(tmpdir(), "plugin-hub-"));
  const hub = await HubServer.start({ stateDir: folder });
  const peers: Peer[] = [];
  try {
    const workerSecret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('annual_bot','Annual Report Bot',?,'codex')", [hashSecret(workerSecret)]);
    const project = await hub.store.createConversation("owner", ["annual_bot"], "Annual report", "plugin_project");
    const device = testDevice("annual_device");
    await bootstrapTrusted(hub.auth, deviceFields(device));
    const app = new Peer(hub.url + "/ws");
    const bot = new Peer(hub.instanceUrl + "/instance");
    peers.push(app, bot);
    await Promise.all(peers.map(peer => peer.ready));
    bot.send({ type: "instance.hello", botId: "annual_bot", secret: workerSecret, engine: "codex", model: "", effort: "", capabilities: [] });
    await bot.next("instance.ready");
    const nonce = randomBytes(32).toString("base64url");
    app.send({ type: "hello", deviceId: device.deviceId, nonce, protocolVersions: [1], capabilities: ["cards.v1"], cursors: {} });
    const challenge = await app.next("challenge");
    app.send({ type: "auth", signature: sign(null, deviceProof(device.deviceId, challenge.nonce, nonce), device.privateKey).toString("base64") });
    const ready = await app.next("ready"); await app.next("sync.complete");
    let running = { targetId: "unrelated_run", sourceMessageId: "unrelated_input" }, changedRun = false;
    const steers: string[] = [];
    bot.onFrame = frame => {
      if (frame.type !== "instance.call") return;
      if (frame.method === "steer.status") {
        bot.send({ type: "instance.result", id: frame.id, result: { supported: true, ...running } });
        return;
      }
      if (frame.method === "steer") {
        expect(frame.params?.conversationId).toBe(project.id);
        if (changedRun || frame.params?.targetId !== running.targetId) {
          bot.send({ type: "instance.result", id: frame.id, result: { outcome: "rejected", reason: "stale" } });
        } else {
          steers.push(frame.params.text);
          bot.send({ type: "instance.result", id: frame.id, result: { outcome: "accepted", sourceMessageId: running.sourceMessageId } });
        }
      }
    };

    const operations = new Map<string, string>();
    const http = async (url: string, options: RequestInit = {}) => {
      const response = await fetch(hub.url + url, { ...options,
        headers: { Authorization: "Bearer " + ready.sessionToken, "Content-Type": options.body instanceof Blob ? "application/octet-stream" : "application/json" } });
      if (!response.ok) throw new Error("Hub rejected " + response.status);
      return url.startsWith("/api/attachments/") ? response.text() : response.json() as Promise<unknown>;
    };
    const connection = {
      isClosed: false, isReadOnly: false,
      subscribe: () => () => undefined,
      beginFileTransfer: () => () => undefined,
      state: { status: "online", user: { id: "owner" }, bots: [{ id: "annual_bot", name: "Annual Report Bot", engine: "codex", online: 1 }], avatars: [] },
      cache: {
        conversation: async (id: string) => id === project.id ? project : undefined,
        messages: async (id: string) => (await hub.store.snapshot("owner", id)).messages,
        outbox: async () => [],
        operationRecord: async (key: string) => operations.get(key) ?? "",
        updateOperationIfMatches: async (key: string, prior: string, updated: string) => {
          if ((operations.get(key) ?? "") !== prior) return false;
          operations.set(key, updated); return true;
        },
        clearOperationIfMatches: async (key: string, prior: string) => operations.get(key) === prior && operations.delete(key),
      },
      http,
      send: async (frame: ClientFrame) => {
        app.send(frame); await app.next("message.ack", item => "clientMsgId" in frame && item.clientMsgId === frame.clientMsgId);
      },
    } as unknown as HubConnection;
    const host = { host: { id: "real_hub", registrationId: "local_registration" }, connection } as ConnectedHost;
    const binding = pluginBinding(host, project)!;
    const deliveries: PluginDelivery[] = [];
    const navigation: string[] = [];
    const route = (request: Omit<PluginHostRequest, "id" | "binding" | "deliveries">) =>
      handlePluginRequest({ ...request, id: "fixture", binding, deliveries }, () => [host], target => { navigation.push(target.messageId ?? ""); return true; });
    const add = (delivery: PluginDelivery, text: string) => { deliveries.push(delivery); return route({ kind: "dispatch", delivery, text }); };
    const briefingAttachment = "Fixture approval limit: 120000";
    const upload = await route({ kind: "upload", files: [{ name: "approval.txt", type: "text/plain",
      bytes: new TextEncoder().encode(briefingAttachment).buffer as ArrayBuffer }] });
    expect(upload).toMatchObject({ ok: true, result: [expect.any(String)] });
    if (!upload.ok) throw new Error(upload.code);
    const preparation: PluginDelivery = { id: "plugin_preparation", kind: "briefing", state: "pending" };
    deliveries.push(preparation);
    expect(await route({ kind: "dispatch", delivery: preparation, text: "Prioritize the approval limit.", attachments: upload.result as string[] }))
      .toMatchObject({ ok: true });
    const brief = (await bot.next("instance.message")).message!;
    expect(brief.conversationId).toBe(project.id);
    expect(brief.blocks).toEqual([{ type: "text", text: "Prioritize the approval limit." }, expect.objectContaining({ type: "file", name: "approval.txt" })]);
    expect(await http("/api/attachments/" + (upload.result as string[])[0])).toBe(briefingAttachment);
    const botAttachment = await hub.attachments.download({ botId: "annual_bot" }, (upload.result as string[])[0]!);
    expect(await readFile(botAttachment.path, "utf8")).toBe(briefingAttachment);
    running = { targetId: "preparation_turn", sourceMessageId: brief.id };
    await bot.botRequest("publish", { id: "preparation_ack", conversationId: project.id, replyTo: brief.id,
      blocks: [{ type: "text", text: "Reading the material" }], status: "streaming", version: 1 });
    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { targetId: undefined } });
    await bot.botRequest("publish", { id: "preparation_ack", conversationId: project.id, replyTo: brief.id,
      blocks: [{ type: "text", text: "Ready for questions" }], status: "complete", version: 2 });
    await bot.botRequest("ack", { messageId: brief.id });
    running = { targetId: "unrelated_run", sourceMessageId: "unrelated_input" };
    expect(await add({ id: "plugin_first", kind: "queue", state: "pending" }, "First question")).toEqual({ ok: true, result: { state: "queued" } });
    const firstFrame = await bot.next("instance.message");
    expect(blocksText(firstFrame.message!.blocks)).toBe("First question");
    const firstMessage = firstFrame.message!.id;

    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { targetId: undefined } });
    running = { targetId: "plugin_turn", sourceMessageId: firstMessage };
    // The confirmed native turn is usable even before a reply card exists.
    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { targetId: "plugin_turn", targetSourceMessageId: firstMessage } });
    running = { targetId: "unrelated_run", sourceMessageId: "unrelated_input" };

    const publish = (blocks: Message["blocks"], version: number, status: "streaming" | "complete") =>
      bot.botRequest("publish", { id: "plugin_reply", conversationId: project.id, replyTo: firstMessage, blocks, status, version });
    await publish([{ type: "text", text: "Answering first" }], 1, "streaming");
    const wrong = await route({ kind: "inspect" });
    expect(wrong).toMatchObject({ ok: true, result: { targetId: undefined } });
    expect(await add({ id: "plugin_wrong", kind: "steer", state: "pending", targetId: "unrelated_run" }, "Must not reach unrelated turn"))
      .toEqual({ ok: false, code: "turn_changed" });
    expect(steers).toEqual([]);

    running = { targetId: "plugin_turn", sourceMessageId: firstMessage };
    await bot.botRequest("publish", { id: "plugin_approval", conversationId: project.id, replyTo: firstMessage, status: "complete", version: 1,
      blocks: [{ type: "card", elements: [{ type: "button", text: "Allow once", actionId: "action_1",
        value: { cctb_lark: "approval", requestId: "tool_1", decision: "allow_once" } }] }] });
    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { targetId: "plugin_turn", messages: expect.arrayContaining([expect.objectContaining({ id: "plugin_reply", status: "streaming" })]) } });
    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { messages: expect.arrayContaining([
      expect.objectContaining({ id: "plugin_approval", attention: "approval" }),
    ]) } });
    const ordinary = await http(`/api/conversations/${project.id}/steer?botId=annual_bot`) as Record<string, unknown>;
    expect(ordinary).not.toHaveProperty("sourceMessageId");
    expect(await add({ id: "plugin_wrong_source", kind: "steer", state: "pending", targetId: "plugin_turn", sourceMessageId: brief.id }, "Wrong source"))
      .toEqual({ ok: false, code: "turn_changed" });
    expect(await add({ id: "plugin_second", kind: "steer", state: "pending", targetId: "plugin_turn", sourceMessageId: firstMessage }, "Supplement the second key point"))
      .toMatchObject({ ok: true, result: { state: "accepted", sourceMessageId: firstMessage } });
    await bot.botRequest("steer.outcome", { conversationId: project.id, userId: "owner", requestId: "plugin_second", targetId: "plugin_turn",
      application: { status: "applied", via: "fold" } });
    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { messages: expect.arrayContaining([
      expect.objectContaining({ clientMsgId: "plugin_second", receipt: { outcome: "accepted", application: "applied" } }),
    ]) } });
    changedRun = true;
    expect(await add({ id: "plugin_old_turn", kind: "steer", state: "pending", targetId: "plugin_turn" }, "Race ended the first turn"))
      .toEqual({ ok: false, code: "turn_changed" });
    expect(steers).toEqual(["Supplement the second key point"]);
    await publish([{ type: "card", extra: { nativeRun: { phase: "done" } }, elements: [
      { type: "markdown", text: "Run complete" },
      { type: "markdown", text: "One complete answer" },
      { type: "collapsible", open: true, text: "Process", children: [{ type: "markdown", text: "Folded intermediate text" }] },
      { type: "markdown", layout: { textSize: "notation" }, text: "Task footer" },
    ] }], 2, "complete");
    expect(await route({ kind: "inspect" })).toMatchObject({ ok: true, result: { messages: expect.arrayContaining([
      expect.objectContaining({ id: "plugin_reply", text: "One complete answer" }),
    ]) } });
    await bot.botRequest("ack", { messageId: firstMessage });
    expect(await route({ kind: "open", messageId: "plugin_reply" })).toEqual({ ok: true, result: { opened: true } });
    expect(navigation).toEqual(["plugin_reply"]);
    expect(await add({ id: "plugin_summary", kind: "summary", state: "pending" }, "User-confirmed summary only")).toMatchObject({ ok: true });
    const archive = (await hub.store.snapshot("owner", project.id)).messages;
    expect(archive.filter(item => item.authorType === "bot").map(item => item.id)).toEqual(["preparation_ack", "plugin_reply", "plugin_approval"]);
    expect(archive.find(item => item.clientMsgId === "plugin_summary")?.blocks).toEqual([{ type: "text", text: "User-confirmed summary only" }]);
  } finally {
    for (const peer of peers) peer.socket.terminate();
    await hub.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);

test("the turn source requires a native steering target and follows the current Core run", async () => {
  const folder = await mkdtemp(join(tmpdir(), "plugin-source-"));
  try {
    const runtime = createCoreServiceRuntime();
    const conversationId = "plugin_project", key = buildCoreConversationKey(conversationId);
    const enter = (sourceMessageId: string) => runtime.activeRuns.set(key, { abortController: new AbortController(), sourceMessageId });
    enter("first_question");
    let check = async () => false;
    const receive = gatewaySteering({ handleAuthorizedMessage: async () => ({ text: "" }), supportsSteering: () => true,
      steerActiveTurn: async () => true, sessionSteerReady: () => check() }, runtime, {} as GatewayChannel, folder);
    const status = () => receive("steer.status", { conversationId });
    expect(await status()).toMatchObject({ supported: true, targetId: expect.any(String) });
    expect(await status()).not.toHaveProperty("sourceMessageId");
    check = async () => true;
    expect(await status()).toMatchObject({ sourceMessageId: "first_question" });
    check = async () => { enter("second_question"); return true; };
    expect(await status()).not.toHaveProperty("sourceMessageId");
    check = async () => true;
    expect(await status()).toMatchObject({ sourceMessageId: "second_question" });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("long plugin sessions keep their earliest requests, replies and original message links", async () => {
  const conversation = { id: "report", title: "Report", type: "direct", botIds: ["report_bot"] };
  const deliveries: PluginDelivery[] = Array.from({ length: 25 }, (_, index) => ({
    id: `plugin_${index}`, kind: "queue", state: "accepted",
  }));
  const messages = deliveries.flatMap(({ id }, index) => [
    { id: `request_${index}`, clientMsgId: id, authorType: "user", authorId: "owner", status: "complete",
      blocks: [{ type: "text", text: `Question ${index}` }] },
    { id: `reply_${index}`, replyTo: `request_${index}`, authorType: "bot", authorId: "report_bot", status: "complete",
      blocks: [{ type: "text", text: `Answer ${index}` }] },
  ]);
  messages.push({ id: "unrelated", replyTo: "request_from_another_meeting", authorType: "bot", authorId: "report_bot",
    status: "complete", blocks: [{ type: "text", text: "Unrelated answer" }] });
  const host = { host: { id: "hub", registrationId: "registration" }, connection: {
    state: { user: { id: "owner" }, bots: [{ id: "report_bot", name: "Report Bot", engine: "codex", online: true }], avatars: [] },
    cache: { conversation: async () => conversation, messages: async () => messages, outbox: async () => [] },
  } } as unknown as ConnectedHost;
  const binding = pluginBinding(host, conversation as Parameters<typeof pluginBinding>[1])!;
  const inspect = await handlePluginRequest({ id: "read", kind: "inspect", binding, deliveries }, () => [host], () => false);
  expect(inspect).toMatchObject({ ok: true, result: { messages: expect.arrayContaining([
    expect.objectContaining({ id: "request_0", text: "Question 0" }),
    expect.objectContaining({ id: "reply_0", text: "Answer 0" }),
    expect.objectContaining({ id: "reply_24", text: "Answer 24" }),
  ]) } });
  if (!inspect.ok) throw new Error(inspect.code);
  expect((inspect.result as { messages: unknown[] }).messages).toHaveLength(50);
  const opened: string[] = [];
  expect(await handlePluginRequest({ id: "open", kind: "open", binding, messageId: "reply_0" }, () => [host], target => {
    opened.push(target.messageId ?? ""); return true;
  })).toEqual({ ok: true, result: { opened: true } });
  expect(opened).toEqual(["reply_0"]);
});

test("an old supplement with the same words cannot claim a different confirmed turn", async () => {
  const text = "Please also verify the figures";
  const key = "steering-input:report:report_bot";
  let raw = JSON.stringify({ botId: "report_bot", requestId: "plugin_old", targetId: "old_turn", text, settled: true });
  const sent: unknown[] = [];
  const connection = {
    cache: {
      operationRecord: async (name: string) => name === key ? raw : "",
      updateOperationIfMatches: async (name: string, previous: string, next: string) => {
        if (name !== key || previous !== raw) return false;
        raw = next;
        return true;
      },
    },
    http: async (_path: string, request?: RequestInit) => {
      if (request?.method !== "POST") return { supported: true, targetId: "new_turn" };
      const input = JSON.parse(String(request.body));
      sent.push(input);
      return { id: "supplement", conversationId: "report", authorId: "owner", authorType: "user", clientMsgId: input.requestId,
        status: "complete", version: 1, createdAt: Date.now(), blocks: [{ type: "steering", outcome: "accepted",
          botId: "report_bot", targetId: input.targetId }] };
    },
  } as unknown as HubConnection;
  expect(await sendSteering(connection, "report", "report_bot", text, () => true, false, false,
    undefined, "new_turn", undefined, "plugin_new")).toMatchObject({ clientMsgId: "plugin_new" });
  expect(sent).toEqual([{ botId: "report_bot", requestId: "plugin_new", targetId: "new_turn", text }]);
  raw = JSON.stringify({ botId: "report_bot", requestId: "plugin_in_doubt", targetId: "new_turn", text });
  await expect(sendSteering(connection, "report", "report_bot", text, () => true, false, false,
    undefined, "new_turn", undefined, "plugin_duplicate")).rejects.toMatchObject({ reason: "uncertain" });
  expect(sent).toHaveLength(1);
});
