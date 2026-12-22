import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { AntigravityAcpAdapter } from "../../src/codex/antigravity-acp-adapter.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { buildCoreConversationKey } from "../../src/core/message-normalizer.js";
import { attachGateway } from "../../src/gateway/service.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { Bridge } from "../../src/runtime/bridge.js";
import { SessionManager } from "../../src/runtime/session-manager.js";
import { AccessStore } from "../../src/state/access-store.js";
import { SessionStore } from "../../src/state/session-store.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSidePanel } from "./fixtures/side-panel.js";

// Explicit opt-in only. Opens a real CLI session and submits synthetic prompts.
test("AGY desktop side panel borrows context without changing the parent", async ({ page }, info) => {
  test.skip(process.env.TAROBIRD_LIVE_AGY_SIDE !== "1");
  test.setTimeout(240_000);
  const workspace = info.outputPath("workspace"), stateDir = info.outputPath("bot");
  await mkdir(workspace, { recursive: true }); await mkdir(stateDir, { recursive: true });
  const configPath = path.join(stateDir, "config.json");
  await writeFile(configPath, JSON.stringify({ engine: "antigravity", approvalMode: "normal", locale: "zh", workspacePath: workspace }));
  const command = process.env.ANTIGRAVITY_EXECUTABLE || "agy";
  const adapter = new AntigravityAcpAdapter(command, { workspacePath: workspace, configPath });
  const children = new Set<string>();
  const open = adapter.openSideSession.bind(adapter);
  adapter.openSideSession = async options => {
    const handle = await open(options);
    children.add(handle.nativeId);
    return handle;
  };
  const sessions = new SessionStore(path.join(stateDir, "session.json"));
  const bridge = new Bridge(new AccessStore(path.join(stateDir, "access.json")), new SessionManager(sessions, adapter), adapter);
  const hub = await HubServer.start({ stateDir: info.outputPath("hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','AGY Fixture',?,'antigravity')", [hashSecret(secret)]);
  const chat = await hub.store.createConversation("owner", ["bot"], "AGY Fixture conversation", "fixture-chat");
  const gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "bot", secret,
    engine: "antigravity", runtime: createCoreServiceRuntime(), bridge });
  try {
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await showDisconnectedBots(page);
    await page.getByRole("button", { name: "按对话", exact: true }).click();
    await selectConversation(page, chat.title);
    const main = page.getByRole("textbox", { name: "消息", exact: true });
    const panel = page.getByRole("complementary", { name: "侧边对话", exact: true });
    const input = panel.getByRole("textbox", { name: "侧边问题", exact: true });
    const sendMain = async (text: string) => {
      await main.fill(text);
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
    };
    const close = () => panel.getByRole("button", { name: "关闭侧边对话", exact: true }).click();
    const ask = async (question: string) => {
      await input.fill(question);
      await panel.getByRole("button", { name: "发送侧边问题", exact: true }).click();
    };

    const marker = "POLAR" + randomBytes(3).toString("hex").toUpperCase();
    await sendMain("This is an isolated test. Do not use tools. Reply only with this code: " + marker);
    const parent = () => sessions.findByConversationKey(buildCoreConversationKey(chat.id));
    await expect(page.locator(".message").getByText(marker, { exact: true }).first()).toBeVisible({ timeout: 75_000 });
    await expect.poll(async () => (await hub.store.pendingForBot("bot")).length).toBe(0);
    const session = (await parent())?.codexSessionId;
    expect(session).toMatch(/^[a-f0-9-]{36}$/);
    const before = (await hub.store.snapshot("owner", chat.id)).messages;
    await openSidePanel(page);
    const tile = page.locator(".side-panel-start").getByRole("button", { name: "侧边对话", exact: true });
    await tile.click();
    await expect(input).toBeEnabled({ timeout: 20_000 });
    await main.fill("Unsent main draft");
    await ask("Reply with only the code from the earlier main test. Remember the private word SUNFLOWER. No tools.");
    await expect(panel.getByText(marker, { exact: false }).first()).toBeVisible({ timeout: 60_000 });
    await ask("Reply only with the private word. No tools.");
    await expect(panel.getByText("SUNFLOWER", { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    const stop = panel.getByRole("button", { name: "停止侧边回答", exact: true });
    await expect(stop).not.toBeVisible({ timeout: 20_000 });
    await ask("Please write a 60 line poem about clouds. No tools.");
    await stop.click();
    await expect(stop).not.toBeVisible({ timeout: 20_000 });
    await close();
    await expect(main).toHaveValue("Unsent main draft");
    expect((await parent())?.codexSessionId).toBe(session);
    expect((await hub.store.snapshot("owner", chat.id)).messages).toEqual(before);
    expect(children.size).toBe(1);
    expect(children.has(session!)).toBe(false);
    await main.fill("/side");
    await page.getByRole("button", { name: /^\/side / }).click();
    await expect(input).toBeEnabled({ timeout: 20_000 });
    await expect.poll(() => children.size, { timeout: 20_000 }).toBe(2);
    await close();
    await expect(panel).not.toBeVisible();
    await main.focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+K" : "Control+Shift+K");
    await expect(input).toBeEnabled({ timeout: 20_000 });
    await expect.poll(() => children.size, { timeout: 20_000 }).toBe(3);
    await close();
    for (const id of children) {
      await expect.poll(() => {
        try { execFileSync(command, ["conversations", "clean", "--dry-run", id], { cwd: workspace, stdio: "pipe", timeout: 5000 }); }
        catch (err) { return /not found/i.test(String((err as { stderr?: Buffer }).stderr)); }
        return false;
      }, { timeout: 15_000 }).toBe(true);
    }
    expect((await parent())?.codexSessionId).toBe(session);
    expect(await hub.store.pendingForBot("bot")).toHaveLength(0);
  } finally { await page.close(); await gateway.disconnect(); await adapter.destroy(); await hub.close(); }
});
