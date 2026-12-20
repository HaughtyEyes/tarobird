import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction, openComputer } from "./fixtures/desktop-actions.js";
import { setListOption } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");
const hostSelect = (page: Page) => sidebar(page).getByLabel("筛选运行主机", { exact: true });

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })]);
  if (add) await clickAppAction(page, "连接另一台主机");
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
}

async function seed(hub: HubServer, prefix: string, ...titles: string[]) {
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,?,1)", [prefix, `${prefix} Assistant`, "fixture"]);
  return Promise.all(titles.map(title => hub.store.createConversation("owner", [prefix], title, title.replaceAll(" ", "_"))));
}

async function expectScope(page: Page, label: string, ...ids: string[]) {
  // Read the selector and the actual visible rows from the same active sidebar.
  await expect.poll(() => sidebar(page).evaluate(el => ({
    host: el.querySelector<HTMLSelectElement>(".host-controls select")?.selectedOptions[0]?.text,
    rows: Array.from(el.querySelectorAll<HTMLElement>(".conversation-row[data-conversation-id]"))
      .filter(row => row.getClientRects().length > 0)
      .map(row => row.dataset.conversationId).sort(),
  }))).toEqual({ host: label, rows: ids.sort() });
}

test("desktop host scope survives ordinary navigation, background updates and reconnect with an empty list", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-host-scope-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  let offline = false;
  const sockets = new Set<WebSocketRoute>();
  try {
    const [alpha, alphaNext] = await seed(a, "alpha", "Alpha Chat", "Alpha Next");
    const [bravo] = await seed(b, "bravo", "Bravo Chat");
    await page.route(a.url + "/health", route => offline ? route.abort("internetdisconnected") : route.continue());
    await page.routeWebSocket(a.url.replace("http", "ws") + "/ws", socket => {
      if (offline) { void socket.close({ code: 1012 }); return; }
      sockets.add(socket);
      const server = socket.connectToServer();
      socket.onClose(() => { sockets.delete(socket); return server.close(); });
    });
    await pair(page, a, "Fixture Alpha");
    await pair(page, b, "Fixture Bravo", true);
    await setListOption(page, "显示未连接 Bot", true);
    await expectScope(page, "全部主机", alpha.id, alphaNext.id, bravo.id);
    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);

    await test.step("ordinary conversation and layout navigation", async () => {
      await sidebar(page).getByRole("button", { name: /^Alpha Next/ }).click();
      await expect(workspace(page).getByRole("heading", { name: "Alpha Next", exact: true })).toBeVisible();
      await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
      await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
    });
    await test.step("unread update from the other paired host", async () => {
      await b.store.publishBotMessage("bravo", { conversationId: bravo.id, blocks: [{ type: "text", text: "Background fixture reply" }] });
      await expect(page).toHaveTitle("(1) TaroBird");
      await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
    });
    const disconnect = async () => {
      offline = true;
      await Promise.all([...sockets].map(socket => socket.close({ code: 1012, reason: "fixture link down" })));
      await expect(workspace(page).locator(".connection-pill.online")).toHaveCount(0);
    };
    const reconnect = async () => {
      offline = false;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(workspace(page).locator(".connection-pill.online")).toBeAttached({ timeout: 20_000 });
    };
    await test.step("same pairing offline, then empty and populated after reconnects", async () => {
      await disconnect();
      await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
      for (const chat of [alpha, alphaNext]) await a.store.updateConversation("owner", chat.id, { archived: true });
      await reconnect();
      await expectScope(page, "Fixture Alpha");
      await disconnect();
      await a.store.updateConversation("owner", alpha.id, { archived: false });
      await reconnect();
      await expectScope(page, "Fixture Alpha", alpha.id);
    });

    await test.step("Unread keeps an empty host scope until All hosts is selected explicitly", async () => {
      await hostSelect(page).selectOption("");
      await expectScope(page, "全部主机", alpha.id, bravo.id);
      await hostSelect(page).selectOption({ label: "Fixture Alpha" });
      await sidebar(page).getByRole("button", { name: /^未读/ }).click();
      await expectScope(page, "Fixture Alpha");
      await expect(page).toHaveTitle("(1) TaroBird");
      await hostSelect(page).selectOption("");
      await expectScope(page, "全部主机", bravo.id);
    });
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop navigation keeps the selected host for an in-scope link and widens for a cross-host link or removal", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-host-navigation-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  const c = await HubServer.start({ stateDir: path.join(root, "c"), origins: [a.url] });
  try {
    const [alpha, alphaNext] = await seed(a, "alpha", "Alpha Chat", "Alpha Next");
    const [bravo] = await seed(b, "bravo", "Bravo Chat");
    const [charlie] = await seed(c, "charlie", "Charlie Chat");
    await pair(page, a, "Fixture Alpha");
    await pair(page, b, "Fixture Bravo", true);
    await pair(page, c, "Fixture Charlie", true);
    await setListOption(page, "显示未连接 Bot", true);
    await expectScope(page, "全部主机", alpha.id, alphaNext.id, bravo.id, charlie.id);
    const link = async (label: string, id: string, title: string) => {
      const host = await hostSelect(page).getByRole("option", { name: label, exact: true }).getAttribute("value");
      expect(host).toBeTruthy();
      await page.evaluate(({ host, id }) => { location.hash = new URLSearchParams({ host: host!, conversation: id }).toString(); }, { host, id });
      await expect(workspace(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
    };
    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await sidebar(page).getByRole("button", { name: /^Alpha Chat/ }).click();
    await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
    await link("Fixture Alpha", alphaNext.id, "Alpha Next");
    await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);

    await link("Fixture Bravo", bravo.id, "Bravo Chat");
    await expectScope(page, "全部主机", alpha.id, alphaNext.id, bravo.id, charlie.id);

    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await clickAppAction(page, "设备与网络");
    await openComputer(page, "Fixture Alpha");
    await page.locator(".network-detail").getByRole("button", { name: "从此设备移除", exact: true }).click();
    await page.getByRole("dialog", { name: "从此设备移除「Fixture Alpha」？", exact: true })
      .getByRole("button", { name: "确认移除", exact: true }).click();
    // Settings belonged to the removed computer, so they close with it.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(hostSelect(page).getByRole("option", { name: "Fixture Alpha" })).toHaveCount(0);
    await expectScope(page, "全部主机", bravo.id, charlie.id);
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await c.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the host selector icon keeps its size while resizing and folding the modern ADHD rail", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-host-icon-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await pair(page, a, "Studio");
    await pair(page, b, "A long host name for the narrow sidebar", true);
    for (const enterBoard of [false, true]) {
      if (enterBoard) await sidebar(page).getByRole("button", { name: "打开 ADHD 模式" }).click();
      const scope = enterBoard ? page.locator(".adhd-shell") : workspace(page);
      const icon = scope.locator(".host-controls label > svg");
      const handle = scope.locator(".sidebar-resize-handle");
      await expect(icon).toBeVisible();
      for (const key of ["Home", "End", "Enter"]) {
        await handle.press(key);
        await expect.poll(() => icon.evaluate(node => {
          const { width, height } = node.getBoundingClientRect();
          return [width, height];
        })).toEqual([15, 15]);
      }
      await scope.locator(".desktop-rail-seam-toggle").click();
      await expect(scope.locator(".desktop-rail-edge-restore")).toBeVisible();
      await expect(icon).toHaveCSS("width", "15px");
      await scope.locator(".desktop-rail-edge-restore").click();
      await expect(scope.locator(".desktop-nav-rail")).toBeVisible();
      await expect(icon).toHaveCSS("width", "15px");
    }
  } finally { await page.close(); await b.close(); await a.close(); await rm(root, { recursive: true, force: true }); }
});

