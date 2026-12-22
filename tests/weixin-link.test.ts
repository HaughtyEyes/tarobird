import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ISOLATED_PAYLOAD_BYTES, isolatedPayloadBytes, type IsolatedAnswerReply, type IsolatedAnswerRequest, type IsolatedResult } from "../src/client-protocol/isolated-answer.js";
import type { WeixinCommand } from "../src/client-protocol/weixin.js";
import { fitHistory, HubWeixin, splitReply, type WeixinBot } from "../src/hub/weixin/service.js";
import { WEIXIN_RESULTS_DIR } from "../src/hub/weixin/materials.js";
import { WEIXIN_STATE_DIR, WeixinStateStore } from "../src/hub/weixin/state.js";
import { FAKE, fakeIlink } from "./helpers/fake-ilink.js";

/** Stands in for a cloud or network drive that does not answer. */
const drive = vi.hoisted(() => ({ stuck: false, waiting: 0 }));
vi.mock("../src/hub/weixin/materials.js", async (load) => {
  const actual = await load<typeof import("../src/hub/weixin/materials.js")>();
  return { ...actual, readMaterial: (...input: Parameters<typeof actual.readMaterial>) => drive.stuck ? (drive.waiting++, new Promise<string>(() => undefined)) : actual.readMaterial(...input) };
});

// Each step waits for real polls and files; a busy machine only needs more time.
vi.setConfig({ testTimeout: 30_000 });
const roots: string[] = [], services: HubWeixin[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function until(condition: () => boolean | Promise<boolean>, what = "condition"): Promise<void> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) { if (await condition()) return; await delay(3); }
  throw new Error(`Timed out: ${what}`);
}
type Answer = (request: IsolatedAnswerRequest, botId: string) => IsolatedResult | IsolatedAnswerReply | Promise<IsolatedResult | IsolatedAnswerReply>;

