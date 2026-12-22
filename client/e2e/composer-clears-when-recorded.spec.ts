import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { EngineSteeringRejectedError } from "../../src/codex/adapter.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";

test.use({ serviceWorkers: "block" });

type Admission = "now" | "reject" | Promise<void>;
/** A running task whose Bot receipt for each supplement the test controls. */
async function fixture(page: Page, engine: "claude" | "codex" | "deepseek") {
  const root = await mkdtemp(path.join(os.tmpdir(), "composer-clear-")), stateDir = path.join(root, "bot"); await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine, locale: "zh" }));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Bot',?,?)", [hashSecret(secret), engine]);
  const received: string[] = [], turns: string[] = [], options: { admission: Admission } = { admission: "now" };
  const gateway: GatewayChannel = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "bot", engine, runtime: createCoreServiceRuntime(), bridge: {
    supportsSteering: () => true, inFlightSendBehavior: () => "steer", nativeInputCapability: async () => ({ sendNow: true, cancel: true, modelReceipt: true }),
    steerActiveTurn: async (input: any) => {
      received.push(input.text);
      const admission = options.admission;
      if (admission instanceof Promise) await admission;
      if (admission === "reject") { await new Promise(resolve => setTimeout(resolve, 1_500)); throw new EngineSteeringRejectedError("not_ready"); }
      input.nativeInput?.onProgress({ state: "queued" }); return true;
    },
    handleAuthorizedMessage: async (input: any) => {
      turns.push(input.text); await input.onEngineEvent?.({ type: "assistant_text", text: "运行中", delta: true });
      await new Promise<void>(resolve => input.abortSignal?.addEventListener("abort", () => resolve(), { once: true })); return { text: "结束" };
    },
  } as any });
  const chat = await hub.store.createConversation("owner", ["bot"], "当前对话", "chat"), other = await hub.store.createConversation("owner", ["bot"], "另一对话", "other");
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(page.locator(".connection-pill.online")).toBeAttached();
  const open = (title: string) => page.locator(".conversation-row").filter({ hasText: title }).click();
  const input = page.getByRole("textbox", { name: "消息", exact: true });
  await open(chat.title); await input.fill("开始"); await input.press("Enter");
  await expect(page.getByText("运行中", { exact: true })).toBeVisible();
  // The supplement choice appears once the App has seen the running task.
  if (engine === "codex") await expect(page.locator(".claude-send-choice [data-mode=current]")).toBeChecked();
  else await expect(page.locator(".composer-stop")).toBeVisible();
  const users = async () => (await hub.store.snapshot("owner", chat.id)).messages.filter(message => message.authorType === "user").map(message => message.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join(""));
  return { hub, chat, other, input, open, received, turns, options, users, bubble: (text: string) => page.locator("[data-message-id], [data-steer-message-id]").filter({ hasText: text }).first(),
    close: async () => { await page.close(); await gateway.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); } };
}

for (const engine of ["claude", "codex", "deepseek"] as const) test(`${engine}: a message already in the chat leaves the composer before the Bot's receipt`, async ({ page }) => {
  const f = await fixture(page, engine); let release = () => {};
  try {
    f.options.admission = new Promise<void>(resolve => { release = resolve; });
    await f.input.fill("第一句"); await f.input.press("Enter");
    await expect.poll(() => f.received).toEqual(["第一句"]);
    await expect(f.input).toHaveValue("");
    // What is written while the receipt is open is a draft of its own.
    await f.input.pressSequentially("第二句");
    release(); f.options.admission = "now";
    await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
    await expect(f.input).toHaveValue("第二句");
    await f.input.press("Enter"); await expect(f.input).toHaveValue("");
    // The same words again are a new message, not a repeat of the old receipt.
    await f.input.fill("第二句"); await f.input.press("Enter"); await expect(f.input).toHaveValue("");
    await expect.poll(() => f.received).toEqual(["第一句", "第二句", "第二句"]);
    expect(await f.users()).toEqual(["开始", "第一句", "第二句", "第二句"]); expect(f.turns).toEqual(["开始"]);
    // The saved copy goes with the receipt; until then a reload keeps the text.
    await expect(page.locator(".conversation-row").filter({ hasText: f.chat.title })).not.toContainText("草稿");
    await page.reload(); await expect(page.locator(".connection-pill.online")).toBeAttached(); await expect(f.input).toHaveValue("");
    await expect(page.locator(".error-banner")).toHaveCount(0);
  } finally { release(); await f.close(); }
});

