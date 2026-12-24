import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSettings, closeSettings } from "./fixtures/settings.js";
import { showDisconnectedBots } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");

// Electron macOS trafficLightPosition 9,17 occupies x 9..69, y 17..31.
const macControls = [[10, 18], [16, 24], [39, 24], [62, 24], [69, 30]] as const;
const hitsUnderMacControls = (page: Page) =>
  page.evaluate(points =>
    points.map(([x, y]) =>
      document.elementFromPoint(x, y)?.closest("button,a,input,select,textarea,[role=button],[role=tab]")?.outerHTML.slice(0, 80) ?? null,
    ),
  macControls);

async function setupPairedDesktop(page: Page, hub: HubServer, hostName = "Workstation") {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name: hostName, revision: 1 })],
  );
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','研究助手','fixture',1)");
  const chat = await hub.store.createConversation("owner", ["alpha"], "界面体验验收", "modern-shell");
  await hub.store.publishBotMessage("alpha", {
    conversationId: chat.id,
    status: "complete",
    blocks: [{ type: "text", text: "新版桌面壳层已就绪，随时可在设置中切换回经典旧版。" }],
  });
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(hostName);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await showDisconnectedBots(page);
  await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
  return chat;
}

test("modern desktop shell supports 3-state collapse, floating board, macOS clearance, JA/EN locales, and classic fallback toggle", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-modern-layout-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await setupPairedDesktop(page, hub);

    // 1. Default modern layout (State 1 / E0): vertical rail + floating board + word-underline filters.
    await expect(page.locator("html")).toHaveAttribute("data-desktop-layout", "modern");
    const rail = sidebar(page).locator(".desktop-nav-rail");
    await expect(rail).toBeVisible();
    const workbench = rail.locator(".desktop-rail-account");
    await expect(workbench).toHaveAccessibleName(/^工作台/);
    await expect(workbench.locator(".desktop-rail-avatar-box")).toBeVisible();
    await expect(workbench).not.toContainText("工作台");
    await workbench.click();
    const workspaceMenu = workspace(page).locator(".workspace-menu");
    await expect(workspaceMenu).toBeVisible();
    // A visible DOM box can still be cropped to the rail's width.
    await expect.poll(() => workspaceMenu.locator("button").evaluateAll(items =>
      items.length > 0 && items.every(item => {
        const rect = item.getBoundingClientRect();
        return item.contains(document.elementFromPoint(rect.right - 12, rect.y + rect.height / 2));
      }),
    )).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.locator(".workspace-menu")).toBeHidden();
    await expect(sidebar(page).locator(".wordmark-icon-sidebar")).toBeVisible();
    await expect(workspace(page).locator(".conversation-main")).toHaveCSS("border-top-left-radius", "14px");
    await expect(workspace(page).locator(".conversation-header")).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
    await expect(sidebar(page).locator(".sidebar-unread-filter")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    // Open Workspace Rail: seamless unified board with a single vertical divider and no horizontal header crosshair.
    await workspace(page).getByRole("button", { name: "会话工作区", exact: true }).click();
    const wsRail = workspace(page).locator(".conversation-workspace-rail");
    await expect(wsRail).toBeVisible();
    await expect(workspace(page).locator(".conversation-main")).toHaveCSS("border-top-right-radius", "0px");
    await expect(wsRail).toHaveCSS("border-top-right-radius", "14px");
    await expect(wsRail.locator(".workspace-rail-header")).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
    await workspace(page).getByRole("button", { name: "会话工作区", exact: true }).click();
    await expect(wsRail).toHaveCount(0);

    // 2. macOS traffic light clearance across all 3 states + Windows overlay right-edge caption clearance.
    await page.evaluate(() => {
      document.documentElement.dataset.desktopEngine = "electron";
      document.documentElement.dataset.windowChrome = "windows-overlay";
    });
    const checkRailItems = async () => {
      const items = rail.locator(".desktop-rail-nav > .desktop-rail-item");
      await expect(items).toHaveCount(7);
      await expect(items.nth(2)).toHaveAccessibleName("按项目");
      expect(await items.evaluateAll(buttons => buttons.map(button => {
        const icon = button.querySelector("svg")!.getBoundingClientRect();
        const label = button.querySelector("span")!.getBoundingClientRect();
        return [icon.width, icon.height, label.top - icon.bottom, button.getBoundingClientRect().height];
      }))).toEqual(Array(7).fill([18, 18, 3, 42.5]));
      const labels = rail.locator(".desktop-rail-item:not(.desktop-rail-teamwork) > span");
      await expect(labels).toHaveCount(6);
      expect(await labels.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fontSize))).toEqual(Array(6).fill("11px"));
      await expect(rail.locator(".desktop-rail-teamwork > span")).toHaveCSS("font-size", "10px");
      expect(await labels.evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth).map(node => node.textContent))).toEqual([]);
    };
    await checkRailItems();
    const railSpacing = () => rail.locator(".desktop-rail-nav > .desktop-rail-item").evaluateAll(items => {
      const centers = items.map(item => {
        const rect = item.getBoundingClientRect();
        return rect.top + rect.height / 2;
      });
      return centers.slice(1).map((y, i) => Math.round(y - centers[i]!));
    });
    expect(await railSpacing()).toEqual([48, 48, 48, 60, 48, 48]);
    const dragArea = rail.locator(".desktop-nav-rail-drag");
    const wordmark = sidebar(page).locator(".sidebar-list-column > .brand .wordmark");
    await expect(wordmark.locator(".wordmark-icon-sidebar")).toBeHidden();
    await expect(wordmark.locator(".wordmark-text")).toBeVisible();
    const mark = await dragArea.evaluate(el => {
      const style = getComputedStyle(el, "::before");
      return { image: style.backgroundImage, size: [style.width, style.height], hit: style.pointerEvents };
    });
    expect(mark.image).toContain("url(");
    expect(mark.size).toEqual(["30px", "30px"]);
    expect(mark.hit).toBe("none");
    await expect(dragArea).toHaveCSS("justify-items", "center");
    await expect(dragArea).toHaveCSS("align-items", "center");
    const strip = (await dragArea.boundingBox())!;
    expect([strip.width, strip.height]).toEqual([68, 48]);
    const first = (await rail.getByRole("button", { name: "按对话", exact: true }).boundingBox())!;
    expect(Math.abs(strip.x + strip.width / 2 - first.x - first.width / 2)).toBeLessThan(1);
    const title = (await wordmark.locator(".wordmark-text").boundingBox())!;
    expect(Math.abs(title.x - (await wordmark.boundingBox())!.x)).toBeLessThan(1);
    expect(Math.abs(title.y + title.height / 2 - strip.y - strip.height / 2)).toBeLessThan(1);
    const windowsCovered = () => page.evaluate(() => {
      const hits: string[] = [];
      for (let y = 3; y < 48; y += 6) for (let x = innerWidth - 142; x < innerWidth; x += 6) {
        const button = document.elementFromPoint(x, y)?.closest("button, input, select, a, [role=button]");
        if (button) hits.push(button.getAttribute("aria-label") || button.className || "button");
      }
      return hits;
    });
    await expect.poll(windowsCovered).toEqual([]);
    await workspace(page).getByRole("button", { name: "会话工作区", exact: true }).click();
    await expect(wsRail).toBeVisible();
    await expect.poll(windowsCovered).toEqual([]);
    await workspace(page).getByRole("button", { name: "会话工作区", exact: true }).click();
    await page.evaluate(() => {
      delete document.documentElement.dataset.desktopEngine;
      document.documentElement.dataset.windowChrome = "mac-overlay";
    });
    await checkRailItems();
    await expect.poll(() => rail.evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(78);
    expect(await railSpacing()).toEqual([46, 46, 46, 65, 46, 46]);
    await expect(wordmark.locator(".wordmark-icon-sidebar")).toBeVisible();
    expect(await dragArea.evaluate(el => getComputedStyle(el, "::before").backgroundImage)).toBe("none");
    await expect.poll(() => sidebar(page).evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(330);
    expect(await hitsUnderMacControls(page)).toEqual([null, null, null, null, null]);

    // 3. State 1 -> State 2 (C1): collapse leftmost nav rail via mid-seam button.
    await sidebar(page).getByRole("button", { name: "收起左侧导航栏", exact: true }).click();
    await expect(sidebar(page)).toHaveAttribute("data-rail-collapsed", "true");
    await expect(sidebar(page).locator(".desktop-view-title-trigger")).toBeVisible();
    await expect(sidebar(page).locator(".desktop-rail-edge-restore")).toBeVisible();
    await expect(sidebar(page).locator(".desktop-rail-edge-restore")).toHaveCSS("opacity", "1");
    await expect(sidebar(page).locator(".desktop-c1-teamwork")).toBeVisible();
    await expect(sidebar(page).locator(".desktop-c1-teamwork .teamwork-entry-label")).toHaveCount(0);
    await expect(sidebar(page).locator(".sidebar-list-column > .sidebar-footer")).toBeVisible();
    await expect.poll(() => sidebar(page).evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(264);
    expect(await hitsUnderMacControls(page)).toEqual([null, null, null, null, null]);

    // Switch views via the borderless C1 title dropdown.
    await sidebar(page).locator(".desktop-view-title-trigger").click();
    const viewMenu = sidebar(page).locator(".desktop-view-title-menu");
    await expect(viewMenu).toBeVisible();
    await viewMenu.getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).locator(".desktop-view-title-label")).toHaveText("按对话");

    // 4. State 2 -> State 3 via ◧ (hides ENTIRE left side) and back to State 2 (preserves railCollapsed).
    await sidebar(page).getByRole("button", { name: "收起侧栏", exact: true }).click();
    await expect(sidebar(page)).toBeHidden();
    expect(await hitsUnderMacControls(page)).toEqual([null, null, null, null, null]);
    await workspace(page).getByRole("button", { name: "展开侧栏", exact: true }).click();
    await expect(sidebar(page)).toBeVisible();
    await expect(sidebar(page)).toHaveAttribute("data-rail-collapsed", "true");

    // Reload preserves State 2 (railCollapsed = true).
    await page.reload();
    await expect(sidebar(page)).toHaveAttribute("data-rail-collapsed", "true");

    // Restore State 1 via menu bottom item "显示左侧导航栏".
    await sidebar(page).locator(".desktop-view-title-trigger").click();
    await sidebar(page).locator(".desktop-view-title-menu").getByRole("button", { name: "显示左侧导航栏", exact: true }).click();
    await expect(sidebar(page)).not.toHaveAttribute("data-rail-collapsed", "true");
    await expect(rail).toBeVisible();

    // Collapse again and restore via symmetric left-edge micro-handle.
    await sidebar(page).getByRole("button", { name: "收起左侧导航栏", exact: true }).click();
    await expect(sidebar(page)).toHaveAttribute("data-rail-collapsed", "true");
    await sidebar(page).getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
    await expect(sidebar(page)).not.toHaveAttribute("data-rail-collapsed", "true");

    // State 1 -> State 3 via ◧ hides BOTH rail and list, and restores State 1 cleanly.
    await sidebar(page).getByRole("button", { name: "收起侧栏", exact: true }).click();
    await expect(sidebar(page)).toBeHidden();
    await expect(rail).toBeHidden();
    await workspace(page).getByRole("button", { name: "展开侧栏", exact: true }).click();
    await expect(rail).toBeVisible();
    await expect(sidebar(page)).not.toHaveAttribute("data-rail-collapsed", "true");

    // Both handles respond beyond the visible chevron, within the empty gutters.
    const hitHandle = async (selector: string) => {
      const handle = sidebar(page).locator(selector);
      const box = (await handle.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2 - 17);
    };
    const splitter = sidebar(page).getByRole("separator", { name: "调整侧栏宽度" });
    const expectWidth = (width: number) => expect(sidebar(page)).toHaveCSS("width", `${width}px`);
    await expectWidth(330);
    await splitter.press("Shift+ArrowRight");
    await expectWidth(362);
    await hitHandle(".desktop-rail-seam-toggle");
    await expectWidth(264);
    await splitter.press("ArrowRight");
    await expectWidth(272);
    await hitHandle(".desktop-rail-edge-restore");
    await expectWidth(362);
    await hitHandle(".desktop-rail-seam-toggle");
    await expectWidth(272);
    await splitter.dblclick();
    await expectWidth(264);
    await hitHandle(".desktop-rail-edge-restore");
    await expectWidth(362);
    await splitter.press("Enter");
    await expectWidth(330);

    // 5. Japanese locale keeps "TeamWork" untranslated and avoids horizontal overflow.
    await openSettings(page);
    await page.getByLabel("语言", { exact: true }).selectOption("ja");
    await expect(page.getByLabel("デスクトップ画面スタイル", { exact: true })).toHaveValue("modern");
    await page.getByRole("button", { name: "設定を閉じる", exact: true }).click();
    await expect(rail.locator(".desktop-rail-teamwork")).toHaveText("TeamWork");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 6. Dark mode renders cleanly without horizontal overflow.
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(rail).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });

    // 7. Settings transition toggle: switch live to Classic ("classic"), verify persistence across reload, and switch back.
    await workspace(page).locator('.sidebar-footer [data-settings-entry="settings"]').filter({ visible: true }).click();
    await page.getByLabel("言語", { exact: true }).selectOption("zh");
    const layoutSelect = page.getByLabel("桌面界面风格", { exact: true });
    await expect(layoutSelect).toHaveValue("modern");
    await layoutSelect.selectOption("classic");
    await expect(page.locator("html")).toHaveAttribute("data-desktop-layout", "classic");
    await closeSettings(page);

    await expect(sidebar(page).locator(".desktop-nav-rail")).toHaveCount(0);
    await expect(sidebar(page).locator(".sidebar-layout-switch")).toBeVisible();
    await expect(sidebar(page).locator(".brand > .agent-bus-entry .teamwork-entry-label")).toHaveText("TW");

    // Persists across reload.
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-desktop-layout", "classic");
    await expect(sidebar(page).locator(".desktop-nav-rail")).toHaveCount(0);
    await expect(sidebar(page).locator(".sidebar-layout-switch")).toBeVisible();

    // Switch back to modern.
    await openSettings(page);
    await page.getByLabel("桌面界面风格", { exact: true }).selectOption("modern");
    await expect(page.locator("html")).toHaveAttribute("data-desktop-layout", "modern");
    await closeSettings(page);
    await expect(sidebar(page).locator(".desktop-nav-rail")).toBeVisible();
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("expanded and collapsed desktop sidebars fade only the clipped end of a scrollable list", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-footer-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    for (let index = 0; index < 14; index++) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,?,1)", [`qa${index}`, `助手${index}`, "fixture"]);
      await hub.store.createConversation("owner", [`qa${index}`], `讨论${index}`, `talk${index}`);
    }
    await setupPairedDesktop(page, hub);
    const list = sidebar(page).locator(".sidebar-list-column > .host-directory");
    const fade = () => list.evaluate(el => getComputedStyle(el, "::after").backgroundImage);
    const checkFade = async () => {
      await expect.poll(fade).toContain("linear-gradient");
      expect(await list.evaluate(el => getComputedStyle(el, "::after").pointerEvents)).toBe("none");
      expect(await list.locator(".sidebar-list-context").evaluate(el => getComputedStyle(el, "::after").backgroundImage)).toBe("none");
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect.poll(fade).toBe("none");
      await expect(list.locator(".conversation-row").last()).toBeInViewport({ ratio: 1 });
      await list.evaluate(el => { el.scrollTop -= 50; });
      await expect.poll(fade).toContain("linear-gradient");
    };
    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(list.locator(".inbox-row-title").first()).toBeVisible();
    await checkFade();
    await sidebar(page).getByRole("button", { name: "按 Bot", exact: true }).click();
    await sidebar(page).getByRole("button", { name: "收起左侧导航栏", exact: true }).click();
    const host = sidebar(page).locator(".sidebar-list-column > .sidebar-footer .workspace-trigger");
    await expect(host.locator(".status-dot.online")).toBeVisible();
    await checkFade();
    await host.click();
    await expect(workspace(page).locator(".workspace-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await sidebar(page).getByRole("button", { name: "展开左侧导航栏", exact: true }).click();
    await expect(sidebar(page).locator(".desktop-nav-rail")).toBeVisible();
    await list.evaluate(el => { el.scrollTop = 0; });
    await expect.poll(fade).toContain("linear-gradient");
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const platform of ["ios", "android"]) test(`wide ${platform} keeps the mobile device's original sidebar and workflow entry after rotation`, async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wide-mobile-shell-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    for (let index = 0; index < 14; index++) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,?,1)", [`qa${index}`, `助手${index}`, "fixture"]);
      await hub.store.createConversation("owner", [`qa${index}`], `讨论${index}`, `talk${index}`);
    }
    await setupPairedDesktop(page, hub);
    // A mobile device must ignore even an explicitly saved, collapsed desktop rail.
    await sidebar(page).getByRole("button", { name: "收起左侧导航栏" }).click();
    await expect(sidebar(page)).toHaveAttribute("data-rail-collapsed", "true");
    await page.addInitScript(platform => {
      const runtime = window as unknown as { CapacitorCustomPlatform: { name: string }; Capacitor: object };
      runtime.CapacitorCustomPlatform = { name: platform };
      // Keep the browser transport and storage. Only the platform hint is native.
      runtime.Capacitor = {};
      Object.defineProperty(runtime.Capacitor, "isNativePlatform", { get: () => () => false, set: () => {} });
    }, platform);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-platform", platform);
    await expect(workspace(page).locator(".mobile-home")).toBeAttached();
    await page.setViewportSize({ width: 1024, height: 591 });
    await expect(sidebar(page)).toBeVisible();
    await expect(sidebar(page).locator(".desktop-nav-rail, .desktop-view-title-trigger")).toHaveCount(0);
    await expect(sidebar(page).locator(".sidebar-layout-switch")).toBeVisible();
    await expect(sidebar(page).locator(".mobile-teamwork-entry")).toBeVisible();
    const last = sidebar(page).locator(".conversation-row").last();
    await expect(last).not.toBeInViewport();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await openSettings(page);
    await expect(page.locator("#theme")).toBeVisible();
    await expect(page.locator("#desktop-layout")).toHaveCount(0);
    await closeSettings(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(workspace(page).locator(".mobile-home")).toBeAttached();
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("keyboard rail collapse and both restore actions keep focus on the visible control", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rail-focus-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await setupPairedDesktop(page, hub);
    const collapse = sidebar(page).locator(".desktop-rail-seam-toggle");
    const restore = sidebar(page).locator(".desktop-rail-edge-restore");
    await collapse.press("Enter");
    await expect(restore).toBeFocused();
    await page.keyboard.press("Space");
    await expect(collapse).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(restore).toBeFocused();
    await sidebar(page).locator(".desktop-view-title-trigger").press("Enter");
    await sidebar(page).getByRole("button", { name: "显示左侧导航栏" }).press("Enter");
    await expect(collapse).toBeFocused();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Teamwork rail lists workflows first and keeps the current chat and draft", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-directory-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    for (const name of ["校对手稿", "处理配图"]) await hub.teamworks.create("owner", { config: { name, nodes: [], edges: [] } });
    await page.addInitScript(() => localStorage.setItem("tarobot:teamwork-list-collapsed", "true"));
    await setupPairedDesktop(page, hub);
    const shell = sidebar(page);
    await shell.getByText("界面体验验收", { exact: true }).first().click();
    const composer = workspace(page).locator(".composer textarea").first();
    await composer.fill("draft before browsing");
    const rail = shell.locator(".desktop-rail-teamwork");
    await rail.click();
    await expect(rail).toHaveAttribute("aria-pressed", "true");
    await expect(composer).toHaveValue("draft before browsing");
    await expect(shell.locator(".teamwork-list .agent-bus-saved")).toHaveCount(2);
    await expect(shell.getByText("界面体验验收", { exact: true })).toHaveCount(0);
    await expect(page.locator(".teamwork-topbar")).toBeHidden();
    await shell.getByRole("button", { name: "打开 Team work：校对手稿" }).click();
    await expect(page.getByRole("textbox", { name: "工作流名称" })).toHaveValue("校对手稿");
    await page.getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(composer).toHaveValue("draft before browsing");
    await shell.getByRole("button", { name: "按对话", exact: true }).click();
    await expect(shell.getByText("界面体验验收", { exact: true }).first()).toBeVisible();
    await expect(shell.getByRole("button", { name: "展开 Team work 列表" })).toBeVisible();
    await shell.locator(".desktop-rail-seam-toggle").click();
    await shell.locator(".desktop-c1-teamwork").click();
    await expect(shell.getByRole("button", { name: "打开 Team work：处理配图" })).toBeVisible();
    await expect(composer).toHaveValue("draft before browsing");
    expect((await hub.teamworks.list("owner")).length).toBe(2);
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