test("Teamwork directory includes other hosts even while the chat list is filtered", async ({ page }) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "teamwork-directory-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    const [chat] = await seed(a, "alpha", "Current chat");
    await seed(b, "bravo", "Unrelated chat");
    const name = "Check layout";
    await b.teamworks.create("owner", { config: { name, nodes: [], edges: [] } });
    await pair(page, a, "Fixture Alpha");
    await pair(page, b, "Fixture Bravo", true);
    await setListOption(page, "显示未连接 Bot", true);
    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await expectScope(page, "Fixture Alpha", chat.id);
    await sidebar(page).getByRole("button", { name: /^Current chat/ }).click();
    const heading = workspace(page).getByRole("heading", { name: "Current chat" });
    await expect(heading).toBeVisible();
    const browse = () => sidebar(page).locator(".desktop-rail-teamwork").click();
    await browse();
    await expect(heading).toBeVisible();
    const rows = sidebar(page).locator(".teamwork-directory .agent-bus-saved");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Fixture Bravo");
    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    await expectScope(page, "Fixture Alpha", chat.id);
    const alphaWorkflow = await a.teamworks.create("owner", { config: { name, nodes: [], edges: [] } });
    await browse();
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: "Fixture Bravo" }).click();
    const title = page.getByRole("textbox", { name: "工作流名称" });
    await expect(title).toHaveValue(name);
    await title.fill("Only Bravo");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(async () => (await b.teamworks.list("owner"))[0]?.name).toBe("Only Bravo");
    expect((await a.teamworks.list("owner"))[0]?.name).toBe(name);
    const menu = page.getByRole("button", { name: "工作流菜单", exact: true });
    await menu.click();
    await page.getByRole("button", { name: "Check layout · Fixture Alpha", exact: true }).click();
    await expect(title).toHaveValue(name);
    await title.fill("unsaved edit");
    await menu.click();
    await page.getByRole("button", { name: "Only Bravo · Fixture Bravo", exact: true }).click();
    const guard = page.getByRole("dialog", { name: "有未保存的工作流修改" });
    await expect(guard).toBeVisible();
    await guard.getByRole("button", { name: "放弃修改" }).click();
    await expect(title).toHaveValue("Only Bravo");

    // The selected row can be deleted on its own host while the editor's
    // leave confirmation is open. The other workflow must never open instead.
    await a.teamworks.create("owner", { config: { name: "Other Alpha", nodes: [], edges: [] } });
    await a.teamworks.create("owner", { config: { name: "Keep Alpha", nodes: [], edges: [] } });
    const removedLater = await a.teamworks.create("owner", { config: { name: "Remove Alpha", nodes: [], edges: [] } });
    await title.fill("Another unsaved edit");
    await menu.click();
    await page.getByRole("button", { name: "Check layout · Fixture Alpha", exact: true }).click();
    await expect(guard).toBeVisible();
    await a.teamworks.remove("owner", alphaWorkflow.id, { revision: alphaWorkflow.revision });
    await guard.getByRole("button", { name: "放弃修改" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "工作流已变化，请返回列表重新打开。" })).toBeVisible();
    await expect(title).toHaveValue("未命名工作流");

    await menu.click();
    await page.getByRole("button", { name: "Other Alpha · Fixture Alpha", exact: true }).click();
    await expect(title).toHaveValue("Other Alpha");
    await title.fill("Alpha changes still on screen");
    await menu.click();
    await page.getByRole("button", { name: "Remove Alpha · Fixture Alpha", exact: true }).click();
    await expect(guard).toBeVisible();
    await a.teamworks.remove("owner", removedLater.id, { revision: removedLater.revision });
    await guard.getByRole("button", { name: "放弃修改" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "工作流已变化，请返回列表重新打开。" })).toBeVisible();
    await expect(title).toHaveValue("Alpha changes still on screen");
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();

    await menu.click();
    await page.getByRole("button", { name: "删除工作流", exact: true }).click();
    await expect(title).toHaveValue("Keep Alpha");
    await page.getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(heading).toBeVisible();
  } finally {
    await page.close();
    await Promise.all([a.close(), b.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
