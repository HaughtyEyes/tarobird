import { newBotEngine } from "./fixtures/new-bot-engine.js";
import { test, expect, type Page } from "@playwright/test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });
async function fixture(page: Page, openSettings = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), "engine-path-ui-"));
  const executable = path.join(root, "Example CLI"); await writeFile(executable, "fixture; never run"); await chmod(executable, 0o700);
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist"), managedBots: { entrypoint: path.resolve("../dist/src/index.js"), env: { HOME: root, PATH: root, TAROBOT_MODEL_DISCOVERY: "0" } } });
  try {
    await hub.profile.update({ name: "Example host", revision: (await hub.profile.read()).revision });
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
    const open = async () => { await openWorkspacePage(page, "设置"); await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^引擎程序/ }).click(); };
    if (openSettings) await open();
    return { root, executable, hub, open, panel: page.locator(".engine-settings:visible"), dispose: async () => { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); } };
  } catch (error) { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); throw error; }
}
for (const endpoint of ["engines", "custom-agents"]) test(`settings navigation stays usable during a slow ${endpoint} read`, async ({ page }) => {
  const f = await fixture(page, false);
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  try {
    await page.route(url => url.pathname === `/api/settings/${endpoint}`, async route => {
      reads++;
      await gate.promise;
      await route.continue();
    });
    await f.open();
    await expect.poll(() => reads).toBe(1);
    const nav = page.getByRole("navigation", { name: "设置分类" });
    const general = nav.locator('[data-section="general"]');
    const close = page.getByRole("button", { name: "关闭设置", exact: true });
    const add = f.panel.getByRole("button", { name: "添加自定义 ACP Agent" });
    const refresh = f.panel.locator(".engine-refresh");
    await expect(endpoint === "engines" ? refresh : add).toBeDisabled();
    await expect(endpoint === "engines" ? add : refresh).toBeEnabled();
    await expect(general).toBeEnabled({ timeout: 1500 });
    await expect(close).toBeEnabled();
    await general.click();
    await expect(page.locator("#theme")).toBeVisible();
    await nav.locator('[data-section="engines"]').click();
    await expect(endpoint === "engines" ? refresh : add).toBeDisabled();
    await general.click();
    gate.resolve();
    await expect(page.locator(endpoint === "engines" ? ".engine-overview .engine-refresh" : ".preferences-dialog .custom-agents-settings button").first()).toBeEnabled();
    await expect(general).toHaveAttribute("aria-current", "page");
    await nav.locator('[data-section="engines"]').click();
    await expect(refresh).toBeEnabled();
    await expect(add).toBeEnabled();
    expect(reads).toBe(1);
  } finally { gate.resolve(); await f.dispose(); }
});

for (const fails of [false, true]) test(`engine re-detection keeps focus in an ACP draft when the read ${fails ? "fails" : "succeeds"}`, async ({ page }) => {
  const f = await fixture(page);
  const gate = Promise.withResolvers<void>();
  try {
    const detect = f.panel.locator(".engine-refresh");
    await expect(detect).toBeEnabled();
    const match = (url: URL) => url.pathname === "/api/settings/engines" && url.searchParams.has("refresh");
    await page.route(match, async route => {
      await gate.promise;
      if (fails) await route.fulfill({ status: 503, json: { error: "fixture_failed" } });
      else await route.continue();
    });
    const request = page.waitForRequest(req => match(new URL(req.url())));
    await detect.press("Enter");
    await request;
    await expect(detect).toBeDisabled();
    await f.panel.getByRole("button", { name: "添加自定义 ACP Agent", exact: true }).click();
    const name = f.panel.getByRole("textbox", { name: "显示名称", exact: true });
    await name.fill("Example");
    await expect(name).toBeFocused();
    gate.resolve();
    await expect(detect).toHaveText(fails ? "重新读取" : "重新检测");
    await expect(detect).toBeEnabled();
    await expect(name).toBeFocused();
    await page.keyboard.type(" Agent");
    await expect(name).toHaveValue("Example Agent");
  } finally { gate.resolve(); await f.dispose(); }
});

