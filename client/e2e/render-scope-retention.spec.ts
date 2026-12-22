import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { expectProbeSeesRetention, renderScopeProbe, sampleScopes, type ScopeSample } from "./fixtures/render-scopes.js";
import { closeSidePanel, openFilesTab } from "./fixtures/side-panel.js";
import { createServer } from "./fixtures/vite.js";

test.use({ trace: "off", serviceWorkers: "block" });

/** Current and previous renders, plus the few that created a permanent callback. */
const LIMIT = 24;

for (const width of [1360, 390]) test(`earlier renders of a chat are released at ${width}px`, async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium", "Collection and node counts use the Chromium inspector");
  test.setTimeout(120_000);
  await page.setViewportSize({ width, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "render-scope-"));
  const server = await createServer({ server: { port: 0, host: "127.0.0.1" }, plugins: [renderScopeProbe({ "/src/App.tsx": "Workspace" })] });
  await server.listen(); const url = server.resolvedUrls!.local[0]!;
  const hub = await HubServer.start({ stateDir: root, origins: [new URL(url).origin] });
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Retention','fixture')");
    const chats = [];
    for (let chat = 0; chat < 4; chat++) {
      const created = await hub.store.createConversation("owner", ["bot"], `Retention ${chat}`, `retention-${chat}`); chats.push(created);
      for (let i = 0; i < 12; i++) await hub.store.publishBotMessage("bot", { conversationId: created.id, blocks: [{ type: "text", text: `**Row ${i}**\n\n- one\n- two\n\n\`code\`` }], status: "complete" });
    }
    await page.goto(url); await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page); await showDisconnectedBots(page);
    const visit = async (rounds: number) => { for (let i = 0; i < rounds; i++) await selectConversation(page, chats[i % chats.length]!.title); };
    await visit(8); const warm = await sampleScopes(page, "Workspace");
    await visit(24); const switched = await sampleScopes(page, "Workspace");

    const live = await hub.store.publishBotMessage("bot", { conversationId: chats[3]!.id, blocks: [{ type: "text", text: "Update 0" }], status: "streaming" });
    let update = 0;
    const stream = async (count: number) => { for (const end = update + count; update < end;) {
      await hub.store.publishBotMessage("bot", { id: live.id, conversationId: chats[3]!.id, blocks: [{ type: "text", text: `Update ${++update}` }], status: "streaming" });
      await expect(page.getByText(`Update ${update}`, { exact: true }).last()).toBeAttached();
    } };
    await stream(20); const streamed = await sampleScopes(page, "Workspace");
    await stream(20); const settled = await sampleScopes(page, "Workspace");
    const report = { width, warm, switched, streamed, settled };
    console.log("Render scope retention", JSON.stringify(report));
    await info.attach("render-scope-retention", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
    expect(switched.rendered - warm.rendered).toBeGreaterThan(24); expect(settled.rendered - streamed.rendered).toBeGreaterThanOrEqual(20);
    // Before the fix every switch and update kept one or two more (80 and 160 here).
    for (const sample of [warm, switched, streamed, settled]) { expect(sample.live).toBeGreaterThan(0); expect(sample.live).toBeLessThanOrEqual(LIMIT); }
    expect(settled.live - streamed.live).toBeLessThan(10);
    expect(switched.nodes - warm.nodes).toBeLessThan(1_000);
    await expectProbeSeesRetention(page, "Workspace", () => stream(30), LIMIT);
    expect(errors).toEqual([]);
  } finally { await server.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("the files panel releases earlier renders while files keep changing", async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium", "Collection counts use the Chromium inspector");
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "render-scope-files-")), stateDir = path.join(root, "hub"), workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true }); await mkdir(path.join(stateDir, "bots", "bot"), { recursive: true });
  await writeFile(path.join(workspace, "notes.txt"), "Revision 0\n");
  await writeFile(path.join(stateDir, "bots", "bot", "config.json"), JSON.stringify({ workspacePath: workspace }));
  const server = await createServer({ server: { port: 0, host: "127.0.0.1" }, plugins: [renderScopeProbe({ "/src/App.tsx": "Workspace", "/src/WorkspaceFilesPanel.tsx": "WorkspaceFilesPanel" })] });
  await server.listen(); const url = server.resolvedUrls!.local[0]!;
  const hub = await HubServer.start({ stateDir, origins: [new URL(url).origin] });
  (hub as unknown as { botManager: unknown }).botManager = { owns: async (id: string) => id === "bot", beginShutdown: () => {}, close: async () => {}, shutdownComplete: true };
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('bot','Retention','fixture','claude',1)");
    const chat = await hub.store.createConversation("owner", ["bot"], "Files chat", "files-chat"), other = await hub.store.createConversation("owner", ["bot"], "Other chat", "other-chat");
    await page.goto(url); await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page); await showDisconnectedBots(page);
    await selectConversation(page, chat.title); await openFilesTab(page);
    const panel = page.locator("aside.workspace-files-panel").filter({ visible: true }), composer = page.locator(".composer textarea").filter({ visible: true });
    let revision = 0;
    // Each round changes the file's content and size: an unchanged tree keeps its
    // identity and would hide the leak. The draft renders the parent as well.
    const edit = async (count: number) => { for (const end = revision + count; revision < end;) {
      revision++; await writeFile(path.join(workspace, "notes.txt"), `Revision ${revision}\n${"line\n".repeat(revision)}`);
      await composer.fill(`Draft ${revision}`);
      await panel.getByText("notes.txt", { exact: true }).first().click();
      await expect(panel.locator(".wf-preview")).toContainText(`Revision ${revision}`);
      const tree = page.waitForResponse(response => response.url().includes("/workspace-files/tree"));
      const refresh = panel.getByRole("button", { name: "刷新文件树", exact: true });
      await refresh.click(); expect((await tree).ok()).toBe(true); await expect(refresh.locator(".spin")).toHaveCount(0);
      await panel.getByRole("button", { name: "返回目录", exact: true }).click();
      await expect(panel.locator(".wf-preview")).toHaveCount(0);
    } };
    const sample = async () => ({ panel: await sampleScopes(page, "WorkspaceFilesPanel"), workspace: await sampleScopes(page, "Workspace") });
    await edit(4); const warm = await sample();
    await edit(14); const first = await sample();
    await edit(14); const second = await sample();
    await closeSidePanel(page); const closed = await sample();
    await selectConversation(page, other.title); const left = await sample();
    const report = { warm, first, second, closed, left };
    console.log("Files panel retention", JSON.stringify(report));
    await info.attach("files-panel-retention", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
    for (const { panel, workspace } of [warm, first, second, closed]) {
      expect(panel.live).toBeGreaterThan(0); expect(panel.live).toBeLessThanOrEqual(LIMIT);
      expect(workspace.live).toBeGreaterThan(0); expect(workspace.live).toBeLessThanOrEqual(LIMIT);
    }
    // Leaving the chat unmounts the panel, so nothing of it has to remain.
    expect(left.panel.live).toBeLessThanOrEqual(closed.panel.live); expect(left.workspace.live).toBeGreaterThan(0); expect(left.workspace.live).toBeLessThanOrEqual(LIMIT);
    expect(second.panel.live - first.panel.live).toBeLessThan(10); expect(second.workspace.live - first.workspace.live).toBeLessThan(10);
    expect(errors).toEqual([]);
  } finally { await server.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

// A function kept across renders leaks only when another one is replaced without
// it, so each gesture is paired with both things that update an idle canvas.
for (const partner of ["message", "permission check"] as const) test(`the Team work canvas releases earlier renders between gestures and each ${partner}`, async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium", "Collection counts use the Chromium inspector");
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await createServer({ optimizeDeps: { entries: ["e2e/fixtures/teamwork-canvas.tsx"] }, server: { port: 0, host: "127.0.0.1", hmr: false },
    plugins: [renderScopeProbe({ "/src/teamwork/TeamworkWorkspace.tsx": "TeamworkWorkspace" })] });
  await server.listen();
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  try {
    await page.clock.install();
    const stage = page.getByRole("group", { name: "工作流画布" }), node = stage.locator(".teamwork-node[data-node-id]").first();
    const frame = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const rendered = () => page.evaluate(() => (window as unknown as { __renderScopes: { rendered: Record<string, number> } }).__renderScopes.rendered.TeamworkWorkspace!);
    const update = async () => {
      const before = await rendered();
      // A message on any connected Host gives the canvas new Host objects. The
      // permission check runs every eight seconds and leaves the Hosts alone.
      if (partner === "message") await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-refresh-fixture", { detail: "message" })));
      else {
        const read = page.evaluate(() => new Promise<void>(resolve => window.addEventListener("teamwork-grant-read", () => resolve(), { once: true })));
        await page.clock.fastForward(8_000); await read;
      }
      await expect.poll(rendered).toBeGreaterThan(before); await frame();
    };
    const place = () => stage.evaluate(stage => {
      const node = stage.querySelector<HTMLElement>(".teamwork-node[data-node-id]")!, box = node.getBoundingClientRect(), at = stage.getBoundingClientRect();
      return [box.x - at.x, box.y - at.y, box.width].map(Math.round).join();
    });
    const drag = async (x: number, y: number, dx: number) => {
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + dx, y + 12, { steps: 2 }); await page.mouse.up(); await frame();
    };
    const gestures: Record<string, (round: number) => Promise<void>> = {
      zoom: async round => { await page.getByRole("button", { name: round % 2 ? "缩小画布" : "放大画布", exact: true }).click(); await frame(); },
      pan: async round => { const box = (await stage.boundingBox())!; await drag(box.x + box.width / 2, box.y + 70, round % 2 ? 24 : -24); },
      node: async round => { const box = (await node.boundingBox())!; await drag(box.x + box.width / 2, box.y + 10, round % 2 ? 36 : -36); },
      save: async round => {
        await gestures.node!(round);
        const saved = page.evaluate(() => new Promise<void>(resolve => window.addEventListener("teamwork-fixture-saved", () => resolve(), { once: true })));
        const save = page.locator(".teamwork-topbar").getByRole("button", { name: "保存", exact: true });
        await expect(save).toBeEnabled(); await save.click(); await saved; await expect(save).toBeDisabled(); await frame();
      },
    };
    const report: Record<string, ScopeSample[]> = {};
    for (const [name, gesture] of Object.entries(gestures)) {
      await page.goto(`${server.resolvedUrls!.local[0]}e2e/fixtures/teamwork-canvas.html?seeded=1&idle=1`); await expect(stage).toBeVisible(); await expect(node).toBeVisible();
      const rounds = async () => { for (let i = 0; i < 14; i++) { await update(); const before = await place(); await gesture(i); expect(await place()).not.toBe(before); } };
      const before = await sampleScopes(page, "TeamworkWorkspace");
      await rounds(); const first = await sampleScopes(page, "TeamworkWorkspace");
      await rounds(); report[name] = [before, first, await sampleScopes(page, "TeamworkWorkspace")];
    }
    console.log(`Team work retention, ${partner}`, JSON.stringify(report));
    await info.attach("teamwork-retention", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
    for (const samples of Object.values(report)) {
      expect(samples[2]!.rendered - samples[1]!.rendered).toBeGreaterThanOrEqual(28);
      for (const { live } of samples) { expect(live).toBeGreaterThan(0); expect(live).toBeLessThanOrEqual(LIMIT); }
      expect(samples[2]!.live - samples[1]!.live).toBeLessThan(10);
    }
    await expectProbeSeesRetention(page, "TeamworkWorkspace", async () => { for (let i = 0; i < 28; i++) await update(); }, LIMIT);
    expect(errors).toEqual([]);
  } finally { await server.close(); }
});
