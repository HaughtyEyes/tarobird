import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceActionSchema } from "../src/client-protocol/device-actions.js";
import { ISOLATED_ANSWER_METHOD, type IsolatedAnswerRequest } from "../src/client-protocol/isolated-answer.js";
import { HOST_WEIXIN_CAPABILITY, HOST_WEIXIN_PATH, weixinCommandProofText, weixinCommandSchema, weixinViewSchema, type WeixinCommand, type WeixinView } from "../src/client-protocol/weixin.js";
import type { IsolatedAnswerInput } from "../src/codex/adapter.js";
import { gatewayIsolatedAnswers } from "../src/gateway/isolated-answer.js";
import { GatewayTransport } from "../src/gateway/transport.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { renderWeixinView } from "../src/host-cli/weixin.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { backupHubState, restoreHubState } from "../src/hub/state-backup.js";
import { WEIXIN_STATE_DIR } from "../src/hub/weixin/state.js";
import { FAKE, fakeIlink } from "./helpers/fake-ilink.js";
import { signedDeviceAction } from "./helpers/device-actions.js";
import { deviceFields, enrollTrusted, loginFor, testDevice, type TestDevice } from "./helpers/pairing-invite.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });
async function until(condition: () => boolean | Promise<boolean>, what = "condition") {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) { if (await condition()) return; await delay(5); }
  throw new Error(`Timed out: ${what}`);
}

async function host(prepare?: (stateDir: string) => Promise<unknown>) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tarobird-wx-hub-"))); cleanups.push(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "host"); await mkdir(stateDir, { mode: 0o700 }); await prepare?.(stateDir);
  const ilink = fakeIlink(), warnings: string[] = [];
  const hub = await HubServer.start({ stateDir, onWarning: (code) => warnings.push(code), weixin: { client: ilink.client(), pause: (ms, signal) => delay(Math.min(ms, 5), undefined, { signal }) } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await hub.close(); } }; cleanups.push(close);
  return { root, stateDir, ilink, warnings, hub, close };
}
type Host = Awaited<ReturnType<typeof host>>;

/** A Bot worker as the Hub sees it: the real transport, with a scripted model. */
async function bot(h: Host, id: string, engine: "claude" | "codex", answer: (input: IsolatedAnswerInput) => Promise<string> | string = () => "") {
  const secret = randomBytes(32).toString("base64url"), stateDir = path.join(h.root, `worker-${id}`);
  await mkdir(stateDir); await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine }), { mode: 0o600 });
  await h.hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)", [id, id, hashSecret(secret), engine]);
  const transport = new GatewayTransport({ stateDir, url: `${h.hub.instanceUrl.replace("http", "ws")}/instance`, botId: id, secret, engine });
  const calls: string[] = [], answers = gatewayIsolatedAnswers({ stateDir, botId: id, unavailable: () => false, bridge: { answerIsolated: async (input) => ({ text: await answer(input) }) } });
  transport.onCall = (method, raw, meta) => { calls.push(method); if (method !== ISOLATED_ANSWER_METHOD) throw new Error("unexpected_method"); return answers.answer(raw, meta); };
  const ready = new Promise<void>((resolve) => { transport.onBoot = async () => resolve(); });
  await transport.connect(); await ready; cleanups.push(() => transport.disconnect());
  return { calls };
}