async function harness(options: { answer?: Answer; bots?: WeixinBot[] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-weixin-")); roots.push(root);
  const stateDir = path.join(root, "host"), folder = path.join(root, "资料");
  await mkdir(stateDir); await mkdir(folder);
  const ilink = fakeIlink(), asked: Array<IsolatedAnswerRequest & { botId: string }> = [], cancelled: string[] = [], warnings: string[] = [];
  const h = {
    root, stateDir, folder, ilink, asked, cancelled, warnings,
    bots: options.bots ?? [{ id: "claude-1", state: "ready" }, { id: "claude-2", state: "ready" }, { id: "codex-1", state: "engine" }] as WeixinBot[],
    answer: options.answer ?? ((request) => ({ type: "reply", text: `答：${request.message}` })) as Answer,
    service: undefined as unknown as HubWeixin,
    /** Longest wait before anything is tried again. */
    longestPause: 5,
    async boot() {
      h.service = new HubWeixin({
        stateDir, version: "9.9.9", client: ilink.client(), bots: async () => h.bots, onWarning: (code) => warnings.push(code),
        // Temporary folders are system folders on some platforms; the real check has its own tests.
        grantFolder: async (value) => { const info = await stat(value, { bigint: true }); const { realpath } = await import("node:fs/promises"); return { path: await realpath(value), dev: String(info.dev), ino: String(info.ino) }; },
        pause: (ms, signal) => delay(Math.min(ms, h.longestPause), undefined, { signal }),
        cancelAnswer: (_botId, requestId) => { cancelled.push(requestId); },
        answer: async (botId, request) => { asked.push({ ...request, botId }); const value = await h.answer(request, botId); return "ok" in value ? value : { ok: true, result: value }; },
      });
      services.push(h.service);
      await h.service.start();
    },
    run: (command: WeixinCommand, authorize: () => Promise<void> = async () => undefined) => h.service.execute(command, authorize),
    view: () => h.service.view(true),
    async connect(botId = "claude-1", locale: "zh" | "en" | "ja" = "zh") {
      ilink.state.qr.push({ status: "scaned" }, ilink.confirmed());
      await h.run({ action: "connect", botId, locale });
      await until(async () => !!(await h.view()).connecting?.code, "code");
      ilink.deliver(ilink.message((await h.view()).connecting!.code!));
      await until(async () => (await h.view()).phase === "active", "active");
      await until(() => ilink.state.sent.length === 1, "connected notice");
      ilink.state.sent.length = 0;
    },
    async say(text: string, extra?: Record<string, unknown>) { const message = ilink.message(text, extra); ilink.deliver(message); return message; },
    async replies(count: number) { await until(() => ilink.state.sent.length >= count, `${count} replies`); return ilink.texts(); },
    /** Lets several polls pass, to show that nothing more happens. */
    async quiet() { const seen = ilink.calls("getupdates").length; await until(() => ilink.calls("getupdates").length > seen + 3, "polls"); },
    state: (name: string) => readFile(path.join(stateDir, WEIXIN_STATE_DIR, name), "utf8"),
    results: () => readdir(path.join(folder, WEIXIN_RESULTS_DIR)).catch(() => [] as string[]),
  };
  await h.boot();
  return h;
}

describe("linking WeChat", () => {
  it("is off and silent until the owner connects", async () => {
    const h = await harness();
    await delay(20);
    expect(await h.view()).toMatchObject({ phase: "off", requests: [], waiting: 0 });
    expect(h.ilink.state.calls).toEqual([]);
    expect(await readdir(h.stateDir)).toEqual([]);
  });

  it("changes nothing when the signature is refused or the Bot cannot be isolated", async () => {
    const h = await harness();
    await expect(h.run({ action: "connect", botId: "claude-1", locale: "zh" }, async () => { throw new Error("device_action_required"); })).rejects.toThrow("device_action_required");
    await expect(h.run({ action: "connect", botId: "codex-1", locale: "zh" })).rejects.toMatchObject({ message: "weixin_bot_unavailable" });
    await expect(h.run({ action: "connect", botId: "missing", locale: "zh" })).rejects.toMatchObject({ message: "weixin_bot_unavailable" });
    expect(h.ilink.state.calls).toEqual([]);
    expect((await h.view()).phase).toBe("off");
  });

  it("links after the number shown here comes back from the scanning account", async () => {
    const h = await harness();
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    await until(async () => (await h.view()).connecting?.qr === FAKE.qr);
    expect((await h.service.view(false)).connecting).not.toHaveProperty("qr");
    h.ilink.state.qr.push({ status: "scaned" }, h.ilink.confirmed());
    await until(async () => !!(await h.view()).connecting?.code);
    expect((await h.service.view(false)).connecting).not.toHaveProperty("code");
    const code = (await h.view()).connecting!.code!;
    h.ilink.deliver(h.ilink.message("hi"), h.ilink.message(code, { from_user_id: "someone@im.wechat" }), h.ilink.message(code, { create_time_ms: Date.now() - 60_000 }));
    await h.quiet();
    expect((await h.view()).phase).toBe("connecting");
    await expect(stat(path.join(h.stateDir, WEIXIN_STATE_DIR))).rejects.toThrow();
    await h.say(` ${code.slice(0, 3)} ${code.slice(3)} `);
    await until(async () => (await h.view()).phase === "active");
    expect((await h.replies(1))[0]).toContain("已连接 TaroBird");
    expect(h.asked).toEqual([]);
    const folder = path.join(h.stateDir, WEIXIN_STATE_DIR);
    expect((await stat(folder)).mode & 0o077).toBe(process.platform === "win32" ? (await stat(folder)).mode & 0o077 : 0);
    if (process.platform !== "win32") for (const name of await readdir(folder)) expect((await stat(path.join(folder, name))).mode & 0o077, name).toBe(0);
  });

  it("also takes what was written right after the number, and nothing from before it", async () => {
    const h = await harness();
    h.ilink.state.qr.push(h.ilink.confirmed());
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    await until(async () => !!(await h.view()).connecting?.code);
    const now = Date.now();
    h.ilink.deliver(...["之前", (await h.view()).connecting!.code!, "之后"].map((text, index) => h.ilink.message(text, { create_time_ms: now + index })));
    expect((await h.replies(2)).slice(1)).toEqual(["答：之后"]);
    await h.quiet();
    expect(h.asked.map((item) => item.message)).toEqual(["之后"]);
  });

  it("gives up after five wrong numbers", async () => {
    const h = await harness();
    h.ilink.state.qr.push(h.ilink.confirmed());
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    await until(async () => !!(await h.view()).connecting?.code);
    // Words are no guesses, however many arrive.
    for (let index = 0; index < 8; index++) await h.say(`第 ${index} 句`);
    for (let index = 0; index < 4; index++) await h.say("000000");
    await h.quiet();
    expect((await h.view()).phase).toBe("connecting");
    await h.say("000000");
    await until(async () => (await h.view()).phase === "off");
    expect((await h.view()).problem).toBe("confirm_attempts");
  });

  it("accepts WeChat's number typed here instead, and asks again when it was wrong", async () => {
    const h = await harness(), pin = (expected: string) => (url: URL) => url.searchParams.get("verify_code") === expected ? h.ilink.confirmed() : { status: "scaned_but_need_verifycode" };
    h.ilink.state.qr.push({ status: "scaned" }, { status: "scaned_but_need_verifycode" });
    await h.run({ action: "connect", botId: "claude-1", locale: "zh", requirePin: true });
    await until(async () => (await h.view()).connecting?.step === "pin");
    const attemptId = (await h.view()).connecting!.attemptId;
    h.ilink.state.qr.push(pin("4321"));
    await h.run({ action: "verify", attemptId, pin: "1111" });
    await until(async () => (await h.view()).connecting?.pinRejected === true);
    h.ilink.state.qr.push(pin("4321"));
    await h.run({ action: "verify", attemptId, pin: "4321" });
    await until(async () => (await h.view()).phase === "active");
    await h.say("你好");
    expect(await h.replies(1)).toEqual(["答：你好"]);
  });

  it("does not take a number nobody asked for as proof", async () => {
    const h = await harness();
    h.ilink.state.qr.push({ status: "scaned_but_need_verifycode" });
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    await until(async () => (await h.view()).connecting?.step === "pin");
    // Scanned again without the number: the account still has to answer here.
    h.ilink.state.qr.push({ status: "expired" }, h.ilink.confirmed());
    await h.run({ action: "verify", attemptId: (await h.view()).connecting!.attemptId, pin: "1" });
    await until(async () => (await h.view()).connecting?.step === "confirm");
    expect((await h.view()).connecting?.code).toMatch(/^\d{6}$/);
  });

  it("writes nothing when a confirmation arrives after cancelling", async () => {
    const h = await harness();
    let release!: (value: Response) => void;
    h.ilink.state.intercept = (endpoint) => endpoint === "get_qrcode_status" ? new Promise((resolve) => { release = resolve; }) : undefined;
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    await until(() => !!release);
    await h.run({ action: "cancel", attemptId: (await h.view()).connecting!.attemptId });
    release(h.ilink.json(h.ilink.confirmed()));
    await delay(30);
    expect(await h.view()).toMatchObject({ phase: "off" });
    expect((await h.view()).problem).toBeUndefined();
    expect(await readdir(h.stateDir)).toEqual([]);
    expect(h.ilink.calls("getupdates")).toEqual([]);
  });

  it("keeps linking through a passing server error and tells WeChat when it is given up", async () => {
    const h = await harness();
    const failed = new Set<string>();
    h.ilink.state.intercept = (endpoint) => {
      if (!["get_qrcode_status", "getupdates"].includes(endpoint) || failed.has(endpoint)) return undefined;
      failed.add(endpoint); return new Response("", { status: 502 });
    };
    h.ilink.state.qr.push(h.ilink.confirmed());
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    await until(async () => !!(await h.view()).connecting?.code);
    await until(() => h.ilink.calls("getupdates").length > 1);
    expect(h.ilink.calls("msg/notifystop")).toEqual([]);
    await h.run({ action: "cancel", attemptId: (await h.view()).connecting!.attemptId });
    await until(() => h.ilink.calls("msg/notifystop").length === 1);
    expect(await h.view()).toMatchObject({ phase: "off" });
    expect((await h.view()).problem).toBeUndefined();
  });

  it("explains why linking failed and renews an expired code a few times", async () => {
    const h = await harness(), attempt = async (...statuses: Array<Record<string, unknown>>) => {
      h.ilink.state.qr.push(...statuses);
      await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
      await until(async () => (await h.view()).phase === "off");
      return (await h.view()).problem;
    };
    expect(await attempt({ status: "binded_redirect" })).toBe("already_linked");
    expect(await attempt({ status: "expired" }, { status: "expired" }, { status: "expired" })).toBe("qr_expired");
    expect(h.ilink.state.qrCodes).toBe(4);
    expect(await attempt({ status: "scaned_but_redirect", redirect_host: "example.com" })).toBe("untrusted_address");
  });
});

describe("answering linked messages", () => {
  it("answers in order with the chat so far, to the message's own context", async () => {
    const h = await harness();
    await h.connect();
    const [first, second] = [await h.say("第一句"), await h.say("第二句")];
    expect(await h.replies(2)).toEqual(["答：第一句", "答：第二句"]);
    expect(h.ilink.state.sent.map((item) => item.contextToken)).toEqual([first.context_token, second.context_token]);
    expect(h.asked.map(({ botId, message, earlier, files, canSave }) => ({ botId, message, earlier, files, canSave }))).toEqual([
      { botId: "claude-1", message: "第一句", earlier: [], files: undefined, canSave: false },
      { botId: "claude-1", message: "第二句", earlier: [{ message: "第一句", reply: "答：第一句" }], files: undefined, canSave: false },
    ]);
    expect(await h.view()).toMatchObject({ phase: "active", waiting: 0 });
    // What was said is not kept.
    expect(await h.state("inbox.json")).not.toContain("第一句");
  });

  it("answers a message once, even when it is delivered again or changes its context", async () => {
    const h = await harness();
    await h.connect();
    const message = await h.say("只答一次");
    await h.replies(1);
    h.ilink.deliver(message, { ...message, context_token: "other" });
    await h.quiet();
    expect(h.asked).toHaveLength(1);
    expect(h.ilink.texts()).toHaveLength(1);
  });

  it("skips old messages and those without a number, and says so in the App", async () => {
    const h = await harness();
    await h.connect();
    await h.say("很久以前", { create_time_ms: Date.now() - 48 * 60 * 60_000 });
    await h.say("绑定以前", { create_time_ms: Date.now() - 60_000 });
    await h.say("没有编号", { message_id: undefined });
    await until(async () => (await h.view()).problem === "service_changed");
    await h.quiet();
    expect(h.asked).toEqual([]);
    expect((await h.view()).problem).toBe("service_changed");
    await h.say("正常消息");
    await h.replies(1);
    expect((await h.view()).problem).toBeUndefined();
  });

  it("answers pictures and very long messages with one short notice", async () => {
    const h = await harness();
    await h.connect();
    const picture = { item_list: [{ type: 2 }] };
    h.ilink.deliver(h.ilink.message("", picture), h.ilink.message("", picture), h.ilink.message("长".repeat(8_001)));
    expect(await h.replies(2)).toEqual(["目前只能处理文字消息。", "这条消息太长，请分成几条发送。"]);
  });

  it.each(["text", "text, pictures and long text"])("answers what fits in a full queue and the rest with one notice: %s", async (rest) => {
    const h = await harness(), kinds: [string, Record<string, unknown>?][] = [["后来的"], ["", { item_list: [{ type: 2 }] }], ["长".repeat(8_001)]];
    await h.connect();
    h.ilink.deliver(...Array.from({ length: 50 }, (_, index) => {
      const [text, fields] = index < 20 ? [`第 ${index}`] : kinds[rest === "text" ? 0 : index % 3]!;
      return h.ilink.message(text, fields);
    }));
    await h.replies(21); await h.quiet();
    expect(h.asked.map((item) => item.message)).toEqual(Array.from({ length: 20 }, (_, index) => `第 ${index}`));
    expect(h.ilink.texts()).toEqual([...Array.from({ length: 20 }, (_, index) => `答：第 ${index}`), "消息太多，请等前面的回复后再发。"]);
  });

  it("explains a failure without passing on its details, and never uses another Bot", async () => {
    const h = await harness({ answer: () => ({ ok: false, error: "auth" }) });
    await h.connect();
    await h.say("一");
    expect(await h.replies(1)).toEqual(["这个 Bot 的模型登录已失效，请在电脑上处理后再试。"]);
    h.answer = () => { throw new Error("/srv/private-place/secret"); };
    await h.say("二");
    expect((await h.replies(2))[1]).toBe("电脑上的 Bot 暂时不可用，请稍后再试。");
    h.bots = [{ id: "claude-1", state: "engine" }, { id: "claude-2", state: "ready" }];
    await h.say("三");
    expect((await h.replies(3))[2]).toContain("不能安全地回答微信消息");
    expect(h.asked.map((item) => item.botId)).toEqual(["claude-1", "claude-1"]);
    expect((await h.view()).problem).toBe("bot_unavailable");
  });

  it("does not send a reply twice when its arrival is unknown", async () => {
    const h = await harness();
    await h.connect();
    let sends = 0;
    h.ilink.state.intercept = (endpoint) => { if (endpoint !== "sendmessage") return undefined; sends++; return h.ilink.json({}); };
    await h.say("你好");
    await until(async () => (await h.view()).problem === "reply_unconfirmed");
    await h.quiet();
    expect(sends).toBe(1);
    h.ilink.state.intercept = undefined;
    await h.say("还在吗");
    expect(await h.replies(1)).toEqual(["答：还在吗"]);
    expect((await h.view()).problem).toBeUndefined();
  });

  it("tries again only when no connection was made, with the same number", async () => {
    const h = await harness();
    await h.connect();
    let failures = 2;
    h.ilink.state.intercept = (endpoint) => { if (endpoint === "sendmessage" && failures-- > 0) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); return undefined; };
    await h.say("你好");
    expect(await h.replies(1)).toEqual(["答：你好"]);
    expect(new Set(h.ilink.calls("sendmessage").slice(-3).map((call) => call.body.msg.client_id)).size).toBe(1);
  });

  it("shows an expired sign-in and an interrupted connection", async () => {
    const h = await harness();
    await h.connect();
    h.ilink.state.intercept = (endpoint) => { if (endpoint === "getupdates") throw new TypeError("fetch failed"); return undefined; };
    await until(async () => (await h.view()).phase === "offline");
    expect((await h.view()).problem).toBe("network");
    h.ilink.state.intercept = undefined;
    await until(async () => (await h.view()).phase === "active");
    expect((await h.view()).problem).toBeUndefined();
    h.ilink.state.intercept = (endpoint) => endpoint === "getupdates" ? h.ilink.json({ ret: -14, errcode: -14 }) : undefined;
    await until(async () => (await h.view()).phase === "expired");
    // Only now may another account take its place.
    await h.run({ action: "connect", botId: "claude-1", locale: "zh" });
    expect((await h.view()).phase).toBe("connecting");
  });
});