test("a message sent before the previous receipt follows it, in order and once", async ({ page }) => {
  const f = await fixture(page, "claude"); let release = () => {};
  try {
    f.options.admission = new Promise<void>(resolve => { release = resolve; });
    await f.input.fill("先发的"); await f.input.press("Enter"); await expect(f.input).toHaveValue("");
    await expect.poll(() => f.received).toEqual(["先发的"]);
    await f.input.fill("紧接着发的"); await f.input.press("Enter"); await f.input.press("Enter");
    await page.waitForTimeout(300); expect(f.received).toEqual(["先发的"]); await expect(f.input).toHaveValue("紧接着发的");
    release(); f.options.admission = "now";
    await expect(f.input).toHaveValue(""); await expect.poll(() => f.received).toEqual(["先发的", "紧接着发的"]);
    expect(await f.users()).toEqual(["开始", "先发的", "紧接着发的"]);
  } finally { release(); await f.close(); }
});

for (const engine of ["claude", "codex"] as const) test(`${engine}: opening another chat before the receipt does not bring the sent text back`, async ({ page }) => {
  const f = await fixture(page, engine); let release = () => {};
  try {
    f.options.admission = new Promise<void>(resolve => { release = resolve; });
    await f.input.fill("发出后切走"); await f.input.press("Enter");
    await expect.poll(() => f.received).toEqual(["发出后切走"]); await expect(f.input).toHaveValue("");
    await f.open(f.other.title); await f.input.fill("另一对话的草稿");
    await f.open(f.chat.title); await expect(f.bubble("发出后切走")).toBeVisible(); await expect(f.input).toHaveValue("");
    await f.open(f.other.title); await expect(f.input).toHaveValue("另一对话的草稿");
    const receipt = page.waitForResponse(response => response.url().endsWith("/steer") && response.request().method() === "POST");
    release(); await receipt; await expect(f.input).toHaveValue("另一对话的草稿");
    await f.open(f.chat.title); await expect(f.bubble("发出后切走")).toBeVisible(); await expect(f.input).toHaveValue("");
    await page.reload(); await expect(page.locator(".connection-pill.online")).toBeAttached(); await f.open(f.chat.title);
    await expect(f.input).toHaveValue(""); expect(f.received).toEqual(["发出后切走"]);
  } finally { release(); await f.close(); }
});

for (const engine of ["claude", "codex"] as const) test(`${engine}: a lost reply does not keep a message the Bot confirmed`, async ({ page }) => {
  const f = await fixture(page, engine);
  try {
    await page.route("**/steer", async route => { if (route.request().method() !== "POST") return route.continue(); await route.fetch(); await route.abort(); });
    await f.input.fill("回执断在路上"); await f.input.press("Enter");
    await expect.poll(() => f.received).toEqual(["回执断在路上"]);
    await expect(page.getByRole("button", { name: "停止", exact: true }).or(page.locator(".composer-stop")).first()).toBeVisible();
    await expect(f.input).toHaveValue(""); await expect(page.locator(".error-banner")).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    await f.input.fill("下一句"); await f.input.press("Enter"); await expect(f.input).toHaveValue("");
    await expect.poll(() => f.received).toEqual(["回执断在路上", "下一句"]);
  } finally { await f.close(); }
});

for (const engine of ["claude", "codex"] as const) test(`${engine}: closing the App before the receipt does not bring a confirmed message back`, async ({ page }) => {
  const f = await fixture(page, engine); let release = () => {};
  try {
    f.options.admission = new Promise<void>(resolve => { release = resolve; });
    await f.input.fill("发完就关掉"); await f.input.press("Enter");
    await expect.poll(() => f.received).toEqual(["发完就关掉"]); await expect(f.input).toHaveValue("");
    await page.reload(); await expect(page.locator(".connection-pill.online")).toBeAttached();
    // Not confirmed yet: the text is kept for the user to check.
    await expect(f.input).toHaveValue("发完就关掉");
    release(); await expect(f.input).toHaveValue("");
    // Until the App has seen the running task again, a message is queued instead.
    if (engine === "codex") await expect(page.locator(".claude-send-choice [data-mode=current]")).toBeChecked();
    await f.input.fill("发完就关掉"); f.options.admission = "now"; await f.input.press("Enter"); await expect(f.input).toHaveValue("");
    await expect.poll(() => f.received).toEqual(["发完就关掉", "发完就关掉"]);
  } finally { release(); await f.close(); }
});