test("engine re-detection can finish offscreen without stealing focus, but saving and verifying still protect navigation", async ({ page }) => {
  const f = await fixture(page);
  const refresh = Promise.withResolvers<void>(), write = Promise.withResolvers<void>(), verify = Promise.withResolvers<void>();
  try {
    const nav = page.getByRole("navigation", { name: "设置分类" });
    const general = nav.locator('[data-section="general"]');
    const close = page.getByRole("button", { name: "关闭设置", exact: true });
    const detect = f.panel.locator(".engine-refresh");
    await expect(detect).toBeEnabled();
    await page.route(url => url.pathname === "/api/settings/engines", async route => {
      const query = new URL(route.request().url()).searchParams;
      if (route.request().method() === "PUT") await write.promise;
      else if (query.has("requestId")) await verify.promise;
      else if (query.has("refresh")) await refresh.promise;
      await route.continue();
    });
    await detect.click();
    await expect(detect).toBeDisabled();
    await expect(detect).toHaveText("正在读取…");
    await expect(general).toBeEnabled({ timeout: 1500 });
    await general.click();
    await page.locator("#theme").focus();
    refresh.resolve();
    await expect(page.locator(".preferences-dialog .engine-refresh")).toBeEnabled();
    await expect(page.locator("#theme")).toBeFocused();
    const engines = nav.locator('[data-section="engines"]');
    await engines.click();
    await expect(f.panel.locator(".engine-toolbar h3")).toBeFocused();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.locator(".engine-summary").click();
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Codex CLI 程序路径").fill(f.executable);
    const checking = page.waitForRequest(req => new URL(req.url()).pathname === "/api/settings/engines" && new URL(req.url()).searchParams.has("requestId"));
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(general).toBeDisabled();
    await expect(close).toBeDisabled();
    write.resolve();
    await checking;
    await expect(general).toBeDisabled();
    await expect(close).toBeDisabled();
    verify.resolve();
    await expect(row.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await expect(general).toBeEnabled();
    await close.click();
    await expect(nav).toBeHidden();
  } finally { refresh.resolve(); write.resolve(); verify.resolve(); await f.dispose(); }
});

test("closing settings during re-detection ignores a late failure after reopening", async ({ page }) => {
  const f = await fixture(page);
  const gate = Promise.withResolvers<void>();
  try {
    const match = (url: URL) => url.pathname === "/api/settings/engines" && url.searchParams.has("refresh");
    await page.route(match, async route => {
      await gate.promise;
      await route.fulfill({ status: 503, json: { error: "unavailable" } });
    });
    const pending = page.waitForRequest(req => match(new URL(req.url())));
    await f.panel.locator(".engine-refresh").click();
    await pending;
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(f.panel).toBeHidden();
    await f.open();
    await expect(f.panel.locator(".engine-refresh")).toBeEnabled();
    const late = page.waitForResponse(res => match(new URL(res.url())));
    gate.resolve();
    await late;
    await expect(f.panel.locator(".engine-refresh")).toHaveText("重新检测");
    await expect(f.panel.getByRole("alert")).toHaveCount(0);
    await expect(f.panel.locator(".engine-summary").first()).toBeEnabled();
  } finally { gate.resolve(); await f.dispose(); }
});

for (const width of [1360, 390, 320]) test(`manual paths, validation, reset and private host scope at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 960 }); const f = await fixture(page);
  try {
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await expect(row).toContainText(width === 1360 ? "未检测到" : "未检测到 CLI");
    if (width === 1360) await row.locator(".engine-summary").click();
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Codex CLI 程序路径").fill("~/codex");
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(f.panel.getByRole("alert")).toContainText("完整绝对路径");
    await row.getByLabel("Codex CLI 程序路径").fill(f.executable);
    await row.getByLabel("Codex CLI 程序路径").press("Enter");
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await expect(row).toContainText(width === 1360 ? "已检测到" : "已检测到 CLI"); await expect(row).toContainText("手动指定");
    await expect(f.panel).toContainText("已运行的 Bot 请在空闲后重启");
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await f.panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`engine-paths-${width}.png`) });
    await page.reload(); await waitForClientOnline(page); await f.open();
    if (width === 1360) await row.locator(".engine-summary").click();
    await expect(row).toContainText(f.executable);
    await row.getByRole("button", { name: "清除手动路径", exact: true }).click();
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await expect(row).toContainText(width === 1360 ? "未检测到" : "未检测到 CLI");
    expect(f.hub.engineSettings.status().engines.find(e => e.id === "codex")?.override).toBeNull();
    // Localization and the default theme share existing settings controls.
    if (width < 760) await page.getByRole("button", { name: "返回设置分类", exact: true }).click();
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^通用/ }).click();
    await page.locator("#theme").selectOption("dark"); await page.locator("#language").selectOption("en");
    if (width < 760) await page.getByRole("button", { name: "Back to settings categories", exact: true }).click();
    await page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: /^Engine programs/ }).click();
    await expect(row).toContainText(width === 1360 ? "Not detected" : "CLI not detected"); await expect(f.panel).toContainText("Paths belong to the host");
    await f.panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`engine-paths-en-dark-${width}.png`) });
  } finally { await f.dispose(); }
});
test("stale and lost save responses require read-back without repeating the write", async ({ page }) => {
  const f = await fixture(page);
  try {
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.locator(".engine-summary").click();
    await row.getByRole("button", { name: "指定路径", exact: true }).click(); await row.getByLabel("Codex CLI 程序路径").fill(f.executable);
    await f.hub.engineSettings.update({ engine: "kimi", path: f.executable, revision: "default", requestId: "other-device" }, apply => apply());
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(f.panel.getByRole("alert")).toContainText("设置已变化"); await expect(row.getByRole("button", { name: "保存路径", exact: true })).toBeDisabled();
    await f.panel.getByRole("button", { name: "放弃修改并重新读取", exact: true }).click();
    await row.getByRole("button", { name: "指定路径", exact: true }).click(); await row.getByLabel("Codex CLI 程序路径").fill(f.executable);
    let writes = 0;
    // The App's requests carry a query (includePi=1) since the Pi engine; match the path with or without one.
    await page.route("**/api/settings/engines*", async route => { if (route.request().method() !== "PUT") return route.continue(); writes++; await route.fetch(); await route.abort("failed"); });
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(f.panel.getByRole("alert")).toContainText("保存结果未确认"); expect(writes).toBe(1);
    expect(f.hub.engineSettings.status().engines.find(e => e.id === "codex")?.override).toBe(f.executable);
    await f.panel.getByRole("button", { name: "放弃修改并重新读取", exact: true }).click();
    await expect(row).toContainText("已检测到"); expect(writes).toBe(1);
  } finally { await f.dispose(); }
});
test("members cannot read private executable paths", async ({ page }) => {
  const f = await fixture(page);
  try {
    await f.hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    let requests = 0; await page.route("**/api/settings/engines*", route => { requests++; return route.continue(); });
    await page.reload(); await waitForClientOnline(page); await f.open();
    await expect(f.panel).toContainText("仅主机所有者可以查看和修改引擎路径。"); expect(requests).toBe(0);
  } finally { await f.dispose(); }
});

async function newBotPathSummary(page: Page, width: number) {
  if (width === 1360) return page.getByText("找不到引擎？检查 CLI 路径", { exact: true });
  await page.locator(".phone-engine-trigger").click();
  return page.getByRole("dialog", { name: "选择引擎", exact: true }).getByText("检查 CLI 路径", { exact: true });
}

for (const width of [1360, 390]) test(`IME confirmation does not save a path or submit the surrounding new-Bot form at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 960 });
  const f = await fixture(page, false);
  try {
    let writes = 0, creations = 0;
    await page.route("**/api/settings/engines*", route => { if (route.request().method() === "PUT") writes++; return route.continue(); });
    await page.route("**/api/bots", route => { if (route.request().method() === "POST") creations++; return route.fulfill({ status: 409, json: { error: "fixture" } }); });
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await (await newBotPathSummary(page, width)).click();
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    const input = row.getByLabel("Codex CLI 程序路径");
    await input.fill(f.executable);
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      await input.dispatchEvent("keydown", { key: "Enter", bubbles: true, ...composition });
      await expect(input).toBeEnabled();
      expect(writes).toBe(0); expect(creations).toBe(0);
      await expect(input).toBeVisible();
    }
    await input.press("Enter");
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    expect(writes).toBe(1); expect(creations).toBe(0);
  } finally { await f.dispose(); }
});
for (const width of [1360, 390]) test(`new Bot repairs a missing path without submitting on Enter at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 960 });
  const f = await fixture(page, false);
  try {
    let creations = 0;
    await page.route("**/api/bots", route => { if (route.request().method() === "POST") { creations++; return route.fulfill({ status: 409, json: { error: "fixture" } }); } return route.continue(); });
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    await (await newBotPathSummary(page, width)).click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Codex CLI 程序路径").fill(f.executable); await row.getByLabel("Codex CLI 程序路径").press("Enter");
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    if (width === 390) await page.getByRole("dialog", { name: "选择引擎", exact: true }).getByRole("button", { name: "返回", exact: true }).click();
    else await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await expect(page.getByLabel("Bot 名称", { exact: true })).toHaveValue("Example Bot");
    await expect(page.getByRole("button", { name: width === 390 ? "仅创建" : "创建 Bot", exact: true })).toBeEnabled(); expect(creations).toBe(0);
  } finally { await f.dispose(); }
});
test("refreshing paths keeps the selected engine and model in a new Bot", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    for (const engine of ["codex", "claude"] as const) await f.hub.engineSettings.update({ engine, path: f.executable, requestId: `seed-${engine}`, revision: f.hub.engineSettings.status().revision }, apply => apply());
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Claude");
    const engine = newBotEngine(page);
    await engine.selectOption("claude");
    const model = page.getByRole("combobox", { name: "模型", exact: true });
    const alternatives = await model.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
    await model.selectOption(alternatives.find(value => value !== "" && value !== "default") ?? alternatives[0]);
    const chosenModel = await model.inputValue();
    const effort = page.getByRole("combobox", { name: "推理强度（effort）", exact: true });
    const efforts = await effort.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
    await effort.selectOption(efforts.at(-1)!); const chosenEffort = await effort.inputValue();
    const permission = page.getByRole("combobox", { name: "权限与批准", exact: true });
    await permission.selectOption("normal");
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const row = f.panel.getByRole("region", { name: "Claude Code", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/bots/catalog");
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await refreshed;
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await engine.expectValue("claude");
    await expect(model).toHaveValue(chosenModel);
    await expect(effort).toHaveValue(chosenEffort); await expect(permission).toHaveValue("normal");
    await expect(page.getByLabel("Bot 名称", { exact: true })).toHaveValue("Example Claude");
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const cleared = page.waitForResponse(response => new URL(response.url()).pathname === "/api/bots/catalog");
    await row.getByRole("button", { name: "清除手动路径", exact: true }).click();
    await cleared;
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await engine.expectValue("codex");
    await expect(page.getByRole("button", { name: "创建 Bot", exact: true })).toBeEnabled();
  } finally { await f.dispose(); }
});
test("a pending path save prevents creating a Bot with the old path", async ({ page }) => {
  const f = await fixture(page, false);
  let release = () => {};
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const create = page.getByRole("button", { name: "创建 Bot", exact: true });
    await expect(create).toBeEnabled();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    let entered = () => {};
    const arrived = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/settings/engines*", async route => { if (route.request().method() === "PUT") { entered(); await gate; } await route.continue(); });
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await arrived;
    await expect(create).toBeDisabled();
    release();
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await expect(create).toBeEnabled();
  } finally { release(); await f.dispose(); }
});

test("cancel after an uncertain save leaves a visible recovery action", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const f = await fixture(page);
  try {
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Codex CLI 程序路径").fill(f.executable);
    await page.route("**/api/settings/engines*", route => route.request().method() === "PUT" ? route.abort("failed") : route.continue());
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(row.getByRole("alert")).toContainText("保存结果未确认");
    await row.getByRole("button", { name: "取消", exact: true }).click();
    const recovery = f.panel.getByRole("button", { name: "重新读取", exact: true });
    await expect(recovery).toBeInViewport(); await expect(f.panel.getByRole("alert")).toBeInViewport();
    await recovery.click(); await expect(row.getByRole("button", { name: "指定路径", exact: true })).toBeEnabled();
  } finally { await f.dispose(); }
});
test("path editing keeps keyboard focus and blocks creating from an unsaved draft", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const create = page.getByRole("button", { name: "创建 Bot", exact: true }); await expect(create).toBeEnabled();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true }), edit = row.getByRole("button", { name: "指定路径", exact: true });
    await edit.focus(); await edit.press("Enter");
    const input = row.getByLabel("Codex CLI 程序路径"); await expect(input).toBeFocused();
    await input.fill(f.executable + "-draft"); await expect(create).toBeDisabled();
    await input.press("Escape"); await expect(edit).toBeFocused(); await expect(create).toBeEnabled();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await page.route("**/api/bots", route => route.request().method() === "POST" ? route.abort("failed") : route.continue());
    await create.click(); await expect(page.getByRole("button", { name: "重试创建", exact: true })).toBeEnabled();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await expect(edit).toBeDisabled();
  } finally { await f.dispose(); }
});
test("damaged host settings offer actionable recovery without silently changing paths", async ({ page }) => {
  const f = await fixture(page);
  try {
    await writeFile(path.join(f.root, "engine-settings.json"), "broken", { mode: 0o600 });
    await f.panel.getByRole("button", { name: "重新检测", exact: true }).click();
    await expect(f.panel.getByRole("alert")).toContainText("engine-settings.json");
    await expect(f.panel.getByRole("alert")).toContainText("不要直接删除文件");
    await writeFile(path.join(f.root, "engine-settings.json"), JSON.stringify({ format: 1, revision: "repaired", paths: {}, receipts: [] }));
    await f.panel.getByRole("button", { name: "重新读取", exact: true }).click();
    await expect(f.panel.getByRole("alert")).toHaveCount(0);
    await expect(f.panel.getByRole("region", { name: "Codex", exact: true })).toContainText("未检测到");
  } finally { await f.dispose(); }
});

test("revoking ownership clears the private path draft and its unsaved guard", async ({ page }) => {
  const f = await fixture(page);
  try {
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.locator(".engine-summary").click();
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Codex CLI 程序路径").fill("   ");
    await expect(f.panel.getByRole("button", { name: "重新检测", exact: true })).toBeEnabled();
    await row.getByLabel("Codex CLI 程序路径").fill(f.executable);
    await expect(page.locator('.settings-unsaved-dot')).toHaveCount(1);
    await f.hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    for (const client of (f.hub as any).clients) client.ws.close();
    await expect(f.panel).toContainText("仅主机所有者可以查看和修改引擎路径。", { timeout: 15_000 });
    await expect(page.locator('.settings-unsaved-dot')).toHaveCount(0);
    await expect(f.panel.locator("input")).toHaveCount(0);
  } finally { await f.dispose(); }
});

test("a disappeared model is shown as unavailable without changing approval preferences", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    let missing = false;
    await page.route("**/api/bots/catalog*",async route => {
      const response = await route.fetch(), body = await response.json();
      if (missing) for (const engine of body.engines) if (engine.id === "codex") engine.models = engine.models.filter((model: { id: string }) => model.id !== "gpt-6.1-sol");
      await route.fulfill({ response, json: body });
    });
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const model = page.getByRole("combobox", { name: "模型", exact: true }), permission = page.getByRole("combobox", { name: "权限与批准", exact: true });
    await model.selectOption("gpt-6.1-sol"); await permission.selectOption("full-auto");
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click(); missing = true;
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("此前选择的模型或推理强度已不可用");
    await expect(model).toHaveValue("gpt-6.1-sol"); await expect(permission).toHaveValue("full-auto");
    await expect(page.getByRole("button", { name: "创建 Bot", exact: true })).toBeDisabled();
    await model.selectOption("");
    await expect(page.getByRole("button", { name: "创建 Bot", exact: true })).toBeEnabled();
    await expect(permission).toHaveValue("full-auto");
  } finally { await f.dispose(); }
});
const openNewBot = async (page: Page) => {
  await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "新建 Bot", exact: true }).or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
};
for (const endpoint of ["engines", "custom-agents"]) test(`desktop New Bot can close during a slow ${endpoint} read`, async ({ page }) => {
  const f = await fixture(page, false);
  const gate = Promise.withResolvers<void>();
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    const match = (url: URL) => url.pathname === `/api/settings/${endpoint}`;
    await page.route(match, async route => {
      await gate.promise;
      await route.continue();
    });
    await openNewBot(page);
    const dialog = page.getByRole("dialog", { name: "新建 Bot", exact: true });
    const create = dialog.getByRole("button", { name: "创建 Bot", exact: true });
    const close = dialog.locator("header > button");
    await dialog.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    await expect(create).toBeEnabled();
    const request = page.waitForRequest(req => match(new URL(req.url())));
    await dialog.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await request;
    await expect(create).toBeDisabled();
    await expect(close).toBeEnabled();
    await close.click();
    await expect(dialog).toHaveCount(0);
    gate.resolve();
    const response = await (await request).response();
    expect(response?.ok()).toBe(true);
  } finally { gate.resolve(); await f.dispose(); }
});

test("desktop New Bot shows the ordered branded engines and selects them by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const f = await fixture(page, false);
  try {
    const ids = ["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp", "opencode"];
    const engines = ids.map(id => ({
      id, available: id === "codex" || id === "claude", platformUnsupported: id === "antigravity" || undefined,
      models: [{ id: `${id}-default`, efforts: [""] }], defaultModel: `${id}-default`, defaultEffort: "",
    }));
    await page.route("**/api/bots/catalog?*", route => route.fulfill({ json: { engines } }));
    await openNewBot(page);
    const dialog = page.getByRole("dialog", { name: "新建 Bot", exact: true });
    const trigger = dialog.getByRole("button", { name: "引擎 Codex", exact: true });
    const menu = dialog.getByRole("menu", { name: "引擎", exact: true });
    await expect(dialog.getByLabel("模型", { exact: true })).toHaveValue("codex-default");
    await trigger.press("ArrowDown");
    const rows = menu.getByRole("menuitemradio");
    await expect(rows).toHaveText([
      "Codex", "Claude Code", /Antigravity.*当前系统暂不支持/, /Kimi.*未检测到 CLI/,
      /DeepSeek.*未检测到 CLI/, /Pi.*未检测到 CLI/, /oh-my-pi \(omp\).*未检测到 CLI/, /OpenCode.*未检测到 CLI/,
    ]);
    expect(await menu.locator("[data-model-brand]").evaluateAll(marks => marks.map(mark => mark.getAttribute("data-model-brand"))))
      .toEqual(["openai", "claude", "gemini", "kimi", "deepseek", "pi", "omp", "opencode"]);
    await expect(rows.nth(2)).toBeDisabled();
    await expect(rows.nth(3)).toBeDisabled();
    await expect(rows.first()).toHaveAttribute("aria-checked", "true");
    await expect(rows.first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(rows.nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(dialog.getByLabel("模型", { exact: true })).toHaveValue("claude-default");
    const selected = dialog.getByRole("button", { name: "引擎 Claude Code", exact: true });
    await expect(selected).toBeFocused();
    await selected.click();
    await expect(rows.nth(1)).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByRole("menuitem", { name: "添加其他 CLI ACP", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(selected).toBeFocused();
  } finally { await f.dispose(); }
});
test("re-detecting a newly installed CLI inside a new Bot refreshes its engine list", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await openNewBot(page);
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const engine = newBotEngine(page), create = page.getByRole("button", { name: "创建 Bot", exact: true });
    const missing = page.getByText("此主机尚未检测到支持的 AI CLI", { exact: false });
    await expect(missing).toBeVisible(); await expect(create).toBeDisabled();
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true });
    await expect(row).toContainText("未检测到 CLI");
    // The owner installs the CLI on the host while this dialog stays open.
    const cli = path.join(f.root, "codex"); await writeFile(cli, "fixture; never run"); await chmod(cli, 0o700);
    await f.panel.getByRole("button", { name: "重新检测", exact: true }).click();
    await expect(row).toContainText("已检测到 CLI");
    await engine.expectOptionEnabled("codex", true);
    await expect(missing).toHaveCount(0);
    await engine.expectValue("codex");
    await expect(page.getByLabel("Bot 名称", { exact: true })).toHaveValue("Example Bot");
    await expect(create).toBeEnabled();
  } finally { await f.dispose(); }
});
test("an engine detected on opening the path section keeps the engine and model already chosen", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    await openNewBot(page);
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const engine = newBotEngine(page), model = page.getByRole("combobox", { name: "模型", exact: true });
    await engine.expectValue("codex"); await engine.expectOptionEnabled("kimi", false);
    const initial = await model.inputValue();
    const alternatives = await model.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
    await model.selectOption(alternatives.find(value => value !== "" && value !== initial) ?? alternatives[0]);
    const chosen = await model.inputValue(); expect(chosen).not.toBe(initial);
    const cli = path.join(f.root, "kimi"); await writeFile(cli, "fixture; never run"); await chmod(cli, 0o700);
    // Opening the section reads the host; no path is edited or saved.
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await expect(f.panel.getByRole("region", { name: "Kimi", exact: true })).toContainText("已检测到 CLI");
    await engine.expectOptionEnabled("kimi", true);
    await engine.expectValue("codex"); await expect(model).toHaveValue(chosen);
    await expect(page.getByRole("button", { name: "创建 Bot", exact: true })).toBeEnabled();
    expect(f.hub.engineSettings.status().engines.find(item => item.id === "kimi")?.override).toBeNull();
  } finally { await f.dispose(); }
});
test("an unsaved path draft explains why creating is unavailable, also after its section is collapsed", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    await openNewBot(page);
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const create = page.getByRole("button", { name: "创建 Bot", exact: true }); await expect(create).toBeEnabled();
    const reason = page.getByText("CLI 路径有未保存的修改", { exact: false }); await expect(reason).toHaveCount(0);
    const summary = page.getByText("找不到引擎？检查 CLI 路径", { exact: true }); await summary.click();
    const row = f.panel.getByRole("region", { name: "Claude Code", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Claude Code CLI 程序路径").fill("/opt/tools/claude-draft");
    await expect(create).toBeDisabled(); await expect(reason).toBeVisible();
    await summary.click(); // collapsed: the draft stays mounted but hidden
    await expect(page.getByLabel("Claude Code CLI 程序路径")).toBeHidden();
    await expect(create).toBeDisabled(); await expect(reason).toBeVisible();
    const described = await create.getAttribute("aria-describedby");
    expect(described).toBeTruthy(); await expect(page.locator(`[id="${described}"]`)).toContainText("CLI 路径有未保存的修改");
    await summary.click();
    await row.getByRole("button", { name: "取消", exact: true }).click();
    await expect(reason).toHaveCount(0); await expect(create).toBeEnabled();
    expect(await create.getAttribute("aria-describedby")).toBeNull();
  } finally { await f.dispose(); }
});
test("a path saved after a failed first engine read still applies the engine defaults", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    const engine = newBotEngine(page), model = page.getByRole("combobox", { name: "模型", exact: true }), effort = page.getByRole("combobox", { name: "推理强度（effort）", exact: true });
    await openNewBot(page);
    await engine.expectValue("codex"); await expect(model.locator("option")).not.toHaveCount(0);
    const defaults = { model: await model.inputValue(), effort: await effort.inputValue() };
    await page.keyboard.press("Escape"); await expect(engine.control).toHaveCount(0);
    let fail = true;
    await page.route("**/api/bots/catalog*",route => fail ? route.fulfill({ status: 500, json: { error: "fixture" } }) : route.continue());
    await openNewBot(page);
    await expect(page.getByText("暂时无法读取可用引擎，请重试。", { exact: true })).toBeVisible();
    fail = false;
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    const row = f.panel.getByRole("region", { name: "Kimi", exact: true });
    await row.getByRole("button", { name: "指定路径", exact: true }).click();
    await row.getByLabel("Kimi CLI 程序路径").fill(f.executable); await row.getByLabel("Kimi CLI 程序路径").press("Enter");
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await engine.expectValue("codex"); await engine.expectOptionEnabled("kimi", true);
    await expect(model).toHaveValue(defaults.model); await expect(effort).toHaveValue(defaults.effort);
  } finally { await f.dispose(); }
});
test("a detection during an uncertain creation does not reload the engine list under the frozen request", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "codex", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    let catalogReads = 0; page.on("request", request => { if (new URL(request.url()).pathname === "/api/bots/catalog") catalogReads++; });
    await openNewBot(page);
    await page.getByLabel("Bot 名称", { exact: true }).fill("Example Bot");
    const engine = newBotEngine(page); await engine.expectValue("codex");
    await page.route("**/api/bots", route => route.request().method() === "POST" ? route.abort("failed") : route.continue());
    await page.getByRole("button", { name: "创建 Bot", exact: true }).click();
    const retry = page.getByRole("button", { name: "重试创建", exact: true }); await expect(retry).toBeEnabled();
    const before = catalogReads;
    const cli = path.join(f.root, "kimi"); await writeFile(cli, "fixture; never run"); await chmod(cli, 0o700);
    await page.getByText("找不到引擎？检查 CLI 路径", { exact: true }).click();
    await expect(f.panel.getByRole("region", { name: "Kimi", exact: true })).toContainText("已检测到 CLI");
    await page.waitForTimeout(500);
    expect(catalogReads).toBe(before);
    await engine.expectValue("codex"); await expect(retry).toBeEnabled();
  } finally { await f.dispose(); }
});

for (const context of ["settings", "new Bot"] as const) for (const width of [390, 1360]) test(`path feedback stays with the action and restores focus in ${context} at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 }); const f = await fixture(page, false);
  try {
    await f.hub.engineSettings.update({ engine: "deepseek", path: f.executable, requestId: "seed", revision: "default" }, apply => apply());
    if (context === "settings") await f.open();
    else { await openNewBot(page); await (await newBotPathSummary(page, width)).click(); }
    const row = f.panel.getByRole("region", { name: "DeepSeek", exact: true }), edit = row.getByRole("button", { name: "指定路径", exact: true });
    if (context === "settings" && width === 1360) await row.locator(".engine-summary").click();
    let failWrite = true, failRead = false, writes = 0;
    await page.route("**/api/settings/engines*", route => {
      if (route.request().method() === "PUT") { writes++; if (failWrite) return route.abort("failed"); }
      else if (failRead) return route.abort("failed");
      return route.continue();
    });
    const clear = row.getByRole("button", { name: "清除手动路径", exact: true });
    await clear.focus(); await clear.press("Enter");
    const recovery = row.getByRole("button", { name: "重新读取", exact: true });
    await expect(recovery).toBeInViewport({ ratio: 1 }); await expect(recovery).toBeFocused();
    await expect(row.getByRole("alert")).toBeInViewport(); await expect(edit).toBeDisabled(); expect(writes).toBe(1);
    await recovery.press("Enter"); await expect(edit).toBeFocused();
    expect(writes).toBe(1); await expect(row).toContainText(f.executable);
    // Cancelling an uncertain editor save retains recovery in the same card.
    await edit.press("Enter"); await row.getByLabel("DeepSeek CLI 程序路径").fill(f.executable + "-changed");
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    await expect(row.getByRole("button", { name: "放弃修改并重新读取", exact: true })).toBeFocused();
    await row.getByRole("button", { name: "取消", exact: true }).click();
    await expect(recovery).toBeInViewport({ ratio: 1 }); await expect(recovery).toBeFocused();
    await recovery.press("Enter"); await expect(edit).toBeFocused(); expect(writes).toBe(2);
    failWrite = false;
    await clear.focus(); await clear.press("Enter"); await expect(edit).toBeFocused();
    await expect(row.getByRole("status")).toContainText("已保存并核实");
    expect(f.hub.engineSettings.status().engines.find(e => e.id === "deepseek")?.override).toBeNull();
    // A re-detect error keeps recovery beside the original control.
    const redetect = f.panel.getByRole("button", { name: "重新检测", exact: true });
    failRead = true; await redetect.focus(); await redetect.press("Enter");
    const reload = f.panel.getByRole("button", { name: "重新读取", exact: true });
    // At the scroll boundary Chromium can clip a fractional CSS pixel: with the Pi row in the list it measured
    // 0.9896 at 1360px, about a third of a pixel on this button. Up to one pixel is allowed.
    await expect(reload).toBeInViewport({ ratio: 0.97 }); await expect(reload).toBeFocused();
    await expect(f.panel.getByRole("alert")).toBeInViewport();
    failRead = false; await reload.press("Enter"); await expect(redetect).toBeFocused(); expect(writes).toBe(3);
  } finally { await f.dispose(); }
});