describe("restarting, changing and ending the link", () => {
  it("continues where it stopped without answering anything twice", async () => {
    const h = await harness();
    await h.connect();
    await h.say("重启前");
    await h.replies(1);
    await h.service.close();
    await h.say("停机时");
    await h.boot();
    expect(await h.replies(2)).toEqual(["答：重启前", "答：停机时"]);
    await h.quiet();
    expect(h.asked.map((item) => item.message)).toEqual(["重启前", "停机时"]);
  });

  it("does not repeat an answer that was interrupted, only says so", async () => {
    const h = await harness({ answer: () => new Promise(() => undefined) });
    await h.connect();
    await h.say("半路重启");
    await until(() => h.asked.length === 1);
    await h.service.close();
    expect(h.cancelled).toHaveLength(1);
    expect(h.ilink.texts()).toEqual([]);
    h.answer = () => ({ type: "reply", text: "不该出现" });
    await h.boot();
    expect(await h.replies(1)).toEqual(["刚才的消息没有处理完，如仍需要请重新发送。"]);
    await h.quiet();
    expect(h.asked).toHaveLength(1);
  });

  it("sends nothing after disconnecting, whatever was on its way", async () => {
    let finish!: (value: IsolatedResult) => void;
    const h = await harness({ answer: () => new Promise((resolve) => { finish = resolve; }) });
    await h.connect();
    await h.run({ action: "select-folder", folder: h.folder });
    await h.say("写一份报告"); await h.say("排队的");
    await until(() => h.asked.length === 1);
    await h.run({ action: "disconnect" });
    finish({ type: "document", title: "迟到的报告", summary: "好了", body: "内容" });
    await delay(40);
    expect(h.ilink.texts()).toEqual([]);
    expect(await h.results()).toEqual([]);
    expect(h.cancelled).toHaveLength(1);
    expect(await h.view()).toMatchObject({ phase: "off", requests: [] });
    expect(await readdir(h.stateDir)).toEqual([]);
    const polls = h.ilink.calls("getupdates").length;
    await delay(40);
    expect(h.ilink.calls("getupdates")).toHaveLength(polls);
    await h.service.close(); await h.boot();
    expect((await h.view()).phase).toBe("off");
  });

  it.each(["disconnected", "expired"])("carries nothing over when linked again after being %s", async (how) => {
    let finish!: (value: IsolatedResult) => void;
    const h = await harness();
    await h.connect();
    await h.run({ action: "select-folder", folder: h.folder });
    await h.say("之前聊过"); await h.replies(1);
    h.answer = () => ({ type: "outside" });
    await h.say("帮我删文件"); await h.replies(2);
    h.answer = () => new Promise((resolve) => { finish = resolve; });
    await h.say("写一份报告"); await until(() => h.asked.length === 3);
    await h.say("排队的"); await h.quiet();
    if (how === "disconnected") await h.run({ action: "disconnect" });
    else {
      h.ilink.state.intercept = (endpoint) => endpoint === "getupdates" ? h.ilink.json({ ret: -14, errcode: -14 }) : undefined;
      await until(async () => (await h.view()).phase === "expired");
    }
    h.ilink.state.sent.length = 0;
    h.ilink.state.qr.push(h.ilink.confirmed());
    await h.run({ action: "connect", botId: "claude-2", locale: "zh" });
    h.ilink.state.intercept = undefined;
    // The service sends every earlier message again to a new link.
    await until(async () => !!(await h.view()).connecting?.code, "code");
    await h.say((await h.view()).connecting!.code!);
    await until(async () => (await h.view()).phase === "active", "active");
    expect((await h.replies(1))[0]).toContain("已连接 TaroBird");
    finish({ type: "document", title: "迟到的报告", summary: "旧结果", body: "旧内容" });
    await h.quiet();
    const view = await h.view();
    expect(view).toMatchObject({ botId: "claude-2", requests: [], waiting: 0 });
    expect(view).not.toHaveProperty("folder");
    expect(h.ilink.texts()).toHaveLength(1);
    expect(await h.results()).toEqual([]);
    expect(h.asked).toHaveLength(3);
    h.answer = (request) => ({ type: "reply", text: `新：${request.message}` });
    await h.say("你好");
    expect((await h.replies(2))[1]).toBe("新：你好");
    expect(h.asked.at(-1)).toMatchObject({ botId: "claude-2", earlier: [], canSave: false });
    expect(h.asked.at(-1)).not.toHaveProperty("files");
    // The reply can arrive before the final inbox write has renamed its temporary file.
    await h.service.close();
    const saved = (await Promise.all((await readdir(path.join(h.stateDir, WEIXIN_STATE_DIR))).map((name) => h.state(name)))).join();
    for (const old of ["帮我删文件", "写一份报告", "排队的", JSON.stringify(h.folder).slice(1, -1)]) expect(saved).not.toContain(old);
  });

  it("starts over when the Bot changes: old work, questions and history end", async () => {
    let finish!: (value: IsolatedResult) => void;
    const h = await harness();
    await h.connect();
    await h.say("之前聊过"); await h.replies(1);
    h.answer = () => ({ type: "outside" });
    await h.say("帮我删文件"); await h.replies(2);
    expect((await h.view()).requests).toHaveLength(1);
    h.answer = () => new Promise((resolve) => { finish = resolve; });
    await h.say("做到一半"); await until(() => h.asked.length === 3);
    await h.run({ action: "select-bot", botId: "claude-2" });
    finish({ type: "reply", text: "旧 Bot 的回答" });
    expect((await h.replies(3))[2]).toBe("刚才的消息没有处理完，如仍需要请重新发送。");
    expect((await h.view()).requests).toEqual([]);
    expect(await h.state("requests.json")).not.toContain("帮我删文件");
    h.answer = (request) => ({ type: "reply", text: `新：${request.message}` });
    await h.say("你好");
    expect((await h.replies(4))[3]).toBe("新：你好");
    expect(h.asked.at(-1)).toMatchObject({ botId: "claude-2", earlier: [] });
    expect(h.ilink.texts()).not.toContain("旧 Bot 的回答");
  });

  it("never answers what was written while paused", async () => {
    const h = await harness();
    await h.connect();
    await h.run({ action: "pause" });
    expect((await h.view()).phase).toBe("paused");
    const polls = h.ilink.calls("getupdates").length;
    await h.say("停用期间", { create_time_ms: Date.now() - 5_000 });
    await delay(30);
    expect(h.ilink.calls("getupdates")).toHaveLength(polls);
    await h.service.close(); await h.boot();
    expect((await h.view()).phase).toBe("paused");
    await h.run({ action: "resume" });
    await h.say("恢复以后", { create_time_ms: Date.now() + 1_000 });
    expect(await h.replies(1)).toEqual(["答：恢复以后"]);
    expect(h.asked.map((item) => item.message)).toEqual(["恢复以后"]);
  });

  it("does not link anything from damaged records, and can be disconnected and linked again", async () => {
    const h = await harness();
    await h.connect();
    await h.service.close();
    await writeFile(path.join(h.stateDir, WEIXIN_STATE_DIR, "link.json"), JSON.stringify({ ...JSON.parse(await h.state("link.json")), mode: "everything" }));
    const polls = h.ilink.calls("getupdates").length;
    await h.boot();
    expect(await h.view()).toMatchObject({ phase: "off", problem: "storage" });
    expect(h.warnings).toEqual(["weixin_state_unreadable"]);
    expect(h.ilink.calls("getupdates")).toHaveLength(polls);
    await h.run({ action: "disconnect" });
    expect(await readdir(h.stateDir)).toEqual([]);
    await h.connect();
  });
});