for (const typed of [false, true]) test(`a refused supplement comes back to the composer · typed meanwhile=${typed}`, async ({ page }) => {
  const f = await fixture(page, "codex");
  try {
    f.options.admission = "reject";
    await f.input.fill("被拒绝的补充"); await f.input.press("Enter");
    await expect.poll(() => f.received).toEqual(["被拒绝的补充"]); await expect(f.input).toHaveValue("");
    // A follow-up waiting for a refused message is not sent on its own.
    if (typed) { await f.input.fill("新写的一句"); await f.input.press("Enter"); }
    await expect(page.locator(".error-banner")).toBeVisible();
    await expect(f.input).toHaveValue(typed ? "被拒绝的补充\n\n新写的一句" : "被拒绝的补充");
    await page.waitForTimeout(400); await page.reload(); await expect(page.locator(".connection-pill.online")).toBeAttached();
    await expect(f.input).toHaveValue(typed ? "被拒绝的补充\n\n新写的一句" : "被拒绝的补充");
    expect(f.turns).toEqual(["开始"]); expect(f.received).toEqual(["被拒绝的补充"]);
  } finally { await f.close(); }
});

for (const engine of ["claude", "codex"] as const) for (const method of ["GET", "POST"] as const) {
  test(`${engine}: typing while the steering ${method} is in flight never sends a sentence twice`, async ({ page }) => {
    const f = await fixture(page, engine);
    let release = () => {}, held = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      await page.route(url => url.pathname.endsWith("/steer"), async route => {
        if (route.request().method() === method) { held = true; await gate; }
        await route.continue();
      });
      await f.input.fill("第一句"); await f.input.press("Enter");
      await expect.poll(() => held).toBe(true);
      await f.input.pressSequentially("第二句");
      expect(f.received).toEqual([]);
      if (method === "GET") {
        // It is still a single editable draft until the request actually leaves.
        release();
        await expect(page.locator(".error-banner")).toContainText("发送时内容已修改，未发送");
        await expect(f.input).toHaveValue("第一句第二句");
        expect(f.received).toEqual([]);
        await f.input.press("Enter");
        await expect.poll(() => f.received).toEqual(["第一句第二句"]);
      } else {
        await f.input.press("Enter");
        release();
        await expect.poll(() => f.received).toEqual(["第一句", "第二句"]);
        expect(await f.users()).toEqual(["开始", "第一句", "第二句"]);
      }
      await expect(f.input).toHaveValue("");
    } finally { release(); await f.close(); }
  });
}

for (const action of ["edit", "attach", "switch"] as const) test(`pending follow-up after ${action} stays unsent with a visible explanation`, async ({ page }) => {
  const f = await fixture(page, "claude"); let release = () => {};
  try {
    f.options.admission = new Promise<void>(resolve => { release = resolve; });
    await f.input.fill("先发的"); await f.input.press("Enter");
    await expect.poll(() => f.received).toEqual(["先发的"]); await expect(f.input).toHaveValue("");
    await f.input.fill("第二句"); await f.input.press("Enter");
    if (action === "edit") await f.input.pressSequentially("修改");
    if (action === "attach") {
      await page.locator("input.attachment-picker-input").setInputFiles({ name: "next.txt", mimeType: "text/plain", buffer: Buffer.from("next") });
      await expect(page.locator(".attachment-draft-file")).toHaveCount(1);
    }
    if (action === "switch") {
      await f.open(f.other.title); await f.input.fill("另一对话");
      await f.input.press("Enter");
      await expect(page.locator(".error-banner")).toContainText("本条未发送");
    }
    release(); f.options.admission = "now";
    await expect(page.locator(".error-banner")).toContainText(action === "switch" ? "原对话中的消息未发送" : "发送时内容已修改");
    if (action === "switch") {
      await expect(f.input).toHaveValue("另一对话");
      expect((await f.hub.store.snapshot("owner", f.other.id)).messages).toHaveLength(0);
      await f.open(f.chat.title);
    }
    await expect(f.input).toHaveValue(action === "edit" ? "第二句修改" : "第二句");
    expect(f.received).toEqual(["先发的"]); expect(await f.users()).toEqual(["开始", "先发的"]);
  } finally { release(); await f.close(); }
});

test("switching chats during preflight does not deliver a draft to either chat", async ({ page }) => {
  const f = await fixture(page, "codex");
  let release = () => {}, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.route("**/steer?botId=bot", async route => { held = true; await gate; await route.continue(); });
    await f.input.fill("先别发"); await f.input.press("Enter");
    await expect.poll(() => held).toBe(true);
    await f.open(f.other.title); await f.input.fill("另一个草稿");
    release();
    await expect(page.locator(".error-banner")).toContainText("原对话中的消息未发送");
    await expect(f.input).toHaveValue("另一个草稿");
    await f.open(f.chat.title); await expect(f.input).toHaveValue("先别发");
    expect(f.received).toEqual([]); expect(await f.users()).toEqual(["开始"]);
    expect((await f.hub.store.snapshot("owner", f.other.id)).messages).toHaveLength(0);
  } finally { release(); await f.close(); }
});