for (const width of [320, 390]) test(`new Bot path controls keep phone target sizes and warning styling at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 }); const f = await fixture(page, false);
  try {
    await openNewBot(page);
    const summary = await newBotPathSummary(page, width);
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44); await summary.click();
    const row = f.panel.getByRole("region", { name: "Codex", exact: true }), edit = row.getByRole("button", { name: "指定路径", exact: true });
    expect((await edit.boundingBox())!.height).toBeGreaterThanOrEqual(44); await edit.click();
    const input = row.getByLabel("Codex CLI 程序路径"); await input.fill("~/codex");
    expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await input.evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    await row.getByRole("button", { name: "保存路径", exact: true }).click();
    const alert = row.getByRole("alert"); await expect(alert).toContainText("完整绝对路径");
    const colors = await alert.evaluate(element => ({ background: getComputedStyle(element).backgroundColor, text: getComputedStyle(element).color, body: getComputedStyle(document.body).color }));
    expect(colors.background).not.toBe("rgba(0, 0, 0, 0)"); expect(colors.text).not.toBe(colors.body);
    expect((await row.getByRole("button", { name: "取消", exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath(`new-bot-path-error-${width}.png`) });
  } finally { await f.dispose(); }
});

test("explains dangling symlinks, version/rule metadata, and offers confirmed one-click adoption of a terminal path", async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 960 });
  const f = await fixture(page, false);
  try {
    // Create a dangling symlink on PATH for DeepSeek (`dsh`), and a real executable outside PATH.
    const danglingTarget = path.join(f.root, "removed-node/bin/dsh");
    const danglingLink = path.join(f.root, "dsh");
    await symlink(danglingTarget, danglingLink);
    const manualDir = path.join(f.root, "manual-node/bin");
    await mkdir(manualDir, { recursive: true });
    const realDsh = path.join(manualDir, "dsh");
    await writeFile(realDsh, "#!/bin/sh\necho 'dsh 0.9.4'\n");
    await chmod(realDsh, 0o700);

    // Augment GET /api/settings/engines so DeepSeek reports both the dangling symlink and the terminal-only path.
    let adopted = false;
    await page.route("**/api/settings/engines*", async route => {
      if (route.request().method() === "PUT") {
        adopted = true;
        return route.continue();
      }
      const response = await route.fetch();
      const body = await response.json();
      if (!adopted) {
        for (const eng of body.engines) {
          if (eng.id === "deepseek") {
            eng.danglingLinks = [{ linkPath: danglingLink, targetPath: danglingTarget }];
            eng.terminalExecutable = realDsh;
          }
          if (eng.id === "codex") {
            eng.available = true;
            eng.executable = f.executable;
            eng.rule = "package-manager";
            eng.version = "codex 1.4.2";
          }
          if (eng.id === "pi") {
            eng.source = "auto";
            eng.override = null;
            eng.available = true;
            eng.executable = f.executable;
            eng.rule = "known-directory";
          }
        }
      }
      return route.fulfill({ response, json: body });
    });

    await f.open();
    const codexRow = f.panel.getByRole("region", { name: "Codex", exact: true });
    await expect(codexRow.locator(".engine-summary .engine-version")).toHaveText("1.4.2");
    await codexRow.locator(".engine-summary").click();
    await expect(codexRow).toContainText("自动检测 · 包管理器全局目录");
    await expect(codexRow).toContainText("版本：codex 1.4.2");

    const piRow = f.panel.getByRole("region", { name: "Pi", exact: true });
    await piRow.locator(".engine-summary").click();
    await expect(piRow).toContainText("自动检测 · 常见安装目录");
    await expect(piRow).not.toContainText("手动指定");

    const dshRow = f.panel.getByRole("region", { name: "DeepSeek", exact: true });
    await expect(dshRow).toContainText(`${danglingLink} 指向的 ${danglingTarget} 已不存在`);
    await expect(dshRow).toContainText("主机默认 PATH 未找到，但终端可找到");
    await expect(dshRow).toContainText(realDsh);

    // One-click adopt requires explicit confirmation before saving.
    await dshRow.getByRole("button", { name: "采用终端路径", exact: true }).click();
    await expect(dshRow).toContainText("确认采用终端路径");
    await dshRow.getByRole("button", { name: "确认采用", exact: true }).click();
    await expect(f.panel.getByText("已保存并核实。", { exact: true })).toBeVisible();
    await expect(dshRow.locator(".engine-status")).toHaveText("已检测到");
    await expect(dshRow).toContainText("手动指定");
    expect(f.hub.engineSettings.status().engines.find(e => e.id === "deepseek")?.override).toBe(realDsh);
  } finally { await f.dispose(); }
});

test("desktop engine overview keeps missing installations closed and repairs a lost override only after confirmation", async ({ page }) => {
  const f = await fixture(page, false);
  try {
    const saved = path.join(f.root, "old manual path");
    await writeFile(saved, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await f.hub.engineSettings.update({ engine: "kimi", path: saved, requestId: "seed", revision: "default" }, apply => apply());
    await rm(saved);
    let writes = 0, scans = 0;
    await page.route("**/api/settings/engines*", async route => {
      if (route.request().method() === "PUT") { writes++; return route.continue(); }
      if (new URL(route.request().url()).searchParams.has("refresh")) scans++;
      const response = await route.fetch();
      const body = await response.json();
      const kimi = body.engines.find((row: { id: string }) => row.id === "kimi");
      if (kimi.override === saved) kimi.terminalExecutable = f.executable;
      await route.fulfill({ response, json: body });
    });
    await f.open();
    const panel = f.panel, row = panel.getByRole("region", { name: "Kimi", exact: true });
    await expect(panel.locator(".engine-summary")).toHaveCount(8);
    await expect(panel.locator(".engine-name .bot-brand-icon").first()).toHaveCSS("width", "20px");
    await expect(panel.locator(".engine-summary").last()).toHaveCSS("min-height", "44px");
    await expect(panel.locator(".engine-summary[aria-expanded=true]")).toHaveCount(1);
    await expect(panel.locator(".engine-path-card").first()).toHaveAccessibleName("Kimi");
    await expect(panel.locator(".engine-toolbar")).toContainText("Example host");
    await expect(row.locator(".engine-problem")).toHaveText("手动路径失效");
    await expect(row.locator(".engine-path-value")).toHaveText([saved, f.executable]);
    expect(scans).toBe(0);
    await row.locator(".engine-summary").press("Enter");
    await expect(row.locator(".engine-path-details")).toBeHidden();
    await panel.getByRole("button", { name: "重新检测", exact: true }).click();
    await expect(row.locator(".engine-path-details")).toBeVisible();
    expect(scans).toBe(1);
    const adopt = row.getByRole("button", { name: "采用终端路径", exact: true });
    await adopt.click();
    await row.getByRole("button", { name: "取消", exact: true }).click();
    expect(writes).toBe(0);
    expect(f.hub.engineSettings.status().engines.find(e => e.id === "kimi")?.override).toBe(saved);
    await adopt.click();
    await row.getByRole("button", { name: "确认采用", exact: true }).click();
    await expect(row.getByRole("status")).toContainText("已保存并核实");
    await expect(row.getByRole("button", { name: "指定路径", exact: true })).toBeFocused();
    await expect(row.locator(".engine-status")).toHaveText("已检测到");
    await expect(panel.locator(".engine-attention")).toHaveCount(0);
    expect(writes).toBe(1);
    expect(f.hub.engineSettings.status().engines.find(e => e.id === "kimi")?.override).toBe(f.executable);
  } finally { await f.dispose(); }
});