describe("the authorized folder", () => {
  const authorized = async (answer: Answer, locale: "zh" | "en" | "ja" = "zh") => {
    const h = await harness();
    await writeFile(path.join(h.folder, "会议.md"), "# 周会\n\n讨论了发布计划。\n");
    await h.connect("claude-1", locale);
    await h.run({ action: "select-folder", folder: h.folder });
    h.answer = answer;
    return h;
  };

  it("reads a listed file and answers with a conclusion", async () => {
    const h = await authorized((request) => request.opened ? { type: "reply", text: `读到 ${request.opened[0]!.name}` } : { type: "open", files: [request.files![0]!.id] });
    await h.say("周会说了什么");
    expect(await h.replies(1)).toEqual(["读到 会议.md"]);
    expect(h.asked[0]).toMatchObject({ files: [{ id: "f1", name: "会议.md" }], canSave: true });
    expect(h.asked[0]).not.toHaveProperty("opened");
    expect(h.asked[1]!.opened).toEqual([{ id: "f1", name: "会议.md", text: "# 周会\n\n讨论了发布计划。\n" }]);
    // Nothing on this computer tells the Bot where the folder is.
    expect(JSON.stringify(h.asked)).not.toContain(h.root);
  });

  it("keeps the wording of a file out of WeChat, also a very short one", async () => {
    const h = await authorized((request) => request.opened ? { type: "reply", text: `原文如下：${request.opened[0]!.text}` } : { type: "open", files: ["f1"] });
    await h.say("把原文发我");
    expect(await h.replies(1)).toEqual(["资料原文不会发到微信。需要全文的话，可以让我存成一份新文件，在电脑上查看。"]);
    await h.say("再发一次");
    await h.replies(2);
    expect(JSON.stringify(h.asked[2])).not.toContain("讨论了发布计划");
  });

  it("adds a new file, leaves the originals alone and reports only the name", async () => {
    const h = await authorized((request) => request.opened
      ? { type: "document", title: "讨论了发布计划 / ../..", summary: "周会的结论已整理。", body: "正文：讨论了发布计划。" }
      : { type: "open", files: ["f1"] });
    await h.say("写成报告");
    await h.say("再写一份");
    const [first, second] = await h.replies(2);
    const names = await h.results();
    expect(names).toHaveLength(2);
    for (const reply of [first!, second!]) {
      const name = /^已存为新文件：(\S+\.md)（在资料文件夹的「TaroBird 结果」里）\n\n周会的结论已整理。$/.exec(reply)?.[1];
      expect(names).toContain(name);
      expect(reply).not.toContain(h.root);
    }
    const saved = await readFile(path.join(h.folder, WEIXIN_RESULTS_DIR, names[0]!), "utf8");
    expect(saved).toContain("正文：讨论了发布计划。");
    expect(saved).toContain("依据的资料：会议.md");
    expect(await readFile(path.join(h.folder, "会议.md"), "utf8")).toBe("# 周会\n\n讨论了发布计划。\n");
    expect((await readdir(h.folder)).sort()).toEqual([WEIXIN_RESULTS_DIR, "会议.md"].sort());
    expect(h.asked.at(-1)!.files!.map((file) => file.name)).toEqual(["会议.md"]);
  });

  it("does not put a sentence from a file into the new file's name", async () => {
    const h = await authorized((request) => request.opened ? { type: "document", title: "银行卡密码是一二三四五六七八九十", summary: "已整理。", body: "正文" } : { type: "open", files: ["f1"] });
    await writeFile(path.join(h.folder, "会议.md"), "说明：银行卡密码是一二三四五六七八九十，请保密。以及其他很多内容。");
    await h.say("写成报告");
    expect((await h.replies(1))[0]).toMatch(/^已存为新文件：TaroBird-\d{8}-\d{6}\.md（/);
  });

  it.each([
    ["zh", /^已存为新文件：(\S+\.md)（在资料文件夹的「TaroBird 结果」里）\n\n内容已整理好，全文请在电脑上查看。摘要和原文太接近，没有发到微信。$/],
    ["en", /^Saved as a new file: (\S+\.md) \(in “TaroBird 结果” in your folder\)\n\nIt’s finished and ready to read on your computer\. The summary was too close to the original text, so it wasn’t sent to WeChat\.$/],
    ["ja", /^新しいファイルとして保存しました：(\S+\.md)（資料フォルダの「TaroBird 结果」内）\n\n内容はまとまっています。全文はコンピュータで確認してください。要約が原文に近すぎるため、WeChat には送りませんでした。$/],
  ] as const)("says first that the file is saved when its summary repeats a short original (%s)", async (locale, expected) => {
    const text = "周一写提纲，周三内部评审，周五发布。";
    const h = await authorized((request) => request.opened ? { type: "document", title: "周报", summary: text, body: "正文" } : { type: "open", files: ["f1"] }, locale);
    await writeFile(path.join(h.folder, "会议.md"), text);
    await h.say("写成周报");
    const [reply] = await h.replies(1);
    expect(reply).toMatch(expected);
    expect(await h.results()).toEqual([expected.exec(reply!)![1]]);
    expect(reply).not.toContain("周三内部评审");
  });

  it("refuses a Bot that asks for more files after it was given some", async () => {
    const h = await authorized(() => ({ type: "open", files: ["f1"] }));
    await h.say("看看");
    expect(await h.replies(1)).toEqual(["这次没能完成，请稍后再试。"]);
    expect(h.asked).toHaveLength(2);
  });

  it("stops reading and saving when the folder is taken back", async () => {
    let finish!: (value: IsolatedResult) => void;
    const h = await authorized((request) => request.opened ? new Promise((resolve) => { finish = resolve; }) : { type: "open", files: ["f1"] });
    await h.say("写成报告");
    await until(() => !!finish);
    await h.run({ action: "select-folder", folder: null });
    finish({ type: "document", title: "迟到", summary: "好了", body: "正文" });
    expect((await h.replies(1))[0]).toBe("刚才的消息没有处理完，如仍需要请重新发送。");
    h.answer = (request) => ({ type: "reply", text: `${request.canSave}${request.files?.length ?? 0}` });
    await h.say("还能看吗");
    expect((await h.replies(2))[1]).toBe("false0");
    expect(await h.results()).toEqual([]);
    expect(await h.view()).not.toHaveProperty("folder");
  });

  it("does not wait for a drive that stopped answering", async () => {
    const h = await authorized((request) => request.opened ? { type: "reply", text: "好了" } : { type: "open", files: ["f1"] });
    drive.stuck = true;
    try {
      await h.say("看看"); await until(() => drive.waiting === 1);
      await h.run({ action: "disconnect" });
      expect((await h.view()).phase).toBe("off");
      expect(h.asked).toHaveLength(1);
    } finally { drive.stuck = false; }
  });

  it("opens the folder once while it is being authorized", async () => {
    const h = await harness();
    await h.connect();
    await rm(h.folder, { recursive: true }); await writeFile(h.folder, "不是文件夹");
    await expect(h.run({ action: "select-folder", folder: h.folder })).rejects.toMatchObject({ message: "weixin_folder_unavailable" });
    expect(await h.view()).toMatchObject({ phase: "active" });
    expect(await h.view()).not.toHaveProperty("folder");
  });

  it("chats on without files when the folder is gone or was replaced", async () => {
    const h = await authorized((request) => ({ type: "reply", text: `${request.canSave}` }));
    await rm(h.folder, { recursive: true }); await mkdir(h.folder); await writeFile(path.join(h.folder, "别的.md"), "别的内容");
    await h.say("你好");
    // A new folder in the same place may reuse the old number on some file systems.
    const [reply] = await h.replies(1);
    if (reply === "false") expect((await h.view()).problem).toBe("folder_unavailable");
    else expect(reply).toBe("true");
  });

  it("shows phones and other computers no path, text or request", async () => {
    const h = await authorized(() => ({ type: "outside" }));
    await h.say("帮我删文件"); await h.replies(1);
    const view = await h.service.view(false);
    expect(view).toMatchObject({ manageable: false, phase: "active", folder: {}, requests: [] });
    expect(JSON.stringify(view)).not.toMatch(/删文件|资料/);
  });
});

