import { _electron, test as base, expect, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { utils, write } from "xlsx";
import type { WorkbenchBroker } from "../../src/hub/workbench.js";
import { HubServer } from "../../src/hub/server.js";
import { buildPreload } from "../scripts/electron-preload.mjs";
import { isolatedRoot } from "../electron/isolation.mjs";
import { helperEnvironment } from "../electron/helper-rpc.mjs";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { closeSidePanel, openFilesTab, openSidePanel, sidePanelToggle } from "./fixtures/side-panel.js";

type Ui = { page: Page; root: string; tls?: { key: Buffer; cert: Buffer }; ca?: string };
const nativeBinary = process.env.PW_FILE_PREVIEW_ELECTRON;
const test = nativeBinary ? base.extend<{ ui: Ui }>({
  ui: async ({}, use) => {
    const helper = process.env.PW_FILE_PREVIEW_CORE;
    if (!helper) throw new Error("PW_FILE_PREVIEW_CORE must point to the isolated desktop core");
    const root = await mkdtemp(path.join(await isolatedRoot(process.env.PW_FILE_PREVIEW_LAB), "file-preview-"));
    const openssl = (...args: string[]) => execFileSync(process.env.PW_FILE_PREVIEW_OPENSSL ?? "openssl", args, { cwd: root, stdio: "ignore" });
    try {
      // Same ephemeral, loopback-only TLS trust as the existing native transport fixtures.
      openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1",
        "-subj", "/CN=File Preview Test CA", "-addext", "basicConstraints=critical,CA:TRUE");
      openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "hub.key", "-out", "hub.csr", "-subj", "/CN=File Preview Fixture");
      await writeFile(path.join(root, "leaf.ext"), "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
      openssl("x509", "-req", "-in", "hub.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "hub.crt", "-days", "1", "-extfile", "leaf.ext");
      const [key, cert, ca] = await Promise.all(["hub.key", "hub.crt", "ca.crt"].map(name => readFile(path.join(root, name))));
      const preload = await buildPreload(path.join(root, "preload"));
      const config = path.join(root, "config.json");
      await writeFile(config, JSON.stringify({ assets: path.resolve("dist"), preload, helper, freshProfile: true }));
      const app = await _electron.launch({ executablePath: nativeBinary, env: helperEnvironment(),
        args: [path.resolve("electron/tests/runtime-main.mjs"), `--tarobot-acceptance=${config}`, "--lang=zh-CN"] });
      try {
        const page = await app.firstWindow();
        await (await app.browserWindow(page)).evaluate(window => { window.setContentSize(1360, 900); window.show(); });
        await use({ page, root, tls: { key, cert }, ca: ca.toString().replace(/-----[^-]+-----|\s/g, "") });
      } finally { await app.close(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  },
}) : base.extend<{ ui: Ui }>({
  ui: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "file-preview-"));
    try { await use({ page, root }); }
    finally { await rm(root, { recursive: true, force: true }); }
  },
});
test.use({ serviceWorkers: "block" });
test.setTimeout(100_000);

const panel = (page: Page) => page.getByRole("complementary", { name: "工作台", exact: true });
const pane = (page: Page, name: string) => panel(page).getByRole("tabpanel", { name, exact: true });
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const row = (page: Page, name: string) => page.locator("aside.workspace-files-panel:visible .wf-row").filter({ has: page.locator(".wf-name").getByText(name, { exact: true }) });
const html = '<h1>HTML_SOURCE</h1><script>window.filePreviewFixtureRan = true</script>';
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>SVG_SOURCE</text><script>window.filePreviewFixtureRan = true</script></svg>';
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFgAAAABJRU5ErkJggg==", "base64");

async function pin(page: Page, source: Locator) {
  await source.click({ button: "right" });
  await page.getByRole("menuitem", { name: "在侧边栏预览", exact: true }).click();
}

async function pairFixtureHost({ page, ca }: Ui, hub: HubServer) {
  const welcome = page.getByRole("heading", { name: "把你的 AI 助手，安顿在这台电脑里" });
  const paste = page.getByRole("button", { name: "粘贴连接信息", exact: true });
  await expect(welcome.or(paste).first()).toBeVisible();
  if (await welcome.isVisible()) {
    const remoteOnly = page.getByRole("button", { name: "先连接另一台电脑", exact: true });
    if (!await remoteOnly.isVisible()) await page.getByRole("button", { name: "连接另一台电脑", exact: true }).click();
    await remoteOnly.click();
  }
  await preparePairing(page, hub, [{ name: "Direct", url: hub.url, ...(ca ? { certificateAuthority: ca } : {}) }]);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
}

async function fixture(ui: Ui, formats: boolean, run: (workspace: string, hub: HubServer, conversationId: string) => Promise<void>) {
  const { page, root, tls } = ui;
  const stateDir = path.join(root, "hub");
  const workspace = path.join(root, "workspace");
  const botDir = path.join(stateDir, "bots", "file_preview_bot");
  await mkdir(workspace, { recursive: true });
  await mkdir(botDir, { recursive: true });
  await writeFile(path.join(botDir, "config.json"), JSON.stringify({ workspacePath: workspace }));
  await writeFile(path.join(workspace, "part.md"), "# 初稿校验\n");
  await writeFile(path.join(workspace, "scene.txt"), "WORKSPACE_SCENE\n");
  await writeFile(path.join(workspace, ".env"), "FIXTURE_ONLY=confirmation\n");
  const hub = await HubServer.start({ stateDir, tls, clientDir: path.resolve("dist") });
  try {
    (hub as unknown as { botManager: unknown }).botManager = {
      owns: async (id: string) => id === "file_preview_bot",
      beginShutdown: () => {},
      close: async () => {},
      shutdownComplete: true,
    };
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('file_preview_bot','阅读测试助手','fixture',1)");
    const a = await hub.store.createConversation("owner", ["file_preview_bot"], "固定预览对话", "preview_a");
    await hub.store.createConversation("owner", ["file_preview_bot"], "隔离检查对话", "preview_b");
    const files: [string, Buffer, string][] = [["scene.txt", Buffer.from("ATTACHMENT_SCENE\n"), "text/plain"]];
    if (formats) {
      const book = utils.book_new();
      utils.book_append_sheet(book, utils.aoa_to_sheet([["WORKSHEET_CELL"]]), "Sheet");
      files.push(
        ["preview.html", Buffer.from(html), "text/html"],
        ["preview.svg", Buffer.from(svg), "image/svg+xml"],
        ["sample.png", png, "image/png"],
        ["reading.pdf", await readFile("e2e/fixtures/pdf/reading.pdf"), "application/pdf"],
        ["reading.docx", await readFile("e2e/fixtures/documents/reading.docx"), "application/octet-stream"],
        ["reading.xlsx", Buffer.from(write(book, { bookType: "xlsx", type: "buffer" })), "application/octet-stream"],
      );
      for (const [name, content] of files.slice(1)) await writeFile(path.join(workspace, name), content);
    }
    for (const [name, bytes, mime] of files) {
      const attachmentId = await hub.attachments.importForBot("file_preview_bot", { conversationId: a.id, name, mime, size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex") }, bytes);
      await hub.store.publishBotMessage("file_preview_bot", { conversationId: a.id, status: "complete",
        blocks: [{ type: "file", attachmentId, name, mime, size: bytes.length }] });
    }

    if (!tls) await page.goto(hub.url);
    await pairFixtureHost(ui, hub);
    await waitForClientOnline(page); await showDisconnectedBots(page);
    await selectConversation(page, a.title);
    await run(workspace, hub, a.id);
  } finally { await hub.close(); }
}

test("both sources drag and open by menu, stay beside chat, and persist only within their conversation", async ({ ui }) => {
  const { page } = ui;
  await fixture(ui, false, async (workspace, hub, conversationId) => {
    const attachment = card(page, "scene.txt");
    const draft = page.locator(".conversation-main textarea:visible").last();
    await draft.fill("继续写作");
    await openSidePanel(page);
    const strip = panel(page).locator(".workbench-tabrow");
    // An unrelated native drag with only the custom MIME must not open a tab.
    await strip.evaluate(node => {
      const transfer = new DataTransfer();
      transfer.setData("application/x-tarobird-workbench-file", "fixture-token");
      node.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    await expect(panel(page).getByRole("tab", { name: "scene.txt", exact: true })).toHaveCount(0);
    await attachment.dragTo(strip, { sourcePosition: { x: 12, y: 12 } });
    await expect(pane(page, "scene.txt").getByText("ATTACHMENT_SCENE", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "文件预览", exact: true })).toHaveCount(0);
    const broker = (hub as unknown as { workbench: WorkbenchBroker }).workbench;
    const registrations = async () => (await broker.list({ userId: "owner", conversationId,
      actor: { kind: "bot", id: "file_preview_bot", name: "Fixture Bot" }, validate: async () => undefined })).filter(item => item.visible && item.capabilities.includes("whiteboard.v1"));
    await expect.poll(async () => (await registrations()).length).toBeGreaterThan(0);
    for (const registration of await registrations()) {
      expect(registration.tabs).toEqual([]);
      expect(registration.activeTabId).toBeUndefined();
    }
    await expect(draft).toBeVisible();
    const width = panel(page).locator(".side-resize-handle");
    const before = Number(await width.getAttribute("aria-valuenow"));
    const limit = Number(await width.getAttribute("aria-valuemax"));
    await width.press(before + 15 <= limit ? "ArrowLeft" : "ArrowRight");
    await expect.poll(async () => Number(await width.getAttribute("aria-valuenow"))).not.toBe(before);

    await closeSidePanel(page);
    await attachment.getByRole("button", { name: "预览", exact: true }).press("Shift+F10");
    const messageMenu = page.getByRole("menu", { name: "消息操作", exact: true });
    await expect(messageMenu.getByRole("menuitem", { name: "转发", exact: true })).toBeEnabled();
    await messageMenu.getByRole("menuitem", { name: "在侧边栏预览", exact: true }).click();
    await expect(panel(page).getByRole("tab", { name: "scene.txt", exact: true })).toHaveCount(1);
    await openFilesTab(page);
    const filesStrip = page.locator("aside.workspace-files-panel:visible .workbench-tabrow");
    await row(page, "part.md").dragTo(filesStrip, { sourcePosition: { x: 12, y: 12 } });
    await expect(pane(page, "part.md").getByRole("heading", { name: "初稿校验", exact: true })).toBeVisible();
    await writeFile(path.join(workspace, "part.md"), "# 更新后校验\n");
    await pane(page, "part.md").getByRole("button", { name: "刷新文件预览", exact: true }).click();
    await expect(pane(page, "part.md").getByRole("heading", { name: "更新后校验", exact: true })).toBeVisible();

    await panel(page).getByRole("button", { name: "分屏", exact: true }).click();
    const split = page.getByRole("dialog", { name: "选择分屏标签", exact: true });
    for (const name of ["scene.txt", "part.md"]) await split.getByRole("checkbox", { name, exact: true }).check();
    await split.getByRole("button", { name: "应用分屏", exact: true }).click();
    await expect(pane(page, "scene.txt")).toBeVisible();
    await expect(pane(page, "part.md")).toBeVisible();
    await pane(page, "part.md").getByRole("button", { name: "放大当前区域", exact: true }).click();
    await expect(pane(page, "scene.txt")).toBeHidden();
    await panel(page).getByRole("button", { name: "返回分屏", exact: true }).click();
    await expect(pane(page, "scene.txt")).toBeVisible();

    await openFilesTab(page);
    await pin(page, row(page, "scene.txt"));
    await expect(panel(page).getByRole("tab", { name: "scene.txt", exact: true })).toHaveCount(2);
    const currentScene = panel(page).getByRole("tab", { name: "scene.txt", exact: true }).and(panel(page).locator('[aria-selected="true"]'));
    await expect(page.locator(`[id="${await currentScene.getAttribute("aria-controls")}"]`).getByText("WORKSPACE_SCENE", { exact: true })).toBeVisible();

    await selectConversation(page, "隔离检查对话");
    await expect(sidePanelToggle(page)).toHaveAttribute("aria-expanded", "false");
    await openSidePanel(page);
    await expect(panel(page).getByRole("tab", { name: "part.md", exact: true })).toHaveCount(0);
    await selectConversation(page, "固定预览对话");
    await expect(panel(page).getByRole("tab", { name: "part.md", exact: true })).toBeVisible();
    await expect(draft).toHaveValue("继续写作");
    await page.reload(); await waitForClientOnline(page); await selectConversation(page, "固定预览对话");
    await openSidePanel(page);
    await panel(page).getByRole("tab", { name: "part.md", exact: true }).click();
    await expect(pane(page, "part.md").getByRole("heading", { name: "更新后校验", exact: true })).toBeVisible();
  });
});

test("sidebar readers render real documents and keep HTML, SVG and sensitive files passive", async ({ ui }) => {
  const { page } = ui;
  await fixture(ui, true, async () => {
    for (const source of ["attachment", "workspace"]) {
      for (const name of ["preview.html", "preview.svg", "sample.png", "reading.pdf", "reading.docx", "reading.xlsx"]) {
        if (source === "workspace") await openFilesTab(page);
        await pin(page, source === "workspace" ? row(page, name) : card(page, name));
        const reader = pane(page, name);
        if (name.endsWith(".html") || name.endsWith(".svg")) {
          await expect(reader.locator("code")).toHaveText(name.endsWith(".html") ? html : svg);
          await expect(reader.locator("iframe,object,embed,script,img")).toHaveCount(0);
          expect(await page.evaluate(() => Reflect.get(window, "filePreviewFixtureRan"))).toBeUndefined();
        } else if (name.endsWith(".png")) {
          await expect.poll(() => reader.getByRole("img", { name }).evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1);
        } else if (name.endsWith(".pdf")) {
          await expect(reader.getByText("PAGE_1_CONTENT", { exact: true })).toBeVisible();
        } else if (name.endsWith(".docx")) {
          await expect(reader.getByRole("heading", { name: "文档阅读预览", exact: true })).toBeVisible();
        } else {
          await expect(reader.getByRole("cell", { name: "WORKSHEET_CELL", exact: true })).toBeVisible();
        }
      }
    }
    await openFilesTab(page);
    await pin(page, row(page, ".env"));
    const sensitive = pane(page, ".env");
    const reveal = sensitive.getByRole("button", { name: "确认查看内容", exact: true });
    await expect(reveal).toBeVisible();
    await expect(sensitive.getByText("FIXTURE_ONLY=confirmation")).toHaveCount(0);
    await reveal.click();
    await expect(sensitive.locator("code")).toHaveText("FIXTURE_ONLY=confirmation");
    await sensitive.getByRole("button", { name: "刷新文件预览", exact: true }).click();
    await expect(reveal).toBeVisible();
    await expect(sensitive.locator("code")).toHaveCount(0);
  });
});

async function selectVisibleChat(page: Page, title: string) {
  await page.locator(".conversation-row:visible").filter({ has: page.getByText(title, { exact: true }) }).click();
  await expect(page.getByRole("heading", { name: title, exact: true, level: 1 })).toBeVisible();
}

test(`separates matching workspace files on different Hosts${nativeBinary ? "" : " and survives a Chromium renderer crash"}`, async ({ ui }) => {
  const { page, root, tls } = ui;
  await fixture(ui, false, async (_workspace, primary, conversationId) => {
    await openFilesTab(page);
    await pin(page, row(page, "part.md"));
    await expect(pane(page, "part.md").getByRole("heading", { name: "初稿校验", exact: true })).toBeVisible();
    const secondaryState = path.join(root, "secondary");
    const otherWorkspace = path.join(root, "other-workspace");
    const botDir = path.join(secondaryState, "bots", "file_preview_bot");
    await mkdir(otherWorkspace, { recursive: true });
    await mkdir(botDir, { recursive: true });
    await writeFile(path.join(botDir, "config.json"), JSON.stringify({ workspacePath: otherWorkspace }));
    await writeFile(path.join(otherWorkspace, "part.md"), "# 另一主机内容\n");
    const secondary = await HubServer.start({ stateDir: secondaryState, tls, origins: [primary.url] });
    try {
      (secondary as unknown as { botManager: unknown }).botManager = {
        owns: async (id: string) => id === "file_preview_bot", beginShutdown: () => {}, close: async () => {}, shutdownComplete: true,
      };
      await secondary.profile.update({ name: "第二台预览主机", revision: (await secondary.profile.read()).revision });
      await secondary.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('file_preview_bot','阅读测试助手','fixture',1)");
      // Deliberately use the same conversation ID, Bot ID and workspace-relative filename on both Hosts.
      await secondary.store.db.run("INSERT INTO conversations(id,type,title,owner_id,created_at) VALUES(?,'direct','另一主机对话','owner',?)", [conversationId, Date.now()]);
      await secondary.store.db.run("INSERT INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,'user','owner'),(?,'bot','file_preview_bot')", [conversationId, conversationId]);

      await clickAppAction(page, "连接另一台主机");
      await pairFixtureHost(ui, secondary);
      await waitForClientOnline(page);
      await selectVisibleChat(page, "另一主机对话");
      await expect(sidePanelToggle(page)).toHaveAttribute("aria-expanded", "false");
      await openSidePanel(page);
      await expect(panel(page).getByRole("tab", { name: "part.md", exact: true })).toHaveCount(0);
      await openFilesTab(page);
      await pin(page, row(page, "part.md"));
      await expect(pane(page, "part.md").getByRole("heading", { name: "另一主机内容", exact: true })).toBeVisible();
      await selectVisibleChat(page, "固定预览对话");
      await expect(pane(page, "part.md").getByRole("heading", { name: "初稿校验", exact: true })).toBeVisible();

      if (!tls) {
        // Retire the renderer without unload or a clean close, then use the
        // same isolated browser storage from a new renderer.
        const cdp = await page.context().newCDPSession(page);
        const crashed = page.waitForEvent("crash");
        void cdp.send("Page.crash").catch(() => undefined);
        await crashed;
        const resumed = await page.context().newPage();
        await resumed.goto(primary.url);
        await waitForClientOnline(resumed);
        for (const [title, heading] of [["固定预览对话", "初稿校验"], ["另一主机对话", "另一主机内容"]]) {
          await selectVisibleChat(resumed, title);
          await openSidePanel(resumed);
          await panel(resumed).getByRole("tab", { name: "part.md", exact: true }).click();
          await expect(pane(resumed, "part.md").getByRole("heading", { name: heading, exact: true })).toBeVisible();
        }
        await resumed.close();
      }
    } finally { await secondary.close(); }
  });
});
