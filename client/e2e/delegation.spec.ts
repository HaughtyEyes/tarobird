import { preparePairing } from "./fixtures/pairing-invite.js";
import { waitForClientOnline, selectConversation, openWorkspacePage, enterMobileChat, mobileHome, openMobileHome, isPhone } from "./fixtures/mobile.js";
import { singleHostCacheName } from "./fixtures/cache.js";
import { messageAction } from './fixtures/message-actions.js';
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { blocksText } from "../../src/client-protocol/index.js";
import type { CoreBridgeLike } from "../../src/core/types.js";

const guard = async () => undefined;
const hostName = "指派验收主机";
const instruction = (ids: string[]) => `请通过 Bot 通信（tarobot messages send）把上面的任务转派给 ${ids.join("、")}（本机：${hostName}），结合这段对话的背景写清楚；对方回复后在这里汇总给我。`;
async function checkChatActions(page: Page) {
  await expect(page.locator(".composer:visible textarea")).toBeVisible();
  await expect(page.locator(".composer-collaborate")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "指派给 Bot", exact: true })).toHaveCount(0);
  if (!isPhone(page)) {
    await expect(page.getByRole("button", { name: "录制语音", exact: true })).toBeVisible();
    return;
  }
  await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "聊天操作", exact: true });
  await expect(menu.getByRole("button", { name: "文件", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Bot 设置", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "指派给 Bot", exact: true })).toHaveCount(0);
  await menu.getByRole("button", { name: "关闭聊天操作", exact: true }).click();
  await expect(menu).toHaveCount(0);
}

test("ordinary group messages preserve historical Bot references, forwarding, grants and offline drafts", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "client-assign-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: process.env.TAROBOT_E2E_CLIENT_DIR ?? path.resolve("dist") });
  let stopped = false;
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }), phone = await phoneContext.newPage();
  const main = `client_${"c".repeat(24)}`, alpha = `client_${"a".repeat(24)}`, beta = `client_${"b".repeat(24)}`, ids = [main, alpha, beta];
  const channels: Awaited<ReturnType<typeof attachGateway>>[] = [];
  const calls: { id: string; text: string }[] = [], errors: string[] = [];
  for (const device of [page, phone]) { device.on("pageerror", (error) => errors.push(error.message)); await device.addInitScript(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { (window as unknown as { copied: string }).copied = value; } } }); }); }
  try {
    for (const id of ids) {
      const secret = randomBytes(32).toString("base64url"), stateDir = path.join(root, "bots", id); await mkdir(stateDir, { recursive: true });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, id === main ? "协调助手" : "研究助手", hashSecret(secret)]);
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
      const bridge: CoreBridgeLike = { handleAuthorizedMessage: async (input) => {
        calls.push({ id, text: input.text });
        return { text: input.text.includes("ASK_SOURCE") ? `ANSWER ${id}\n\n\`\`\`txt\n${id}\n\`\`\`\n\n[link ${id}](https://example.org/${id})\n\nInline \`${id}\`\n\nPath /tmp/${id}/a.json` : `RESULT_${id.slice(-6)}` };
      } };
      channels.push(await attachGateway({ stateDir, botId: id, secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge }));
    }
    await hub.profile.update({ name: hostName, revision: 0 });
    const host = messageHostId(hub.auth.publicKey);
    // Normal chat must not change an existing grant or add another one.
    await hub.botMessages.grant({ sourceHost: host, sourceBot: alpha, targetBot: main }, guard);
    const grants = async () => (await hub.botMessages.readGrants("owner", guard)).grants.map(grant => `${grant.sourceBot}>${grant.targetBot}`).sort();
    const before = await grants();
    const conversation = await hub.store.createConversation("owner", ids, "指派验收", "source", { type: "group" });
    const targetConversation = await hub.store.createConversation("owner", [main], "资料归档", "target");
    async function pair(device: Page) {
      await device.goto(hub.url); await preparePairing(device, hub); await device.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await device.getByLabel("配对码", { exact: true }).innerText(), "local-owner"); await device.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await waitForClientOnline(device); await selectConversation(device, conversation.title);
    }
    await pair(page); await pair(phone);
    await checkChatActions(page);
    await checkChatActions(phone);

    // Send a verbatim copy of a historical assignment through the normal composer.
    // Its references must still render, copy and forward after the shortcut is removed.
    const sentText = `ASK_SOURCE exact routing\n\n${instruction([main, beta])}`;
    const input = page.getByRole("textbox", { name: "消息", exact: true });
    await input.fill(sentText);
    await page.locator(".composer-recipients").click();
    const chooser = page.getByRole("group", { name: "回复的 Bot", exact: true });
    const selected = chooser.getByRole("checkbox", { checked: true });
    for (let i = await selected.count(); i > 0; --i) await selected.first().click();
    await chooser.getByRole("checkbox", { name: /研究助手 · aaaaaa/ }).click();
    await page.keyboard.press("Escape");
    await page.locator(".composer .send-button").click();
    const snapshot = () => hub.store.snapshot("owner", conversation.id);
    await expect.poll(async () => (await snapshot()).messages.some((m) => m.authorType === "user")).toBe(true);
    const original = (await snapshot()).messages.find((m) => m.authorType === "user")!;
    expect(blocksText(original.blocks)).toBe(sentText); expect(original.mentions).toEqual([alpha]);
    await expect.poll(() => calls.filter((call) => call.id === alpha).length).toBe(1);
    expect(calls.filter((call) => call.id !== alpha)).toEqual([]);
    expect(calls[0]!.text).toContain(sentText);
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("");
    await expect.poll(async () => (await snapshot()).messages.some((m) => blocksText(m.blocks).includes("ANSWER"))).toBe(true);
    const answer = (await snapshot()).messages.find((m) => blocksText(m.blocks).includes("ANSWER"))!;
    expect(answer.authorId).toBe(alpha);
    for (const device of [page, phone]) {
      // Target IDs in the sent line read as Bot names; the source keeps the IDs.
      await expect(device.locator(`[data-message-id="${original.id}"] .bot-reference`)).toHaveText(["协调助手", "研究助手 · bbbbbb"]);
      const article = device.locator(`[data-message-id="${answer.id}"]`);
      await expect(article.locator(".bot-reference").first()).toHaveText("研究助手 · aaaaaa");
      await expect(article.locator(".bot-reference").first()).toHaveAttribute("data-bot-id", alpha);
      await expect(article.locator("pre code")).toHaveText(alpha);
      await expect(article.getByRole("link", { name: `link ${alpha}` })).toHaveAttribute("href", `https://example.org/${alpha}`);
      await expect(article.locator("p code")).toHaveText(alpha); await expect(article.locator(".markdown")).toContainText(`/tmp/${alpha}/a.json`);
      await expect(article.locator(".message-reference")).toHaveCount(0);
      await messageAction(device, article, '复制消息');
      const copied = () => device.evaluate(() => (window as unknown as { copied: string }).copied);
      // Desktop keeps the Markdown source. The phone sheet copies readable
      // text. Both keep the real Bot ID rather than its display label.
      if (device === page) expect(await copied()).toBe(blocksText(answer.blocks));
      else {
        await expect.poll(copied).toContain(`link ${alpha} (https://example.org/${alpha})`);
        const text = await copied();
        expect(text).toContain(`ANSWER ${alpha}\n\n${alpha}\n\n`); expect(text).toContain(`Inline ${alpha}\n\nPath /tmp/${alpha}/a.json`);
        expect(text).not.toMatch(/`|\[link/);
      }
      const actions = device.getByRole('dialog', {name:'消息操作', exact:true});
      if (await actions.isVisible()) await device.keyboard.press('Escape');
    }
    // A forwarded assignment is source material with the exact original text.
    await page.locator(`[data-message-id="${original.id}"]`).getByRole("button", { name: "转发消息", exact: true }).click();
    const forward = page.getByRole("dialog", { name: "转发消息", exact: true }); await expect(forward.locator(".forward-preview")).toHaveCount(0);
    await forward.getByRole("button", { name: targetConversation.title, exact: true }).click(); await forward.getByRole("button", { name: "确认转发", exact: true }).click();
    await expect(page.getByRole("heading", { name: targetConversation.title, exact: true })).toBeVisible();
    await expect.poll(async () => (await hub.store.snapshot("owner", targetConversation.id)).messages.some((m) => m.authorType === "user")).toBe(true);
    expect(blocksText((await hub.store.snapshot("owner", targetConversation.id)).messages.find((m) => m.authorType === "user")!.blocks)).toBe(sentText);
    await checkChatActions(page);
    await selectConversation(phone, targetConversation.title);
    await checkChatActions(phone);
    await selectConversation(page, conversation.title);
    // Opening and closing the phone menu must leave the regular draft intact.
    await openMobileHome(phone);
    for (const device of [page, phone]) await expect((isPhone(device) ? mobileHome(device).locator(".mh-row") : device.locator(".conversation-row")).filter({ has: device.getByText(conversation.title, { exact: true }) })).not.toContainText('草稿：');
    await enterMobileChat(phone, conversation.title);
    await phone.getByRole("textbox", { name: "消息", exact: true }).fill("UNSENT_DRAFT");
    await checkChatActions(phone);
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(phone.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("UNSENT_DRAFT");
    expect(await grants()).toEqual(before);
    // Only the selected group member should receive the message.
    expect(calls.filter((call) => call.id === alpha)).toHaveLength(1); expect(calls.filter((call) => call.id === beta)).toEqual([]);
    // The phone's cached directory survives an offline restart without asserting
    // that its Bots are still online. It is removed with this Hub's local identity.
    await phone.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await expect.poll(() => phone.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const databaseName = await singleHostCacheName(phone);
    await expect.poll(() => phone.evaluate((databaseName) => new Promise<boolean>((resolve, reject) => { const open = indexedDB.open(databaseName); open.onerror = () => reject(open.error); open.onsuccess = () => { const db = open.result, request = db.transaction("settings").objectStore("settings").get("botNames"); request.onsuccess = () => { resolve(typeof request.result === "string" && JSON.parse(request.result).length === 3); db.close(); }; }; }), databaseName)).toBe(true);
    // Stop the actual Hub: WebKit's synthetic offline flag can fail navigation
    // internally instead of exercising the cached shell (see startup.spec.ts).
    for (const channel of channels.splice(0)) await channel.disconnect();
    await hub.close(); stopped = true;
    await phone.reload({ waitUntil: "domcontentloaded" });
    await expect(mobileHome(phone).locator(".mh-row").filter({has:phone.getByText(conversation.title,{exact:true})})).toContainText("草稿：UNSENT_DRAFT");
    await enterMobileChat(phone, conversation.title);
    await expect(phone.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('UNSENT_DRAFT');
    const connectionNotice = phone.locator(".phone-connection-notice");
    await expect(connectionNotice).toBeVisible();
    await expect(connectionNotice.getByRole("status")).toContainText(/正在连接|已断开/);
    await expect(phone.locator(".bot-reference").filter({ hasText: "研究助手 · bbbbbb" }).first()).toBeVisible();
    await phone.screenshot({ path: info.outputPath("assign-phone-offline.png") });
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await openWorkspacePage(phone, "设备与网络"); await phone.getByRole("dialog", { name: "设备与网络", exact: true }).getByRole("button", { name: "此设备的连接", exact: true }).click();
    const hostManager = phone.getByRole("dialog", { name: "此设备的连接", exact: true });
    const savedHostName = await hostManager.locator(".host-manager-row").getAttribute("aria-label");
    await hostManager.getByRole("button", { name: "从此设备移除", exact: true }).click();
    const removal = phone.getByRole("dialog", { name: `从此设备移除「${savedHostName}」？`, exact: true });
    await removal.getByRole("checkbox").check(); await removal.getByRole("button", { name: "确认移除", exact: true }).click();
    await expect(hostManager.locator(".host-manager-row")).toHaveCount(0); await phone.keyboard.press("Escape");
    await expect(phone.getByRole("button", { name: "配对此设备", exact: true })).toBeVisible();
    expect(await phone.evaluate(async (databaseName) => {
      if (!(await indexedDB.databases()).some((db) => db.name === databaseName)) return null;
      const db = await new Promise<IDBDatabase>((resolve,reject) => { const r=indexedDB.open(databaseName); r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error); });
      try { return await new Promise((resolve,reject) => { const r=db.transaction("settings").objectStore("settings").get("botNames"); r.onsuccess=()=>resolve(r.result ?? null); r.onerror=()=>reject(r.error); }); } finally { db.close(); }
    }, databaseName)).toBeNull();
    expect(errors).toEqual([]);
  } finally { await phoneContext.close(); await page.close(); for (const channel of channels) await channel.disconnect(); if (!stopped) await hub.close(); await rm(root, { recursive: true, force: true }); }
});

for (const automatic of [false, true]) test(automatic
  ? "phone sends a plain request without adding grants when automatic messaging is enabled"
  : "desktop sends a plain request when the grant list is unavailable", async ({ browser }) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "client-assign-grants-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: process.env.TAROBOT_E2E_CLIENT_DIR ?? path.resolve("dist") });
  // Page routes cannot see service-worker fetches.
  const context = await browser.newContext({ serviceWorkers: "block", ...(automatic ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}) }), page = await context.newPage();
  const main = `client_${"c".repeat(24)}`, alpha = `client_${"a".repeat(24)}`;
  const calls: { id: string; text: string }[] = [];
  const channels: Awaited<ReturnType<typeof attachGateway>>[] = [];
  try {
    for (const [id, name] of [[main, "协调助手"], [alpha, "研究助手"]] as const) {
      const secret = randomBytes(32).toString("base64url"), stateDir = path.join(root, "bots", id); await mkdir(stateDir, { recursive: true });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, name, hashSecret(secret)]);
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
      channels.push(await attachGateway({ stateDir, botId: id, secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
        handleAuthorizedMessage: async input => {
          calls.push({ id, text: input.text });
          return { text: "ok" };
        },
      } }));
    }
    await hub.profile.update({ name: hostName, revision: 0 });
    const conversation = await hub.store.createConversation("owner", [main], "读取失败", "source");
    if (automatic) {
      const { revision } = await hub.botMessages.readMesh("owner", guard);
      await hub.botMessages.updateMesh("owner", "device_test", { operation: "bot-message-mesh", revision, enabled: true }, guard, guard);
    } else await page.route("**/api/bot-messages/grants", route => route.fulfill({ status: 404, json: { error: "not_found" } }));
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner"); await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page); await selectConversation(page, conversation.title);
    const task = "请让研究助手整理资料，完成后在这里告诉我。";
    const input = page.getByRole("textbox", { name: "消息", exact: true });
    await input.fill(task);
    await checkChatActions(page);
    await expect(input).toHaveValue(task);
    await page.locator(".composer .send-button").click();
    const sent = async () => (await hub.store.snapshot("owner", conversation.id)).messages.filter(m => m.authorType === "user");
    await expect.poll(async () => (await sent()).map(m => blocksText(m.blocks))).toEqual([task]);
    await expect.poll(() => calls).toEqual([{ id: main, text: task }]);
    await expect(input).toHaveValue("");
    expect((await hub.botMessages.readGrants("owner", guard)).grants).toEqual([]);
  } finally { await context.close(); for (const channel of channels) await channel.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