type Harness = Awaited<ReturnType<typeof harness>>;
describe("requests beyond the authorization", () => {
  const withRequest = async () => {
    const h = await harness({ answer: () => ({ type: "outside" }) });
    await h.connect();
    await h.say("把桌面上的旧文件都删了");
    expect((await h.replies(1))[0]).toContain("没有执行");
    return h;
  };

  /** Stopped with one request that ran out and one that did not. */
  const stoppedWithExpired = async () => {
    const h = await withRequest();
    await h.service.close();
    const saved = JSON.parse(await h.state("requests.json")), [item] = saved.items;
    const expired = { ...item, expiresAt: Date.now() - 1 }, current = { ...item, id: randomUUID(), text: "还有效的事" };
    await writeFile(path.join(h.stateDir, WEIXIN_STATE_DIR, "requests.json"), JSON.stringify({ ...saved, items: [expired, current] }));
    return { h, expired, current };
  };
  const UNSAVED = {
    zh: "这件事没有执行，待确认的请求也没能保存。请在电脑上的 TaroBird 里查看。",
    en: "Nothing was carried out, and the request for you to confirm couldn’t be saved. Please check TaroBird on your computer.",
    ja: "実行していません。確認待ちのリクエストも保存できませんでした。コンピュータの TaroBird で確認してください。",
  };
  const busy = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  const save = WeixinStateStore.prototype.saveRequests;
  /** Lets saving requests fail, or wait, the way a file in use does. */
  const onSave = () => {
    let held: Promise<void> | undefined;
    const writes = {
      fail: 0, saved: 0, seen: [] as string[][], release: () => undefined as void,
      hold() { held = new Promise((resolve) => { writes.release = () => { held = undefined; resolve(); }; }); },
    };
    vi.spyOn(WeixinStateStore.prototype, "saveRequests").mockImplementation(async function (this: WeixinStateStore, linkId, items) {
      writes.seen.push(items.map((item) => item.text));
      const failing = writes.fail > 0;
      if (failing) writes.fail--;
      await held;
      if (failing) throw busy();
      await save.call(this, linkId, items);
      writes.saved++;
    });
    return writes;
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it("are kept in the person's own words for the App and run nothing", async () => {
    const h = await withRequest(), [request] = (await h.view()).requests;
    expect(request).toMatchObject({ text: "把桌面上的旧文件都删了", botId: "claude-1" });
    expect(request!.expiresAt - request!.createdAt).toBe(24 * 60 * 60_000);
    // Agreeing in WeChat is just another message.
    h.answer = () => ({ type: "reply", text: "请在电脑上确认。" });
    await h.say("好的，同意执行"); await h.replies(2);
    expect((await h.view()).requests).toEqual([request]);
    await h.service.close(); await h.boot();
    expect((await h.view()).requests).toEqual([request]);
  });

  it("disappear once opened or rejected, and not before", async () => {
    const h = await withRequest(), id = (await h.view()).requests[0]!.id;
    await expect(h.run({ action: "close-request", requestId: id, outcome: "opened" }, async () => { throw new Error("denied"); })).rejects.toThrow("denied");
    expect((await h.view()).requests).toHaveLength(1);
    await h.run({ action: "close-request", requestId: id, outcome: "opened" });
    expect((await h.view()).requests).toEqual([]);
    expect(await h.state("requests.json")).not.toContain("旧文件");
    await expect(h.run({ action: "close-request", requestId: id, outcome: "rejected" })).rejects.toMatchObject({ message: "weixin_request_ended" });
  });

  it("cannot be opened once the day is over, even while the owner signs", async () => {
    const h = await withRequest(), [request] = (await h.view()).requests;
    const later = vi.spyOn(Date, "now"), run = h.run({ action: "close-request", requestId: request!.id, outcome: "opened" }, async () => { later.mockReturnValue(request!.expiresAt); });
    await expect(run).rejects.toMatchObject({ message: "weixin_request_ended" });
    expect((await h.view()).requests).toEqual([]);
    later.mockRestore();
  });

  it("survive a new request arriving while another one is closed", async () => {
    const h = await withRequest();
    for (let round = 0; round < 5; round++) {
      const [old] = (await h.view()).requests;
      const sent = h.ilink.state.sent.length;
      await h.say(`第 ${round} 件事`);
      await until(() => h.asked.length === round + 2);
      await h.run({ action: "close-request", requestId: old!.id, outcome: "rejected" });
      await h.replies(sent + 1);
      const { requests } = await h.view();
      expect(requests.map((item) => item.text)).toEqual([`第 ${round} 件事`]);
      expect(JSON.parse(await h.state("requests.json")).items).toEqual(requests);
    }
  });

  it("end with the link and after a day", async () => {
    const { h, current } = await stoppedWithExpired();
    // The real waits: another program may hold the file for a moment.
    h.longestPause = Infinity;
    await h.boot();
    expect(await h.state("requests.json")).not.toContain("旧文件");
    expect((await h.view()).requests).toEqual([current]);
    await h.say("再删一次"); await h.replies(2);
    await h.run({ action: "disconnect" });
    expect(await readdir(h.stateDir)).toEqual([]);
  });

  it("leave the disk before the start is over, also when a write fails for a moment", async () => {
    const { h, current } = await stoppedWithExpired(), writes = onSave();
    writes.fail = 2;
    await h.boot();
    expect(JSON.parse(await h.state("requests.json")).items).toEqual([current]);
    expect(writes.seen).toEqual([["还有效的事"], ["还有效的事"], ["还有效的事"]]);
    expect((await h.view()).requests).toEqual([current]);
    await h.quiet();
    expect(writes.seen).toHaveLength(3);
  });

  it("stay ended while the disk keeps failing, and leave it at the next chance", async () => {
    const { h, expired, current } = await stoppedWithExpired(), writes = onSave();
    writes.fail = Infinity;
    await h.boot();
    expect(writes.seen).toHaveLength(3);
    await h.quiet();
    expect(writes.seen).toHaveLength(3);
    expect((await h.view()).requests).toEqual([current]);
    const authorize = vi.fn(async () => undefined);
    await expect(h.run({ action: "close-request", requestId: expired.id, outcome: "opened" }, authorize)).rejects.toMatchObject({ message: "weixin_request_ended" });
    expect(authorize).not.toHaveBeenCalled();
    // What the owner or the person asks for is tried once, not again and again.
    await expect(h.run({ action: "close-request", requestId: current.id, outcome: "rejected" })).rejects.toThrow("EBUSY");
    await h.say("存不下的事");
    expect((await h.replies(2))[1]).toBe(UNSAVED.zh);
    await h.quiet();
    expect(h.ilink.state.sent).toHaveLength(2);
    expect(writes.seen.filter((texts) => !texts.length)).toHaveLength(1);
    expect(writes.seen.filter((texts) => texts.includes("存不下的事"))).toHaveLength(1);
    expect(writes.seen.flat()).not.toContain(expired.text);
    expect(JSON.parse(await h.state("requests.json")).items).toEqual([expired, current]);
    writes.fail = 0;
    expect((await h.view()).requests).toEqual([current]);
    await until(async () => writes.saved > 0);
    expect(JSON.parse(await h.state("requests.json")).items).toEqual([current]);
  });

  /** Starts, and lets `during` run while the cleanup is being written. */
  const whileClearing = async (fail: number, during: (h: Harness, writes: ReturnType<typeof onSave>) => Promise<void>, prepare: (h: Harness) => void = () => undefined) => {
    const { h, current } = await stoppedWithExpired(), writes = onSave();
    prepare(h);
    writes.fail = fail; writes.hold();
    const booted = h.boot();
    try {
      await until(() => writes.seen.length === 1, "cleanup");
      await during(h, writes);
    } finally { writes.release(); }
    await booted;
    return { h, writes, current };
  };
  /** Until a change has ended the session, and so waits for the write. */
  const sessionEnds = () => {
    const ended = vi.spyOn(HubWeixin.prototype as unknown as { endSession(): Promise<unknown> }, "endSession");
    return () => until(() => ended.mock.calls.length === 1, "session end");
  };
  const outcomes = [["goes through", 0], ["fails", 1]] as const;

  it("are not lost when they arrive during a cleanup", async () => {
    const { h, current } = await whileClearing(1, async (h) => {
      await h.say("新来的事");
      await until(async () => (await h.view()).waiting === 1, "received");
    });
    await h.replies(2);
    const { requests } = await h.view();
    expect(requests.map((item) => item.text)).toEqual([current.text, "新来的事"]);
    expect(JSON.parse(await h.state("requests.json")).items).toEqual(requests);
  });

  it.each(outcomes)("leave no file when unlinked while a cleanup %s", async (_how, fail) => {
    const ends = sessionEnds();
    let changed!: Promise<void>;
    const { h, writes } = await whileClearing(fail, async (h) => { changed = h.run({ action: "disconnect" }); await ends(); });
    await changed; await h.view(); await h.service.close();
    expect(await readdir(h.stateDir)).toEqual([]);
    expect(writes.seen).toHaveLength(1);
  });

  it.each(outcomes)("do not reach another Bot chosen while a cleanup %s", async (_how, fail) => {
    const ends = sessionEnds();
    let changed!: Promise<void>;
    const { h } = await whileClearing(fail, async (h) => { changed = h.run({ action: "select-bot", botId: "claude-2" }); await ends(); });
    await changed;
    expect(await h.view()).toMatchObject({ phase: "active", botId: "claude-2", requests: [] });
    await h.service.close();
    expect(JSON.parse(await h.state("requests.json")).items).toEqual([]);
  });

  it.each(outcomes)("are not written after a stop while a cleanup %s", async (_how, fail) => {
    let stopped!: Promise<void>;
    const { h, writes } = await whileClearing(fail, async (h) => { stopped = h.service.close(); });
    await stopped;
    const left = await h.state("requests.json");
    expect(left.includes("旧文件")).toBe(fail > 0);
    // Asking again after the stop writes nothing; closing waits for any write.
    await h.view(); await h.service.close();
    expect(writes.seen).toHaveLength(1);
    expect(await h.state("requests.json")).toBe(left);
  });

  it.each(outcomes)("do not reach the next link made while a cleanup %s", async (_how, fail) => {
    const ends = sessionEnds();
    const { h } = await whileClearing(fail, async (h) => {
      await until(async () => (await h.view()).phase === "expired", "expired");
      h.ilink.state.qr.push(h.ilink.confirmed());
      await h.run({ action: "connect", botId: "claude-2", locale: "zh" });
      h.ilink.state.intercept = undefined;
      await until(async () => !!(await h.view()).connecting?.code, "code");
      await h.say((await h.view()).connecting!.code!); await ends();
    }, (h) => { h.ilink.state.intercept = (endpoint) => endpoint === "getupdates" ? h.ilink.json({ ret: -14, errcode: -14 }) : undefined; });
    await until(async () => (await h.view()).phase === "active", "active");
    expect((await h.view()).requests).toEqual([]);
    await h.say("新的请求"); await h.replies(3);
    const { requests } = await h.view();
    expect(requests.map((item) => item.text)).toEqual(["新的请求"]);
    expect(JSON.parse(await h.state("requests.json")).items).toEqual(requests);
  });

  it.each(["zh", "en", "ja"] as const)("are reported once as not saved when the disk refuses them (%s)", async (locale) => {
    const h = await harness({ answer: () => ({ type: "outside" }) });
    await h.connect("claude-1", locale);
    await h.say("先前的事"); await h.replies(1);
    const before = (await h.view()).requests, writes = onSave();
    expect(before.map((item) => item.text)).toEqual(["先前的事"]);
    writes.fail = 1;
    await h.say("存不下的事");
    expect((await h.replies(2))[1]).toBe(UNSAVED[locale]);
    await h.quiet();
    expect(h.ilink.state.sent).toHaveLength(2);
    expect(h.asked.map((item) => item.message)).toEqual(["先前的事", "存不下的事"]);
    expect(writes.seen).toEqual([["先前的事", "存不下的事"]]);
    // The App still says so when the owner looks, although the inbox was saved since.
    expect(await h.view()).toMatchObject({ phase: "active", problem: "storage", waiting: 0, requests: before });
    expect(JSON.parse(await h.state("requests.json")).items).toEqual(before);
    await h.say("存得下的事"); await h.replies(3);
    const after = await h.view();
    expect(after).not.toHaveProperty("problem");
    expect(after.requests.map((item) => item.text)).toEqual(["先前的事", "存得下的事"]);
  });

  it("are not reported when the report itself cannot be stored first", async () => {
    const h = await withRequest(), before = (await h.view()).requests, writes = onSave(), saveInbox = WeixinStateStore.prototype.saveInbox;
    let refused = 0;
    vi.spyOn(WeixinStateStore.prototype, "saveInbox").mockImplementation(async function (this: WeixinStateStore, inbox) {
      if (inbox.items[0]?.phase === "sending") { refused++; throw busy(); }
      await saveInbox.call(this, inbox);
    });
    writes.fail = 1;
    await h.say("存不下的事");
    await until(() => refused === 1, "refused");
    await until(async () => (await h.view()).waiting === 0, "dropped");
    await h.quiet();
    expect(refused).toBe(1);
    expect(h.ilink.state.sent).toHaveLength(1);
    expect(h.asked).toHaveLength(2);
    expect(writes.seen).toHaveLength(1);
    expect(await h.view()).toMatchObject({ problem: "storage", requests: before });
  });

  it.each(["pause", "disconnect", "select-bot", "stop"] as const)("are not reported when %s comes while they are being saved", async (how) => {
    const h = await withRequest(), before = (await h.view()).requests, writes = onSave(), ends = sessionEnds();
    writes.fail = 1; writes.hold();
    let changed!: Promise<void>;
    try {
      await h.say("存不下的事");
      await until(() => writes.seen.length === 1, "saving");
      if (how === "stop") changed = h.service.close();
      else { changed = h.run(how === "select-bot" ? { action: how, botId: "claude-2" } : { action: how }); await ends(); }
    } finally { writes.release(); }
    await changed;
    // Another Bot only says that the message was not finished, as for any other.
    if (how === "select-bot") { expect((await h.replies(2))[1]).toBe("刚才的消息没有处理完，如仍需要请重新发送。"); await h.quiet(); }
    expect(await h.view()).not.toHaveProperty("problem");
    await h.service.close();
    expect(h.ilink.texts()).not.toContain(UNSAVED.zh);
    expect(h.ilink.state.sent).toHaveLength(how === "select-bot" ? 2 : 1);
    expect(h.asked).toHaveLength(2);
    if (how === "disconnect") expect(await readdir(h.stateDir)).toEqual([]);
    else expect(JSON.parse(await h.state("requests.json")).items).toEqual(how === "select-bot" ? [] : before);
  });

  it("stop at a limit instead of pushing out older ones", async () => {
    const h = await withRequest();
    for (let index = 1; index <= 20; index++) { await h.say(`请求 ${index}`); await h.replies(index + 1); }
    expect(h.ilink.texts().at(-1)).toContain("已满");
    expect((await h.view()).requests).toHaveLength(20);
    expect((await h.view()).requests[0]!.text).toBe("把桌面上的旧文件都删了");
  });
});

describe("sizes", () => {
  it("drops only whole exchanges, oldest first, until the request fits", () => {
    const history = Array.from({ length: 12 }, (_, index) => ({ message: `${index}`, reply: "字".repeat(20_000) }));
    const kept = fitHistory(history, { message: "新的" });
    expect(kept.length).toBeGreaterThan(5);
    expect(kept).toEqual(history.slice(-kept.length));
    expect(isolatedPayloadBytes({ message: "新的", earlier: kept })).toBeLessThan(ISOLATED_PAYLOAD_BYTES);
    expect(fitHistory(history, { message: "字".repeat(ISOLATED_PAYLOAD_BYTES) })).toEqual([]);
  });

  it("splits a long reply between lines and never inside an emoji", () => {
    expect(splitReply("短", "…")).toEqual(["短"]);
    const parts = splitReply("🙂".repeat(5_000), "…");
    expect(parts.join("")).toBe("🙂".repeat(5_000));
    expect(splitReply(`${"一".repeat(3_000)}\n${"二".repeat(3_000)}`, "…").map((part) => part[0])).toEqual(["一", "二"]);
    const long = splitReply("字".repeat(40_000), "（省略）");
    expect(long).toHaveLength(5);
    expect(long.at(-1)).toMatch(/（省略）$/);
  });
});
