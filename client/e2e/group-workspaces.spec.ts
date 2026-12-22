import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { waitForClientOnline } from "./fixtures/mobile.js";

async function setup() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "group-workspaces-"))), folder = (name: string) => path.join(root, name);
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','代码助手','fixture-a','codex'),('plain','单目录助手','fixture-b','deepseek')");
  for (const name of ["web", "api", "docs"]) {
    await mkdir(folder(name)); await writeFile(path.join(folder(name), "README.md"), name);
    await hub.savedWorkspaces.add("owner", { path: folder(name) });
  }
  return { hub, folder, close: async () => { await hub.close(); await rm(root, { recursive: true, force: true }); } };
}
async function openNewGroup(page: Page, hub: HubServer) {
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner"); await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
  if (page.viewportSize()!.width < 700) { await page.getByRole("button", { name: "新建", exact: true }).click(); await page.getByText("新建群组", { exact: true }).click(); }
  else await clickAppAction(page, "新建群组", page.getByRole("button", { name: "新建群组", exact: true }));
  const dialog = page.getByRole("dialog", { name: "新建群组", exact: true });
  await dialog.getByRole("checkbox", { name: /代码助手/ }).check();
  return dialog;
}

for (const width of [1360, 390]) test(`a new group keeps every selected folder and drops a removed one at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 860 });
  const { hub, folder, close } = await setup();
  try {
    const dialog = await openNewGroup(page, hub), selected = dialog.getByRole("list", { name: "已选文件夹", exact: true });
    const chip = (name: string) => dialog.getByRole("button", { name, exact: true });
    for (const name of ["web", "api", "docs"]) await chip(name).click();
    await expect(selected.getByRole("listitem")).toHaveText([/^web主文件夹/, /^api/, /^docs/]);
    await expect(selected).toContainText(folder("api"));

    // An engine without exact folder support is named and blocks creation.
    await dialog.getByRole("checkbox", { name: /单目录助手/ }).check();
    await expect(dialog.getByRole("alert")).toContainText("单目录助手 的引擎不能使用多个项目文件夹");
    await expect(dialog.getByRole("button", { name: "创建群组", exact: true })).toBeDisabled();
    await dialog.getByRole("checkbox", { name: /单目录助手/ }).uncheck();

    // Removing the main folder makes the next one the main folder.
    await selected.getByRole("button", { name: "移除 web", exact: true }).click();
    await expect(selected.getByRole("listitem")).toHaveText([/^api主文件夹/, /^docs/]);
    await page.screenshot({ path: info.outputPath("selected.png") });
    await dialog.getByPlaceholder("为这段对话起个名字").fill("两个项目");
    await dialog.getByRole("button", { name: "创建群组", exact: true }).click();
    await expect(page.getByRole("heading", { name: "两个项目", exact: true, level: 1 })).toBeVisible();
    expect((await hub.store.conversations("owner")).map(({ workspacePath, extraWorkspacePaths }) => ({ workspacePath, extraWorkspacePaths })))
      .toEqual([{ workspacePath: folder("api"), extraWorkspacePaths: [folder("docs")] }]);
    expect(await readFile(path.join(folder("web"), "README.md"), "utf8")).toBe("web");

    if (width > 700) {
      await page.reload(); await waitForClientOnline(page);
      await page.getByRole("button", { name: "查看对话详情", exact: true }).click();
      await expect(page.locator(".details-workspace-row")).toHaveText([/对话工作区 · api/, /附加文件夹 · docs/]);
    }
  } finally { await page.close(); await close(); }
});

test("an older Host still gets one folder", async ({ page }) => {
  const { hub, folder, close } = await setup();
  try {
    await page.routeWebSocket("**/ws", socket => {
      const upstream = socket.connectToServer();
      upstream.onMessage(data => {
        const frame = JSON.parse(String(data));
        if (frame.type === "ready") frame.serverCapabilities = frame.serverCapabilities.filter((capability: string) => capability !== "groups.workspaces.v1");
        socket.send(JSON.stringify(frame));
      });
    });
    const dialog = await openNewGroup(page, hub);
    for (const name of ["web", "api"]) await dialog.getByRole("button", { name, exact: true }).click();
    await expect(dialog.getByRole("button", { name: "web", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(dialog.getByRole("list", { name: "已选文件夹", exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "创建群组", exact: true }).click(); await expect(dialog).toHaveCount(0);
    const [group] = await hub.store.conversations("owner");
    expect(group).toMatchObject({ workspacePath: folder("api") }); expect(group!.extraWorkspacePaths).toBeUndefined();
  } finally { await page.close(); await close(); }
});
