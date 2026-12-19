import { openComputer } from "./fixtures/desktop-actions.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSettings, closeSettings, openDevicePairing, closeDevicePairing, backToComputer, backToDevices, routeRow } from "./fixtures/settings.js";
import { enterMobileChat, mobileChatAction, mobileHome, openWorkspacePage, showDisconnectedBots } from "./fixtures/mobile.js";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";

test("desktop settings return focus without a pointer ring and retain keyboard navigation", async ({ page, browserName }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "settings-focus-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    await hub.store.createConversation("owner", ["alpha"], "焦点回归", "focus");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await expect(page.locator(".connection-pill.online")).toHaveCount(1);
    const gear = page.getByRole("button", { name: "设置", exact: true });
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const nextControl = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
    const previousControl = browserName === "webkit" && process.platform === "darwin" ? "Alt+Shift+Tab" : "Shift+Tab";
    for (const palette of ["mono", "cli"]) {
      await page.evaluate(value => { document.documentElement.dataset.palette = value; }, palette);
      await gear.click();
      const close = settings.getByRole("button", { name: "关闭设置", exact: true });
      await expect(close).toBeFocused();
      await expect(close).toHaveCSS("outline-style", "none");
      await close.click();
      await expect(gear).toBeFocused();
      await expect(gear).toHaveCSS("outline-style", "none");
      // A browser window round trip exercises retained focus; this is not a
      // substitute for native macOS Dock/tray activation acceptance.
      const other = await page.context().newPage();
      await other.bringToFront(); await page.bringToFront(); await other.close();
      await expect(gear).toBeFocused();
      await expect(gear).toHaveCSS("outline-style", "none");
      await page.keyboard.press(previousControl);
      await page.keyboard.press(nextControl);
      await expect(gear).toBeFocused();
      await expect(gear).toHaveCSS("outline-style", "solid");
      await expect(gear).toHaveCSS("outline-width", "2px");
      await page.keyboard.press("Enter");
      await expect(settings).toBeVisible();
      await expect(close).toBeFocused();
      await expect(close).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Escape");
      await expect(gear).toBeFocused();
      await expect(gear).toHaveCSS("outline-style", "solid");
      // A pointer action must clear an earlier keyboard ring as well.
      await gear.click(); await close.click();
      await expect(gear).toBeFocused();
      await expect(gear).toHaveCSS("outline-style", "none");
    }
    await page.screenshot({ path: info.outputPath("settings-pointer-return.png") });
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("switching to the plugin marketplace keeps the desktop settings dialog and navigation in place", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "settings-marketplace-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await openSettings(page, "general");
    const navigation = page.getByRole("navigation", { name: "设置分类" });
    const dialog = page.locator("dialog.preferences-dialog[open]");
    await expect(navigation.locator('[data-section="plugins"]')).toHaveCount(1);
    await expect(navigation).toHaveCSS("width", "208px");
    await expect(navigation.locator('[data-section="general"] strong')).toHaveCSS("font-size", "14px");
    await expect(navigation.locator('[data-section="general"] > svg:first-child')).toHaveCSS("width", "18px");
    const divided = await navigation.locator("button").evaluateAll(buttons =>
      buttons.filter(button => getComputedStyle(button, "::before").height === "1px").map(button => button.dataset.section));
    expect(divided).toEqual(["engines", "workbench", "voice", "about"]);
    await expect(dialog.getByText("扩展与插件", { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "打开插件市场", exact: true })).toHaveCount(0);
    await dialog.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
    for (const viewport of [{ width: 1360, height: 900 }, { width: 1024, height: 700 }]) {
      await page.setViewportSize(viewport);
      const dialogBounds = await dialog.boundingBox();
      const navigationBounds = await navigation.boundingBox();
      for (const section of ["plugins", "general"]) {
        const button = navigation.locator(`[data-section="${section}"]`);
        await button.click();
        await expect(button).toHaveAttribute("aria-current", "page");
        await expect(button).toHaveCSS("box-shadow", "none");
        expect(await button.evaluate(node => getComputedStyle(node, "::after").width)).toBe("3px");
        expect(await navigation.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await expect.poll(() => dialog.boundingBox()).toEqual(dialogBounds);
        await expect.poll(() => navigation.boundingBox()).toEqual(navigationBounds);
        if (section === "plugins") {
          const content = dialog.locator(".settings-content");
          await expect(content.locator(".plugins-view")).toBeVisible();
          expect(await content.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        }
      }
    }
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function dragSettings(page: Page, dialog: Locator, fixed: boolean, dx = 100, dy = 24) {
  await dialog.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => undefined))));
  const before = (await dialog.boundingBox())!, header = (await dialog.locator(":scope>header").boundingBox())!;
  await page.mouse.move(header.x + header.width / 2, header.y + header.height / 2);
  await page.mouse.down(); await page.mouse.move(header.x + header.width / 2 + dx, header.y + header.height / 2 + dy, { steps: 8 }); await page.mouse.up();
  const after = (await dialog.boundingBox())!;
  expect(after.x - before.x).toBeCloseTo(fixed ? 0 : dx, 0);
  expect(after.y - before.y).toBeCloseTo(fixed ? 0 : dy, 0);
  await expect(dialog).not.toHaveAttribute("data-dragging", "true");
}

for (const phone of [false, true]) test(`connection shortcuts and settings category share the guarded route editor (${phone ? "phone" : "desktop"})`, async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "connection-navigation-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    await hub.profile.update({ name: "工作电脑", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    await hub.store.createConversation("owner", ["alpha"], "设置回归", "settings");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await openWorkspacePage(page, "设置");
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^设备与网络/ }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    // The main Settings page fills the desktop window. Only its nested
    // desktop dialogs still move inside the window.
    if (!phone) {
      await expect(settings).toHaveClass(/desktop-preferences/);
      expect(await settings.boundingBox()).toEqual({ x: 0, y: 0, ...page.viewportSize() });
    }
    await dragSettings(page, settings, true);
    const networkPage = settings.getByRole("region", { name: "设备与网络", exact: true }).first();
    const computer = page.locator(".network-page .network-member[data-host-key]"), detail = page.locator(".network-detail");
    await expect(computer).toHaveCount(1); await expect(computer).toContainText("已连接");
    await openComputer(page, "工作电脑");
    // A web renderer cannot view screens, so it lists no Screen control page.
    await expect(detail.getByRole("button", { name: /^屏幕控制设置/ })).toHaveCount(0);
    const routes = routeRow(page, "lan"); await routes.click();
    const child = page.locator(".computer-route"), direct = child.getByLabel("主机的直连地址（可选）", { exact: true });
    await expect(child).toBeVisible(); await expect(detail).toBeHidden();
    await expect(direct).toHaveValue(hub.url); await direct.fill("invalid-address");
    await child.getByRole("button", { name: "保存线路", exact: true }).click(); await expect(child.getByText("请输入有效 Hub HTTPS 地址", { exact: true })).toBeVisible();
    await child.getByRole("button", { name: "取消", exact: true }).click(); await expect(direct).toHaveValue(hub.url);
    await direct.fill("https://unsaved.example.test");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`route-page-${phone ? "phone" : "desktop"}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "继续编辑", exact: true }).last().click();
    await expect(direct).toHaveValue("https://unsaved.example.test");
    await backToComputer(page).click();
    await page.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(child).toHaveCount(0); await expect(routes).toBeFocused();
    await page.getByRole("button", { name: "返回设备与网络", exact: true }).filter({ visible: true }).click();
    await expect(computer).toBeFocused();
    // Adding a device runs above this page and returns to the button used.
    const add = networkPage.getByRole("button", { name: "添加设备", exact: true }), approve = networkPage.getByRole("button", { name: "输入配对码确认", exact: true });
    const invite = page.getByRole("dialog", { name: "添加设备", exact: true });
    await add.click(); await expect(invite.getByRole("heading", { name: "让新手机或电脑扫描二维码", exact: true })).toBeVisible();
    await invite.getByRole("button", { name: "关闭添加设备", exact: true }).click(); await expect(add).toBeFocused();
    await expect(approve).toBeInViewport(); await approve.click();
    await expect(invite.getByRole("heading", { name: "输入新设备上的 8 位配对码", exact: true })).toBeVisible();
    await invite.getByRole("button", { name: "关闭添加设备", exact: true }).click(); await expect(invite).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`network-settings-${phone ? "phone" : "desktop"}.png`), animations: "disabled" });
    if (phone) await page.getByRole("button", { name: "返回设置分类", exact: true }).click();
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^安全/ }).click();
    await expect(settings.locator(".settings-danger")).toHaveCount(0);
    await expect(settings.getByRole("button", { name: "添加设备", exact: true })).toHaveCount(0);
    await closeSettings(page);
    // Phones open all of it from one entry on 「我的」; back returns there, one level at a time.
    if (phone) {
      const container = mobileHome(page), entry = container.getByRole("button", { name: "设备与网络", exact: true });
      await expect(container.getByRole("button", { name: /^(连接线路|连接状态与线路|屏幕控制设置)/ })).toHaveCount(0);
      await entry.scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath("connection-entry-phone.png"), animations: "disabled" });
      await openSettings(page, "connection");
      await page.setViewportSize({ width: 320, height: 780 });
      await expect(backToComputer(page)).toBeInViewport(); await expect(page.getByRole("button", { name: "保存线路", exact: true })).toBeInViewport();
      expect(await page.locator(".preferences-dialog").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("connection-editor-320px.png"), animations: "disabled" });
      await page.setViewportSize({ width: 390, height: 844 });
      await backToComputer(page).click(); await backToDevices(page);
      await page.getByRole("button", { name: "关闭设置", exact: true }).click(); await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(entry).toBeFocused();
    }
    await openSettings(page, "devices"); await openDevicePairing(page);
    await expect(page.getByRole("button", { name: "确认配对", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "扫描新设备配对码", exact: true }).click(); await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "扫描新设备配对码", exact: true })).toBeFocused();
    await closeDevicePairing(page); await closeSettings(page);
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("phone settings titles and Escape follow page depth without discarding a route draft", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "settings-phone-depth-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    await hub.store.createConversation("owner", ["alpha"], "页面层级", "depth");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await expect(page.locator(".connection-pill.online")).toHaveCount(1);
    await showDisconnectedBots(page); await enterMobileChat(page, "页面层级");
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("聊天草稿仍在");
    await mobileChatAction(page, "打开连接设置");
    // It opens this chat's computer, in the same pages as 「我的」.
    const settings = page.locator(".network-detail"), direct = routeRow(page, "lan");
    await expect(page.getByRole("heading", { name: "电脑", level: 2, exact: true })).toBeVisible();
    await direct.click();
    await expect(page.getByRole("heading", { name: "主机直连", level: 2, exact: true })).toBeVisible();
    const address = page.getByLabel("主机的直连地址（可选）", { exact: true });
    await address.fill("draft-address");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "放弃未保存的修改？", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(address).toHaveValue("draft-address");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.keyboard.press("Escape"); await expect(direct).toBeFocused();
    // The list was never shown, so the next step back is the chat.
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0); await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "更多聊天操作", exact: true })).toBeFocused();
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("聊天草稿仍在");
    await openSettings(page, "connection");
    await address.fill("draft-address");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "放弃未保存的修改？", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(direct).toBeFocused();
    await closeSettings(page);
    await expect(mobileHome(page).getByRole("button", { name: "设备与网络", exact: true })).toBeFocused();
    await mobileHome(page).getByRole("button", { name: "设置", exact: true }).click();
    const generalSettings = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(generalSettings.getByRole("heading", { name: "设置", level: 2, exact: true })).toBeVisible();
    // Rotating through the desktop breakpoint must preserve focus, even on the
    // navigation button itself; it must not remount behind the modal dialog.
    await expect(generalSettings.getByRole("button", { name: "关闭设置", exact: true })).toBeFocused();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(generalSettings.getByRole("button", { name: "关闭设置", exact: true })).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(generalSettings.getByRole("button", { name: "关闭设置", exact: true })).toBeFocused();
    await page.keyboard.press("Escape"); await expect(generalSettings).toHaveCount(0);
    await expect(mobileHome(page).getByRole("button", { name: "设置", exact: true })).toBeFocused();
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

// A browser loads its pages from the computer it is connected to.
test("the page of a computer opens for the first time after that computer went offline", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "network-page-offline-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1360, height: 900 } });
  const page = await context.newPage(), loaded = page.waitForResponse(/\/assets\/NetworkManager-.*\.js$/);
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    await hub.store.createConversation("owner", ["alpha"], "离线检查", "network-offline");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await showDisconnectedBots(page); await page.locator(".conversation-row").filter({ hasText: "离线检查" }).first().click();
    await (await loaded).finished(); await page.waitForLoadState("networkidle");
    await hub.close();
    await page.getByRole("button", { name: "打开连接设置", exact: true }).filter({ visible: true }).first().click();
    const checks = page.getByRole("region", { name: "连不上时先检查", exact: true });
    await expect(checks.getByRole("button", { name: "重新连接", exact: true })).toBeVisible();
    await expect(page.locator('[data-route-kind="lan"]')).toBeVisible();
  } finally { await context.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("a failed network page chunk preserves the workspace and offers a deliberate reload", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "network-page-load-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const chunk = /\/assets\/NetworkManager-.*\.js$/;
  await page.route(chunk, route => route.abort());
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    await hub.store.createConversation("owner", ["alpha"], "网络加载检查", "network-load");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await composer.fill("页面加载失败也应保留的草稿");
    await openWorkspacePage(page, "设置");
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^设备与网络/ }).click();
    const failure = page.getByRole("region", { name: "页面暂时无法打开", exact: true });
    await expect(failure).toBeVisible();
    await expect(failure.getByRole("button", { name: "重新加载应用", exact: true })).toBeVisible();
    // The devices of this computer come with settings itself, so they still work.
    await expect(failure.locator(".device-row").first()).toBeVisible();
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(composer).toHaveValue("页面加载失败也应保留的草稿");
    await page.unroute(chunk); await page.reload();
    await openWorkspacePage(page, "设置");
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^设备与网络/ }).click();
    await expect(page.locator(".network-page .network-member[data-host-key]")).toBeVisible();
    await expect(composer).toHaveValue("页面加载失败也应保留的草稿");
  } finally { await context.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