const get = (url: string, token?: string) => fetch(url + HOST_WEIXIN_PATH, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const post = (url: string, token: string, body: unknown) => fetch(url + HOST_WEIXIN_PATH, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const signed = async (h: Host, token: string, device: TestDevice, command: WeixinCommand) => (await signedDeviceAction(h.hub.url, token, device.privateKey, { operation: "weixin-link", target: hashSecret(weixinCommandProofText(command)) })).proof;
async function controller(h: Host) {
  const device = testDevice("desktop_here");
  await h.hub.enrollLocalController(deviceFields(device));
  const { token } = await loginFor(h.hub.auth, device);
  const run = async (command: WeixinCommand) => { const response = await post(h.hub.url, token, { command, proof: await signed(h, token, device, command) }); return { status: response.status, body: await response.json() as any }; };
  const view = async () => weixinViewSchema.parse(await (await get(h.hub.url, token)).json());
  return { device, token, run, view };
}
async function connect(h: Host, c: Awaited<ReturnType<typeof controller>>, botId = "claude_1"): Promise<WeixinView> {
  h.ilink.state.qr.push(h.ilink.confirmed());
  expect((await c.run({ action: "connect", botId, locale: "zh" })).status).toBe(200);
  await until(async () => !!(await c.view()).connecting?.code, "code");
  h.ilink.deliver(h.ilink.message((await c.view()).connecting!.code!));
  await until(async () => (await c.view()).phase === "active", "active");
  await until(() => h.ilink.state.sent.length === 1, "notice"); h.ilink.state.sent.length = 0;
  return c.view();
}

describe("deciding about WeChat", () => {
  it("binds every field of a command to its signature", () => {
    const commands: WeixinCommand[] = [
      { action: "connect", botId: "a", locale: "zh" }, { action: "connect", botId: "a", locale: "zh", requirePin: true }, { action: "connect", botId: "a", locale: "en" }, { action: "connect", botId: "b", locale: "zh" }, { action: "select-bot", botId: "a" },
      { action: "select-folder", folder: "/a" }, { action: "select-folder", folder: null }, { action: "pause" }, { action: "resume" }, { action: "disconnect" },
      { action: "close-request", requestId: "00000000-0000-4000-8000-000000000001", outcome: "opened" }, { action: "close-request", requestId: "00000000-0000-4000-8000-000000000001", outcome: "rejected" },
      { action: "verify", attemptId: "00000000-0000-4000-8000-000000000001", pin: "1" }, { action: "verify", attemptId: "00000000-0000-4000-8000-000000000001", pin: "2" }, { action: "cancel", attemptId: "00000000-0000-4000-8000-000000000001" },
    ];
    expect(new Set(commands.map(weixinCommandProofText)).size).toBe(commands.length);
    expect(weixinCommandSchema.safeParse({ action: "pause", mode: "everything" }).success).toBe(false);
    expect(deviceActionSchema.safeParse({ operation: "weixin-link", target: "a".repeat(64) }).success).toBe(true);
    for (const target of ["", "a".repeat(63), "A".repeat(64), "claude_1"]) expect(deviceActionSchema.safeParse({ operation: "weixin-link", target }).success).toBe(false);
  });

  it("is for an enrolled desktop on this computer with a fresh signature, and for nobody else", async () => {
    const h = await host(); await bot(h, "claude_1", "claude");
    const c = await controller(h), command: WeixinCommand = { action: "connect", botId: "claude_1", locale: "zh" };
    expect((await get(h.hub.url)).status).toBe(401);
    expect((await post(h.hub.url, "none", { command })).status).toBe(401);
    // A paired phone of the same owner can look, but neither decide nor see codes.
    const phone = testDevice("phone"); await enrollTrusted(h.hub.auth, phone);
    const other = await loginFor(h.hub.auth, phone);
    expect(await (await get(h.hub.url, other.token)).json()).toMatchObject({ phase: "off", manageable: false });
    const refused = await post(h.hub.url, other.token, { command, proof: await signed(h, other.token, phone, command) });
    expect([refused.status, await refused.json()]).toEqual([403, { error: "local_controller_required" }]);
    // Nor does anything that came in through a tunnel.
    const tunnel = await post(h.hub.edgeUrl, c.token, { command, proof: await signed(h, c.token, c.device, command) });
    expect(tunnel.status).toBe(403);
    expect((await post(h.hub.url, c.token, { command })).status).toBeGreaterThanOrEqual(400);
    // A signature counts for exactly one command, once.
    const proof = await signed(h, c.token, c.device, { ...command, requirePin: true });
    expect((await post(h.hub.url, c.token, { command, proof })).status).toBeGreaterThanOrEqual(400);
    const good = await signed(h, c.token, c.device, command);
    expect((await post(h.hub.url, c.token, { command, proof: good })).status).toBe(200);
    expect((await post(h.hub.url, c.token, { command: { action: "cancel", attemptId: (await c.view()).connecting!.attemptId }, proof: good })).status).toBeGreaterThanOrEqual(400);
    expect(h.ilink.state.qrCodes).toBe(1);
  });

  it("offers only Claude Bots of this Host that can answer in isolation", async () => {
    const h = await host(); await bot(h, "claude_1", "claude"); await bot(h, "codex_1", "codex");
    await h.hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('claude_off','x','y','claude')");
    const c = await controller(h);
    expect((await c.view()).bots).toEqual([{ id: "claude_1", state: "ready" }, { id: "claude_off", state: "offline" }, { id: "codex_1", state: "engine" }]);
    expect(await c.run({ action: "connect", botId: "codex_1", locale: "zh" })).toEqual({ status: 409, body: { error: "weixin_bot_unavailable" } });
    expect(await c.run({ action: "pause" })).toEqual({ status: 409, body: { error: "weixin_not_linked" } });
  });
});

describe("a message from WeChat", () => {
  it("reaches the model alone and leaves no trace in chats, queue, audit, logs or backups", async () => {
    const h = await host(), seen: IsolatedAnswerInput[] = [];
    const worker = await bot(h, "claude_1", "claude", (input) => { seen.push(input); return (input.input as IsolatedAnswerRequest).message.includes("删") ? '{"type":"outside"}' : "微信私密回答"; });
    const c = await controller(h); await connect(h, c);
    h.ilink.deliver(h.ilink.message("微信私密问题"), h.ilink.message("把微信私密文件删掉"));
    await until(() => h.ilink.state.sent.length === 2, "replies");
    expect(h.ilink.texts()[0]).toBe("微信私密回答");
    expect(seen[0]!.input).toEqual({ message: "微信私密问题", earlier: [], canSave: false });
    // The one way into the Bot; no ordinary message, task or tool request.
    expect(worker.calls.filter((method) => method !== ISOLATED_ANSWER_METHOD)).toEqual([]);
    for (const table of ["messages", "conversations"]) expect(await h.hub.store.db.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 0 });
    expect((await c.view()).requests.map((item) => item.text)).toEqual(["把微信私密文件删掉"]);

    const audit = JSON.stringify(await h.hub.store.db.all("SELECT * FROM audit_log"));
    expect(audit).toContain("weixin.connect");
    const files = async (folder: string) => (await Promise.all((await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && !entry.parentPath.includes(WEIXIN_STATE_DIR)).map((entry) => readFile(path.join(entry.parentPath, entry.name)).catch(() => Buffer.alloc(0))))).map((bytes) => bytes.toString("utf8")).join("\n");
    const stored = await files(h.root);
    for (const secret of ["微信私密", FAKE.token, FAKE.user, FAKE.qr]) { expect(audit, secret).not.toContain(secret); expect(stored, secret).not.toContain(secret); }
    expect(h.warnings.join()).not.toMatch(/fake|微信/);

    await h.close();
    const backup = path.join(h.root, "backup");
    const manifest = await backupHubState(h.stateDir, backup);
    expect(manifest.excluded).toContain(WEIXIN_STATE_DIR);
    expect(await files(backup)).not.toContain(FAKE.token);
    // A restored Host is not linked, whoever restored it.
    await rename(h.stateDir, `${h.stateDir}-before`);
    await restoreHubState(backup, h.stateDir);
    expect(await readdir(h.stateDir)).not.toContain(WEIXIN_STATE_DIR);
  }, 20_000);

  it("keeps the folder out of the audit log and refuses the Host's own data", async () => {
    const h = await host(); await bot(h, "claude_1", "claude");
    const c = await controller(h); await connect(h, c);
    expect(await c.run({ action: "select-folder", folder: h.stateDir })).toEqual({ status: 409, body: { error: "weixin_folder_not_allowed" } });
    expect(await c.run({ action: "select-folder", folder: path.join(h.root, "没有这个") })).toEqual({ status: 409, body: { error: "weixin_folder_unavailable" } });
    expect(await c.view()).not.toHaveProperty("folder");
    expect(JSON.stringify(await h.hub.store.db.all("SELECT * FROM audit_log"))).not.toMatch(/没有这个|tarobird-wx-hub/);
  });
});

describe("the command line", () => {
  it("does the same through the same Host service", async () => {
    const printed: string[] = []; vi.spyOn(console, "log").mockImplementation((value) => { printed.push(String(value)); });
    const h = await host((stateDir) => runHostCli(["init", "--name", "test-host", "--state-dir", stateDir, "--json"]));
    await bot(h, "claude_1", "claude", () => '{"type":"outside"}');
    const closeControl = await startHubControl(h.stateDir, { running: true, pid: process.pid, url: h.hub.url, instanceUrl: h.hub.instanceUrl, publicKey: h.hub.auth.publicKey }, () => {}, { enrollController: (value) => h.hub.enrollLocalController(value) });
    cleanups.push(async () => closeControl());
    const cli = async (...args: string[]) => { await runHostCli(["weixin", ...args, "--state-dir", h.stateDir]); return printed.at(-1)!; };
    const json = async (...args: string[]) => JSON.parse(await cli(...args, "--json")) as WeixinView;
    await runHostCli(["enroll", "--state-dir", h.stateDir, "--json"]);
    expect(await json("status")).toMatchObject({ phase: "off", manageable: true });
    await expect(cli("connect", "--bot", "claude_1")).rejects.toThrow("--yes");
    await expect(cli("connect", "--yes")).rejects.toThrow("--bot");
    await expect(cli("pause", "--bot", "x", "--yes")).rejects.toThrow("不接受");
    expect(h.ilink.state.calls).toEqual([]);

    const shown = await cli("connect", "--bot", "claude_1", "--yes");
    expect(shown).toContain("用手机微信扫描");
    expect(shown).toMatch(/[▀▄█]/);
    h.ilink.state.qr.push(h.ilink.confirmed());
    await until(async () => !!(await json("status")).connecting?.code);
    const { code } = (await json("status")).connecting!;
    const confirmation = await cli("status");
    expect(confirmation).toContain(code!);
    expect(confirmation).toContain("TaroBird");
    expect(confirmation).not.toMatch(/clawbot/i);
    h.ilink.deliver(h.ilink.message(code!));
    await until(async () => (await json("status")).phase === "active");
    h.ilink.deliver(h.ilink.message("帮我删文件"));
    await until(async () => (await json("status")).requests.length === 1);
    const [request] = (await json("status")).requests;
    expect(await cli("status")).toContain(`待确认的请求 ${request!.id}（来自微信，未执行）`);
    expect((await json("reject", request!.id, "--yes")).requests).toEqual([]);
    expect((await json("pause", "--yes")).phase).toBe("paused");
    expect((await json("resume", "--yes")).phase).toBe("active");
    expect((await json("disconnect", "--yes")).phase).toBe("off");
  }, 20_000);

  it("says plainly when the Host is too old", async () => {
    const { runWeixinCommand } = await import("../src/host-cli/weixin.js");
    await expect(runWeixinCommand({ supports: (name: string) => name !== HOST_WEIXIN_CAPABILITY, request: vi.fn(), deviceAction: vi.fn() } as never, "status", undefined)).rejects.toThrow("请先更新目标主机");
    expect(renderWeixinView({ v: 1, phase: "off", manageable: true, requests: [], waiting: 0, bots: [] })).toBe("微信：未连接");
  });
});
