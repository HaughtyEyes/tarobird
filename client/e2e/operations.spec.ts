import { preparePairing } from "./fixtures/pairing-invite.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { UsageStore } from "../../src/state/usage-store.js";

test("operations preserves recorded totals and distinguishes unreported tokens and costs", async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "client-ops-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const channels: GatewayChannel[] = [];
  try {
    for (const engine of ["kimi", "deepseek", "claude", "codex"]) {
      const stateDir = path.join(root, engine); await mkdir(stateDir);
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine, locale: "zh" }));
      const usage = new UsageStore(stateDir);
      if (engine === "kimi") { await usage.recordUnmetered(); await usage.recordUnmetered(); }
      if (engine === "deepseek") await usage.record({ inputTokens: 1000, outputTokens: 500 });
      if (engine === "claude") await usage.record({ inputTokens: 2000, outputTokens: 300, costUsd: 0.125 });
      const secret = randomBytes(32).toString("base64url");
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [engine, `${engine} Bot`, hashSecret(secret)]);
      channels.push(await attachGateway({ stateDir, url: hub.url.replace("http", "ws") + "/instance", botId: engine, engine, secret,
        runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => ({ text: "unused" }) } }));
    }
    await expect.poll(async () => (await hub.store.bots("owner")).filter((bot) => bot.online).length).toBe(4);
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await clickAppAction(page, "运行状态", page.getByRole("button", { name: "运行状态", exact: true }));
    const bot = (engine: string) => page.locator(".operation-bot").filter({ has: page.getByText(`${engine} Bot`, { exact: true }) });
    await expect(bot("kimi")).toContainText("token 用量未知 · 费用未知 · 2 次用量未知");
    await expect(bot("kimi")).not.toContainText("0 tokens");
    await expect(bot("deepseek")).toContainText("1,500 tokens · 费用未知");
    await expect(bot("deepseek")).toContainText("美元预算无法约束其消耗");
    await expect(bot("claude")).toContainText("2,300 tokens · $0.1250");
    await expect(bot("codex")).toContainText("token 用量未知 · 费用未知");
    // Retain earlier-engine measurements when the same Bot now uses Kimi.
    await new UsageStore(path.join(root, "kimi")).record({ inputTokens: 50, outputTokens: 10, costUsd: 0.01 });
    await page.getByRole("button", { name: "刷新状态", exact: true }).click();
    await expect(bot("kimi")).toContainText("60 tokens · $0.0100 · 2 次用量未知");
    await expect(bot("kimi")).toContainText("累计记录不包含未上报的用量或费用");
    await page.screenshot({ path: info.outputPath("operations-desktop.png") });

    // Use the original pointer coordinates. Locator.click() would scroll a lost close button back into view.
    const panel = page.getByRole("dialog", { name: "运行状态", exact: true });
    const close = panel.getByRole("button", { name: "关闭运行状态", exact: true });
    const start = (await close.boundingBox())!;
    const viewport = (await panel.boundingBox())!;
    const lastAction = panel.locator(".operation-bot .op-restart").last();
    await expect(lastAction).not.toBeInViewport();
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, 4000);
    await expect(lastAction).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("operations-desktop-bottom.png") });
    await expect(close).toBeInViewport({ ratio: 1 });
    expect(await close.boundingBox()).toEqual(start);
    await expect(panel.getByRole("heading", { name: "运行状态", exact: true })).toBeInViewport();
    await page.mouse.click(start.x + start.width / 2, start.y + start.height / 2);
    await expect(panel).toHaveCount(0);
    await clickAppAction(page, "运行状态");
    await expect(panel.getByRole("button", { name: "刷新状态" })).toBeInViewport();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("dialog", { name: "运行状态" })).toBeInViewport();
    await expect(page.locator(".op-toggle")).toHaveCount(4);
    await expect(page.locator(".quick-actions .op-restart")).toHaveCount(0);
    await bot("kimi").locator(".op-toggle").click();
    await expect(bot("kimi").locator(".op-usage")).toContainText("60 tokens");
    await expect(bot("kimi")).toContainText("2 次用量未知");
    await bot("claude").locator(".op-toggle").click();
    await expect(bot("kimi").locator(".quick-actions")).toHaveCount(0);
    await expect(bot("claude").locator(".op-usage")).toContainText("$0.1250");
    await page.screenshot({ path: info.outputPath("operations-phone.png") });
    const restart = { phase: "waiting", canCancel: true, blockers: [{ type: "queue", count: 1 }], generation: "sample" };
    let reads = 0, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/bots/claude/restart", async route => {
      if (route.request().method() === "DELETE") {
        expect(route.request().postDataJSON()).toEqual({ generation: restart.generation });
        return route.fulfill({ json: { ...restart, phase: "cancelled", canCancel: false, blockers: null } });
      }
      expect(route.request().method()).toBe("GET");
      if (++reads === 1) return route.fulfill({ status: 503, json: { error: "unavailable" } });
      if (reads > 2) await held;
      await route.fulfill({ json: { ...restart, waitedSeconds: 8 } });
    });
    await page.route("**/api/ops", route => route.fulfill({ json: {
      hub: { uptimeSeconds: 60, memoryBytes: 1024, clients: 2 },
      instances: [
        { id: "claude", name: "claude Bot", model: "test-model-medium", online: 1, status: { activeTurns: 2, queued: 1, approvals: 1, usage: null }, restart },
        { id: "kimi", name: "kimi Bot", online: 1, status: null },
        { id: "codex", name: "codex Bot", online: 0 },
      ],
    } }));
    await page.getByRole("button", { name: "刷新状态", exact: true }).click();
    await expect(page.locator(".op-totals strong")).toHaveText(["2", "1", "1"]);
    await expect(bot("kimi").locator(".op-activity")).toHaveText("状态未知");
    await expect(bot("codex").locator(".op-activity")).toHaveText("离线");
    await expect(bot("claude").locator(".op-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(bot("claude").locator(".op-restart")).toHaveText("查看重启状态");
    await expect(bot("claude").getByText("取消等待并恢复派发")).toBeEnabled();
    await bot("codex").locator(".op-toggle").click();
    await expect(bot("codex").locator(".op-restart")).toBeDisabled();
    // Retry a failed status read even while the card is collapsed, then cancel during a slow read.
    const search = page.getByRole("button", { name: "搜索 Bot 名称或模型" });
    await search.click();
    const input = page.getByRole("searchbox", { name: "搜索 Bot 名称或模型" });
    await expect(input).toBeFocused();
    await input.fill("  MODEL-medium ");
    await expect(page.locator(".op-toggle:visible")).toHaveCount(1);
    await expect(bot("claude").locator(".op-identity small")).toContainText("test-model-medium");
    await input.fill("unknown-model");
    await expect(page.getByText("没有匹配的 Bot", { exact: true })).toBeVisible();
    await input.fill("CoDeX Bot");
    await expect(bot("codex").locator(".op-restart")).toBeVisible();
    await expect(bot("claude")).toBeHidden();
    await expect(page.locator(".op-totals strong")).toHaveText(["2", "1", "1"]);
    // Even an invisible row must keep getting restart updates without another overview fetch.
    await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    await input.press("Escape");
    await expect(search).toBeFocused();
    await expect(page.locator(".op-toggle:visible")).toHaveCount(3);
    await search.click();
    await expect(input).toHaveValue("");
    await input.fill("kimi");
    await page.evaluate(() => window.dispatchEvent(new Event("tarocub-native-back")));
    await expect(search).toBeFocused();
    await expect(bot("codex").locator(".op-toggle")).toHaveAttribute("aria-expanded", "true");
    await bot("claude").locator(".op-toggle").click();
    await expect(bot("claude")).toContainText("已等待 8 秒");
    await expect.poll(() => reads).toBe(3);
    page.once("dialog", dialog => { void dialog.accept(); });
    try {
      await bot("claude").getByRole("button", { name: "取消等待并恢复派发" }).click();
      await expect(bot("claude")).toContainText("已取消等待，恢复派发。");
    } finally { release(); }
    await page.waitForTimeout(2_000);
    await expect(bot("claude").locator(".op-restart")).toHaveText("空闲后重启");
    await expect(bot("claude").getByText("取消等待并恢复派发")).toHaveCount(0);
    expect(reads).toBe(3);
    await page.getByRole("button", { name: "查看 Hub 审计", exact: true }).click();
    await expect(page.getByRole("button", { name: "刷新状态", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("tarocub-native-back", { cancelable: true })))).toBe(true);
    await expect(page.getByRole("button", { name: "刷新状态", exact: true })).toBeVisible();
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("tarocub-native-back", { cancelable: true })))).toBe(true);
    await expect(page.getByRole("dialog", { name: "运行状态" })).toHaveCount(0);
  } finally { for (const channel of channels) await channel.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
