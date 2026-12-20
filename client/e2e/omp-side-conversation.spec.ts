import { expect, test } from "@playwright/test";
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OmpRpcAdapter } from "../../src/codex/omp-rpc-adapter.js";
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

test("OMP desktop Side chat uses the bound native conversation and leaves its active turn and queue intact", async ({ page }, info) => {
  const workspace = info.outputPath("workspace"), stateDir = info.outputPath("bot");
  await mkdir(workspace, { recursive: true }); await mkdir(stateDir, { recursive: true });
  const configPath = path.join(stateDir, "config.json");
  await writeFile(configPath, JSON.stringify({ engine: "omp", locale: "zh", workspacePath: workspace }));
  const records: Array<{ type: string; value: unknown }> = [];
  const workers: ChildProcess[] = [];
  const adapter = new OmpRpcAdapter({
    launch: { command: "omp", args: [] }, workspacePath: workspace, stateDir, configPath, childEnv: {},
    spawnFn: (_command, _args, options) => {
      const child = fork(fileURLToPath(new URL("./fixtures/omp-side-rpc.mjs", import.meta.url)), [], {
        cwd: options.cwd, env: {}, execArgv: [], stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
      child.on("message", record => records.push(record as typeof records[number]));
      workers.push(child);
      return child;
    },
  });
  const sessions = new SessionStore(path.join(stateDir, "session.json"));
  const bridge = new Bridge(new AccessStore(path.join(stateDir, "access.json")), new SessionManager(sessions, adapter), adapter);
  const hub = await HubServer.start({ stateDir: info.outputPath("hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','OMP Fixture',?,'omp')", [hashSecret(secret)]);
  const chat = await hub.store.createConversation("owner", ["bot"], "OMP Fixture conversation", "fixture-chat");
  const gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "bot", secret,
    engine: "omp", runtime: createCoreServiceRuntime(), bridge });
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

    await sendMain("Remember PARENT-MARKER-73");
    const parent = () => sessions.findByConversationKey(buildCoreConversationKey(chat.id));
    await expect.poll(async () => (await parent())?.codexSessionId).toBeTruthy();
    const session = (await parent())?.codexSessionId;
    await expect(page.locator(".message").getByText("Fixture main turn finished", { exact: true })).toBeVisible();
    await expect.poll(async () => (await hub.store.pendingForBot("bot")).length).toBe(0);

    await openSidePanel(page);
    const tile = page.locator(".side-panel-start").getByRole("button", { name: "侧边对话", exact: true });
    await tile.click();
    await expect(panel).toBeVisible();
    await close();
    await openSidePanel(page);
    await expect(tile).toBeVisible();
    // The command palette entry should take the foreground from the current right-hand panel.
    await main.fill("/side");
    await page.getByRole("button", { name: /^\/side / }).click();
    await expect(panel).toBeVisible();
    await close();

    await sendMain("hold-main");
    await expect.poll(() => records.filter(record => record.type === "prompt").length).toBe(2);
    await main.fill("queued main prompt");
    await page.getByRole("radio", { name: /^(排队|排到下一轮)$/ }).click();
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await hub.store.pendingForBot("bot")).length).toBe(2);
    const before = (await hub.store.snapshot("owner", chat.id)).messages;
    const pending = await hub.store.pendingForBot("bot");
    await main.fill("Unsent main draft");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+K" : "Control+Shift+K");
    await expect(panel).toBeVisible();
    await ask("first fixture question");
    await expect(panel.getByText("Context: PARENT-MARKER-73", { exact: true })).toBeVisible();
    await ask("follow up");
    await expect(panel.getByText("Previous side question: first fixture question", { exact: true })).toBeVisible();

    await ask("hold-side");
    await expect.poll(() => records.filter(record => record.type === "btw").length).toBe(3);
    await panel.getByRole("button", { name: "停止侧边回答", exact: true }).click();
    await expect.poll(() => records.filter(record => record.type === "btw_cancel").length).toBe(1);
    await ask("hold-side while closing");
    await expect.poll(() => records.filter(record => record.type === "btw").length).toBe(4);
    await close();
    await expect(panel).toHaveCount(0);
    await expect.poll(() => records.filter(record => record.type === "btw_cancel").length).toBeGreaterThanOrEqual(2);
    await expect(main).toHaveValue("Unsent main draft");
    expect(await hub.store.pendingForBot("bot")).toEqual(pending);
    expect((await hub.store.snapshot("owner", chat.id)).messages).toEqual(before);
    expect((await parent())?.codexSessionId).toBe(session);
    expect(workers).toHaveLength(1);
    expect(records.filter(record => ["abort", "steer", "follow_up", "switch_session", "new_session"].includes(record.type))).toEqual([]);
    expect(records.filter(record => record.type === "btw").every(record => (record.value as { duringMain: boolean }).duringMain)).toBe(true);

    workers[0].send("finish-main");
    await expect.poll(() => records.filter(record => record.type === "prompt").length).toBe(3);
    await expect.poll(async () => (await hub.store.pendingForBot("bot")).length).toBe(0);
    await expect(main).toHaveValue("Unsent main draft");
    await sendMain("/side first question via command");
    await expect(input).toHaveValue("first question via command");
    expect(records.filter(record => record.type === "btw")).toHaveLength(4);
    await panel.getByRole("button", { name: "发送侧边问题", exact: true }).click();
    await expect(panel.getByText("Context: PARENT-MARKER-73", { exact: true })).toBeVisible();
    expect(records.filter(record => record.type === "prompt")).toHaveLength(3);
  } finally { await page.close(); await gateway.disconnect(); await adapter.destroy(); await hub.close(); }
});
