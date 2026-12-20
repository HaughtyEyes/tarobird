import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { newBotEngine } from "./fixtures/new-bot-engine.js";

test.use({ serviceWorkers: "block", viewport: { width: 1240, height: 816 } });

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.profile.update({ name, revision: (await hub.profile.read()).revision });
  if (add) await clickAppAction(page, "连接另一台主机");
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await showDisconnectedBots(page);
  await waitForClientOnline(page);
}

test("desktop creation switches hosts in place and keeps same-name Bots, workspaces and new Bot writes scoped", async ({ page }, info) => {
  test.setTimeout(85_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "creation-hosts-"));
  const start = (name: string, origins?: string[]) => HubServer.start({
    stateDir: path.join(root, name), clientDir: path.resolve("dist"), origins,
    managedBots: {
      entrypoint: path.resolve("../tests/fixtures/managed-bot-worker.mjs"),
      env: { HOME: root, PATH: root, CODEX_EXECUTABLE: process.execPath, CLAUDE_EXECUTABLE: process.execPath, TAROBOT_MODEL_DISCOVERY: "0" },
      cliWatch: { enabled: false },
    },
  });
  const a = await start("a");
  const b = await start("b", [a.url]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const names = ["Astra", "Opus", "尼奥", "视觉设计", "代码助手", "资料整理", "项目经理", "文稿校对",
      "翻译助手", "调研助手", "开发助手", "测试助手", "会议助手", "素材库", "运营助手", "视频制作"];
    const models = ["gpt-6.2-astra", "claude-opus-4-8", "gpt-6.2-sol", "gemini-3.1-pro", "deepseek-chat", "kimi-k2.5", "claude-sonnet-4-6", "gpt-6.2-sol"];
    for (const hub of [a, b]) {
      for (const [i, name] of names.slice(0, hub === a ? 16 : 3).entries()) {
        const model = models[i % models.length]!;
        const engine = model.startsWith("claude") ? "claude" : model.startsWith("gemini") ? "antigravity" :
          model.startsWith("deepseek") ? "deepseek" : model.startsWith("kimi") ? "kimi" : "codex";
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online,engine,model) VALUES(?,?,'fixture',1,?,?)",
          ["bot_" + i, name, engine, model]);
      }
    }
    await a.savedWorkspaces.add("owner", { path: root, name: "仅在甲机" });
    await pair(page, a, "工作站甲");
    await pair(page, b, "工作站乙", true);
    const workspace = page.locator(".host-workspace:not([hidden])");
    await workspace.locator(".sidebar").getByRole("button", { name: "按 Bot", exact: true }).click();
    const id = "hub_" + createHash("sha256").update(Buffer.from(a.auth.publicKey, "base64")).digest("hex");
    await workspace.locator(`[data-host-id="${id}"] .bot-tree[data-bot-id="bot_0"]`).getByRole("button", { name: "为 Astra 新建对话", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新建对话", exact: true });
    const rail = dialog.locator(".creation-host-rail");
    const host = (name: string) => rail.getByRole("button", { name: new RegExp(name) });
    const grid = dialog.locator(".conversation-bot-grid");
    const search = dialog.getByPlaceholder("搜索 Bot 名称或模型");
    const title = dialog.getByPlaceholder("为这段对话起个名字");
    const submit = dialog.getByRole("button", { name: "创建对话", exact: true });
    await expect(host("工作站甲")).toHaveAttribute("aria-pressed", "true");
    await expect(grid.getByRole("checkbox")).toHaveCount(16);
    await expect(grid.getByRole("checkbox", { name: "Astra" })).toBeChecked();
    await expect(grid.locator(".profile-avatar").first()).toHaveCSS("width", "28px");
    await expect.poll(() => grid.evaluate(el => [...el.children].filter(child => {
      const rect = child.getBoundingClientRect(), area = el.getBoundingClientRect();
      return rect.top >= area.top - 0.5 && rect.bottom <= area.bottom + 0.5;
    }).length)).toBe(12);
    await page.screenshot({ path: info.outputPath("grid.png"), animations: "disabled" });
    await grid.hover();
    await page.mouse.wheel(0, 350);
    await expect.poll(() => grid.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await page.mouse.wheel(0, -350);
    await expect.poll(() => grid.evaluate(el => el.scrollTop)).toBe(0);
    const positions = () => dialog.evaluate(el => [el, el.querySelector("header button")!, ...el.querySelectorAll(".creation-host-rail button")].map(x => [x.getBoundingClientRect().x, x.getBoundingClientRect().y]));
    const startPositions = await positions();
    await search.click();
    const checkFocus = async () => {
      await expect(search).toBeFocused();
      await expect(search).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(search).toHaveCSS("outline-style", "none");
      await expect(search).toHaveCSS("box-shadow", "none");
      await expect(dialog.locator(".conversation-bot-search")).toHaveCSS("outline-style", "solid");
    };
    await checkFocus();
    await search.fill("nomatches_1076");
    await expect(grid).toHaveCount(0);
    expect(await positions()).toEqual(startPositions);
    await dialog.getByRole("button", { name: "清除搜索" }).click();
    await search.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await checkFocus();
    await search.fill("尼奥");
    await expect(grid.getByRole("checkbox")).toHaveCount(1);
    await expect(submit).toBeDisabled();
    await search.fill("GpT");
    await expect(grid.getByRole("checkbox")).toHaveCount(6);
    await title.fill("跨主机新对话");
    await dialog.getByText("仅在甲机", { exact: true }).click();
    await host("工作站乙").click();
    await expect(host("工作站乙")).toHaveAttribute("aria-pressed", "true");
    expect(await positions()).toEqual(startPositions);
    await expect(title).toHaveValue("跨主机新对话");
    await expect(dialog.getByText("仅在甲机", { exact: true })).toHaveCount(0);
    await expect(grid.getByRole("checkbox")).toHaveCount(3);
    await expect(grid.getByRole("checkbox", { name: "Astra" })).not.toBeChecked();
    await expect(submit).toBeDisabled();
    await grid.getByRole("checkbox", { name: "Astra" }).check();
    await submit.click();
    await expect(page.getByRole("heading", { name: "跨主机新对话", exact: true })).toBeVisible();
    await expect(workspace.getByRole("textbox", { name: "消息", exact: true })).toBeFocused();
    expect(await a.store.conversations("owner")).toHaveLength(0);
    expect((await b.store.conversations("owner")).map(c => c.botIds)).toEqual([["bot_0"]]);

    await clickAppAction(page, "新建对话");
    await host("自动选择主机").click();
    await expect(dialog.locator(".lb-auto-form")).toBeVisible();
    await host("工作站甲").click();
    await expect(grid.getByRole("checkbox")).toHaveCount(16);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await clickAppAction(page, "新建 Bot");
    const form = page.getByRole("dialog", { name: "新建 Bot", exact: true });
    const field = form.getByLabel("Bot 名称", { exact: true });
    await field.fill("代码审阅");
    const target = form.locator(".creation-host-rail").getByRole("button", { name: /工作站甲/ });
    await target.click();
    await expect(target).toHaveAttribute("aria-pressed", "true");
    await expect(field).toHaveValue("代码审阅");
    const engine = newBotEngine(form);
    await expect(engine.control).toBeEnabled();
    await engine.control.click();
    await expect(form.getByRole("menuitemradio")).toHaveCount(8);
    await expect(form.getByRole("menuitem", { name: /添加其他 CLI/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath("engines.png"), animations: "disabled" });
    await form.getByRole("menuitemradio", { name: /^Claude Code/ }).click();
    await engine.expectValue("claude");
    await expect(form.getByRole("checkbox", { name: "作为幕僚长", exact: true })).not.toBeChecked();
    await form.getByRole("button", { name: "创建 Bot", exact: true }).click();
    await expect(form.getByText("Bot 已上线，可以开始对话。", { exact: true })).toBeVisible();
    await form.getByRole("button", { name: "开始对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "与 代码审阅 的新对话", exact: true })).toBeVisible();
    const bots = (await a.store.bots("owner")).filter(bot => bot.name === "代码审阅");
    expect(bots).toHaveLength(1);
    expect(bots[0]?.engine).toBe("claude");
    expect((await a.store.conversations("owner")).map(c => c.botIds)).toEqual([[bots[0]!.id]]);
    expect(await b.store.bots("owner")).toHaveLength(3);
    expect(await b.store.conversations("owner")).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([a.close(), b.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop restores the selected inbox and draft before another Host finishes probing", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "inbox-start-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    for (const [hub, id] of [[a, "slow"], [b, "ready"]] as const) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,'fixture',1)", [id, id]);
      await hub.store.createConversation("owner", [id], id + "-cache", id + "-first");
    }
    await pair(page, a, "一号");
    await pair(page, b, "二号", true);
    const active = page.locator(".host-workspace:not([hidden])");
    const row = active.locator(".sidebar").getByText("ready-cache", { exact: true }).first();
    await row.click();
    const message = active.getByRole("textbox", { name: "消息", exact: true });
    await message.fill("本地草稿");
    await message.blur();
    const selected = await active.getAttribute("data-active-host");
    // Hold the probe even past its network timeout. The cached inbox must be
    // usable before route selection settles, independently of machine speed.
    await page.addInitScript(origin => {
      const fetchOriginal = window.fetch;
      window.fetch = async (request, init) => {
        if (String(request) === origin + "/health" && !(window as any).probeReleased) {
          (window as any).probeHeld = true;
          await new Promise<void>(resume => { (window as any).resumeProbe = resume; });
        }
        return fetchOriginal(request, init);
      };
    }, a.url);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => (window as any).probeHeld);
    await expect(row).toBeVisible();
    await expect(active).toHaveAttribute("data-active-host", selected!);
    await expect(message).toHaveValue("本地草稿");
    await message.fill("继续编辑草稿");
    await page.evaluate(() => { (window as any).probeReleased = true; (window as any).resumeProbe(); });
    await expect(active.locator(".sidebar").getByText("slow-cache", {exact: true}).first()).toBeVisible();
    await expect(message).toHaveValue("继续编辑草稿");
  } finally {
    await page.close(); await b.close(); await a.close();
    await rm(root, { recursive: true, force: true });
  }
});
