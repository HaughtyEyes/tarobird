import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectRepositories } from "../../src/client-protocol/projects.js";
import { HubError } from "../../src/hub/store.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });
const run = promisify(execFile);
const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const list = (page: Page) => workspace(page).locator(".project-list");
const projectPage = (page: Page) => workspace(page).locator(".project-page");
const rail = (page: Page) => workspace(page).getByRole("group", { name: "列表排列方式", exact: true });
const repository = (name: string, daysAgo: number, fields = {}) => ({ name, fork: false, archived: false, private: false, pushedAt: Date.now() - daysAgo * 86_400_000, ...fields });

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.profile.update({ name, revision: (await hub.profile.read()).revision });
  if (add) await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

test("projects collect conversations, groups and Teamwork from every Host by repository", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-"));
  const github = { value: { login: "octo", repositories: [repository("octo/demo", 0), repository("octo/site", 3), repository("octo/old", 900, { archived: true }), repository("team/api", 1)], truncated: false } as ProjectRepositories, signedOut: true };
  let releaseAlpha = () => {}, releaseBravo = () => {}, reverse = false;
  const holdAlpha = new Promise<void>(resolve => { releaseAlpha = resolve; });
  const holdBravo = new Promise<void>(resolve => { releaseBravo = resolve; });
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist"), githubCli: { repositories: async () => { await holdAlpha; if (github.signedOut) throw new HubError("github_cli_signed_out", 409); return github.value; } } });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url], githubCli: { repositories: async () => { if (reverse) await holdBravo; throw new HubError("github_cli_missing", 409); } } });
  try {
    const checkout = path.join(root, "checkout");
    await run("git", ["init", "-q", checkout]);
    await run("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:octo/demo.git"]);
    for (const hub of [a, b]) await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online,engine) VALUES('writer','Writer','x',1,'codex')");
    await a.store.createConversation("owner", ["writer"], "Fix login", "login", { workspacePath: checkout });
    const release = await b.store.createConversation("owner", ["writer"], "Release notes", "notes", { workspacePath: checkout });
    await b.store.publishBotMessage("writer", { conversationId: release.id, blocks: [{ type: "text", text: "Draft is ready" }], status: "complete" });
    await a.store.createConversation("owner", ["writer"], "Unrelated chat", "unrelated");
    await b.store.createConversation("owner", ["writer"], "Launch group", "group", { type: "group" });
    const flow = await b.teamworks.create("owner", { config: { name: "Nightly checks", nodes: [], edges: [] } });
    await page.setViewportSize({ width: 1360, height: 860 });
    await pair(page, a, "Fixture Alpha");
    await pair(page, b, "Fixture Bravo", true);

    // Between 按 Bot and 最近; the page explains itself while there is no project.
    await expect(rail(page).getByRole("button").filter({ hasText: /^(按对话|按 Bot|按项目|最近|全览)$/ })).toHaveText(["按对话", "按 Bot", "按项目", "最近", "全览"]);
    await rail(page).getByRole("button", { name: "按项目", exact: true }).click();
    await expect(projectPage(page).getByRole("heading", { name: "按 GitHub 项目整理对话", exact: true })).toBeVisible();
    // Force both arrival orders: the Host where signing in is enough should be suggested first.
    const reply = (hub: HubServer) => page.waitForResponse(response => response.url() === hub.url + "/api/projects/repositories" && response.status() === 409, { timeout: 10_000 });
    const first = reply(b);
    await projectPage(page).getByRole("button", { name: "选择仓库", exact: true }).click();

    await (await first).finished();
    releaseAlpha();
    // A signed-out GitHub CLI says so; repositories in use can still be picked.
    const picker = page.getByRole("dialog", { name: "选择要管理的仓库", exact: true });
    await expect(picker.getByRole("alert")).toContainText("Fixture Alpha 上的 GitHub CLI 还没有登录");
    await expect(picker.locator("[data-repository='octo/demo']")).toContainText("2 个对话");
    reverse = true;
    const second = reply(a);
    await picker.getByRole("button", { name: "重试", exact: true }).click();
    await (await second).finished();
    releaseBravo();
    await expect(picker.getByRole("alert")).toContainText("Fixture Alpha 上的 GitHub CLI 还没有登录");
    github.signedOut = false;
    await picker.getByRole("button", { name: "重试", exact: true }).click();
    // The signed-in account's repositories first, without archived ones.
    await expect(picker.locator("[data-repository]")).toHaveCount(2);
    await picker.getByRole("button", { name: "显示", exact: true }).click();
    await expect(picker.locator("[data-repository='octo/old']")).toContainText("已归档");
    await picker.getByLabel("仓库所有者", { exact: true }).selectOption({ label: "team" });
    await expect(picker.locator("[data-repository]")).toHaveCount(1);
    await picker.getByLabel("仓库所有者", { exact: true }).selectOption({ label: "全部所有者" });
    await picker.locator("[data-repository='octo/demo']").click();
    await picker.locator("[data-repository='octo/site']").click();
    await picker.getByRole("button", { name: "添加 2 个", exact: true }).click();

    // Both Hosts' conversations in that repository, each with its Host.
    const rows = projectPage(page).locator(".project-rows > li");
    await expect(projectPage(page).getByRole("heading", { name: "demo", exact: true })).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Fix login" })).toContainText("Fixture Alpha");
    await expect(rows.filter({ hasText: "Release notes" })).toContainText("Fixture Bravo");
    await expect(list(page).locator(".project-group")).toHaveCount(2);
    await expect(list(page).locator(".project-item").filter({ hasText: "Release notes" })).toContainText("Fixture Bravo");

    // Groups and Teamwork are added by hand.
    await projectPage(page).getByRole("button", { name: "新建", exact: true }).click();
    await projectPage(page).getByRole("button", { name: "加入已有的…", exact: true }).click();
    const adding = page.getByRole("dialog", { name: "加入「demo」", exact: true });
    await expect(adding.locator("[data-item]")).toHaveCount(3);
    await adding.locator("[data-item]").filter({ hasText: "Launch group" }).click();
    await adding.locator("[data-item]").filter({ hasText: "Nightly checks" }).click();
    await adding.getByRole("button", { name: "加入 2 个", exact: true }).click();
    await expect(rows).toHaveCount(4);
    await projectPage(page).getByRole("button", { name: /^TeamWork/ }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Nightly checks");

    // Both Hosts keep the projects.
    for (const hub of [a, b]) await expect.poll(async () => JSON.stringify(await hub.store.db.all("SELECT value FROM meta WHERE key='projects:owner'"))).toContain(flow.id);

    // Opening a conversation keeps the list; another Host's workspace shows the same one.
    await list(page).locator(".project-item").filter({ hasText: "Release notes" }).click();
    await expect(workspace(page).getByRole("heading", { name: "Release notes", exact: true })).toBeVisible();
    await expect(projectPage(page)).toHaveCount(0);
    await expect(list(page).locator(".project-item[aria-current=page]")).toContainText("Release notes");

    // A new group from the project belongs to it; cancelling returns to the project.
    await list(page).locator(".project-group-name").filter({ hasText: "demo" }).click();
    await projectPage(page).getByRole("button", { name: "新建", exact: true }).click();
    await projectPage(page).getByRole("button", { name: "新群组", exact: true }).click();
    await page.getByRole("dialog", { name: "选择运行主机", exact: true }).getByRole("button", { name: /Fixture Alpha/ }).click();
    const creation = page.getByRole("dialog").filter({ visible: true });
    await expect(creation).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(creation).toHaveCount(0);
    await expect(projectPage(page).getByRole("heading", { name: "demo", exact: true })).toBeVisible();
    await projectPage(page).getByRole("button", { name: "新建", exact: true }).click();
    await projectPage(page).getByRole("button", { name: "新群组", exact: true }).click();
    await page.getByRole("dialog", { name: "选择运行主机", exact: true }).getByRole("button", { name: /Fixture Alpha/ }).click();
    const group = page.getByRole("dialog", { name: "新建群组", exact: true });
    await group.getByPlaceholder("为这段对话起个名字").fill("Review group");
    await group.getByRole("checkbox").first().check();
    await group.getByRole("button", { name: "创建群组", exact: true }).click();
    await expect(workspace(page).getByRole("heading", { name: "Review group", exact: true })).toBeVisible();
    await expect(list(page).locator(".project-group[aria-label=demo] .project-item").filter({ hasText: "Review group" })).toHaveAttribute("aria-current", "page");
    // So does a new Teamwork once it is saved; closing it returns to the project.
    await list(page).locator(".project-group-name").filter({ hasText: "demo" }).click();
    await projectPage(page).getByRole("button", { name: "新建", exact: true }).click();
    await projectPage(page).getByRole("button", { name: "新 TeamWork", exact: true }).click();
    await page.getByRole("textbox", { name: "工作流名称", exact: true }).fill("Weekly review");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(async () => (await Promise.all([a, b].map(hub => hub.teamworks.list("owner")))).flat().map(item => item.name).sort()).toEqual(["Nightly checks", "Weekly review"]);
    await page.locator(".teamwork-topbar").getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(rows.filter({ hasText: "Weekly review" })).toHaveCount(1);
    await expect(rows).toHaveCount(6);

    // Taking out a conversation that belongs through its folder lasts.
    await rows.filter({ hasText: "Fix login" }).getByRole("button", { name: "「Fix login」的选项", exact: true }).click();
    await projectPage(page).getByRole("button", { name: "移出项目", exact: true }).click();
    await expect(rows).toHaveCount(5);
    await page.reload();
    await waitForClientOnline(page);
    await expect(list(page).locator(".project-group")).toHaveCount(2);
    await list(page).locator(".project-group-name").filter({ hasText: "demo" }).click();
    await expect(rows).toHaveCount(5);
    await expect(rows.filter({ hasText: "Fix login" })).toHaveCount(0);

    // Search narrows projects and what is in them.
    await workspace(page).getByLabel("查找项目或对话", { exact: true }).fill("launch");
    await expect(list(page).locator(".project-item")).toHaveCount(1);
    await workspace(page).getByRole("button", { name: "清除查找", exact: true }).click();

    // Removing a project removes the grouping only.
    await projectPage(page).getByRole("button", { name: "项目选项", exact: true }).click();
    await projectPage(page).getByRole("button", { name: "移除项目…", exact: true }).click();
    await page.getByRole("dialog", { name: "移除项目「demo」？", exact: true }).getByRole("button", { name: "移除项目", exact: true }).click();
    await expect(list(page).locator(".project-group")).toHaveCount(1);
    expect((await b.store.conversations("owner")).map(chat => chat.title)).toContain("Release notes");
    for (const hub of [a, b]) await expect.poll(async () => JSON.stringify(await hub.store.db.all("SELECT value FROM meta WHERE key='projects:owner'"))).toContain("removed");

    // Choosing the same checkout again is a fresh group. No old exclusions or manual links carry over.
    await workspace(page).getByRole("button", { name: "添加项目", exact: true }).click();
    await picker.locator("[data-repository='octo/demo']").click();
    await picker.getByRole("button", { name: "添加", exact: true }).click();
    await expect(projectPage(page).getByRole("heading", { name: "demo", exact: true })).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Fix login" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Release notes" })).toHaveCount(1);
    expect((await b.teamworks.list("owner")).map(item => item.name)).toContain("Nightly checks");
    expect((await b.store.conversations("owner")).map(chat => chat.title)).toContain("Launch group");
    expect((await run("git", ["-C", checkout, "remote", "get-url", "origin"])).stdout.trim()).toBe("git@github.com:octo/demo.git");

    await rail(page).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(list(page)).toHaveCount(0);
    await expect(projectPage(page)).toHaveCount(0);
  } finally { releaseAlpha(); releaseBravo(); await page.close(); await b.close(); await a.close(); await rm(root, { recursive: true, force: true }); }
});
