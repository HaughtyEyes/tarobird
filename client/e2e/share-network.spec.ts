import { expect, test, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import type { SharedItem, ShareDelivery } from "../src/share-controller.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { mobileHome, selectMobileView } from "./fixtures/mobile.js";

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.profile.update({ name, revision: (await hub.profile.read()).revision });
  if (add) {
    await mobileHome(page).getByRole("button", { name: "我的", exact: true }).click();
    await mobileHome(page).getByRole("button", { name: "设备与网络", exact: true }).click();
    await page.getByRole("button", { name: "连接另一台电脑", exact: true }).click();
  } else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^消息/ }).click();
}

// Real paired Hubs and uploads. Only the source of the system share is simulated.
test("phone share searches online paired conversations and delivers only to the selected host", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "share-network-"));
  const first = await HubServer.start({ stateDir: path.join(root, "first"), clientDir: path.resolve("dist") });
  const second = await HubServer.start({ stateDir: path.join(root, "second"), maxFileBytes: 1024, origins: [first.url] });
  const context = await browser.newContext({ viewport: { width: 390, height: 850 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "zh-CN" });
  const page = await context.newPage();
  try {
    for (const hub of [first, second]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('video','剪辑助手','fixture',1),('sleep','休息中','fixture',0)");
      await hub.store.createConversation("owner", ["video"], "视频制作", "clip");
      await hub.store.createConversation("owner", ["sleep"], "离线会话", "sleep");
    }
    await page.addInitScript(() => {
      const payload = "x".repeat(4096);
      let item: SharedItem | undefined = { id: "884b9026-9029-4a6b-ad36-cd40b6f9a241", createdAt: Date.now(), text: "",
        files: [{ name: "video-notes.txt", type: "text/plain", size: payload.length }] };
      Object.assign(window, { Capacitor: {
        PluginHeaders: [{ name: "TaroCubShareInbox", methods: ["list", "prepare", "readChunk", "remove", "setMaxFileBytes", "pushTokenSnapshot"].map(name => ({ name, rtype: "promise" })) }],
        nativePromise: async (plugin: string, method: string, params: { delivery: ShareDelivery; offset: number; length: number }) => {
          if (plugin !== "TaroCubShareInbox") throw new Error("unexpected_native");
          if (method === "list") return { items: item ? [structuredClone(item)] : [] };
          if (method === "prepare" && item) { item.delivery ??= structuredClone(params.delivery); return structuredClone(item); }
          if (method === "readChunk") return { data: btoa(payload.slice(params.offset, params.offset + params.length)) };
          if (method === "remove") item = undefined;
          return {};
        },
      } });
    });
    await pair(page, first, "Studio");
    const active = page.locator(".host-workspace:not([hidden])");
    const firstHost = await active.getAttribute("data-active-host");
    await pair(page, second, "Laptop", true);
    await expect(active).not.toHaveAttribute("data-active-host", firstHost!);
    await page.evaluate(() => { Object.assign(window, { androidBridge: {} }); document.documentElement.dataset.platform = "android"; });
    await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^Bot/ }).click();
    await page.getByRole("button", { name: "待发送分享 (1)", exact: true }).click();
    const target = page.getByLabel("分享目标会话"), search = page.getByRole("searchbox");
    await target.click();
    const results = page.locator(".share-option:visible");
    await expect(results).toHaveCount(2);
    await expect(results.filter({ hasText: "离线会话" })).toHaveCount(0);
    await search.fill("剪辑"); await expect(results).toHaveCount(2);
    // The same incoming file exceeds the limit on Laptop only. Nothing
    // should be uploaded or pinned until a valid destination is selected.
    await search.fill("laptop"); await expect(results).toHaveCount(1);
    await results.first().click();
    await page.getByRole("button", { name: "发送分享", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "video-notes.txt" })).toContainText("1 KiB");
    await expect(target).toBeEnabled();
    await target.click();
    await search.fill("studio"); await expect(results).toHaveCount(1);
    await results.first().click();
    await expect(target).toContainText("Studio");
    await page.getByLabel("分享内容", { exact: true }).fill("请核对这份分镜");
    const count = (hub: HubServer) => hub.store.db.get("SELECT COUNT(*) AS n FROM attachments");
    for (const hub of [first, second]) expect(await count(hub)).toEqual({ n: 0 });
    await page.getByRole("button", { name: "发送分享", exact: true }).click();
    await expect.poll(() => first.store.db.get("SELECT COUNT(*) AS n FROM deliveries WHERE bot_id='video'")).toEqual({ n: 1 });
    expect(await first.store.db.get("SELECT name, complete FROM attachments")).toEqual({ name: "video-notes.txt", complete: 1 });
    expect(await count(second)).toEqual({ n: 0 });
    expect(await second.store.db.get("SELECT COUNT(*) AS n FROM deliveries")).toEqual({ n: 0 });
    await expect(page.locator(".share-inbox-button:visible")).toHaveCount(0);
  } finally {
    await context.close(); await second.close(); await first.close(); await rm(root, { recursive: true, force: true });
  }
});

test("share History matches the phone inbox across Hosts and keeps selection until explicit send (#1147)", async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "share-history-"));
  const first = await HubServer.start({ stateDir: path.join(root, "first"), clientDir: path.resolve("dist") });
  const second = await HubServer.start({ stateDir: path.join(root, "second"), origins: [first.url] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN", serviceWorkers: "block" });
  const page = await context.newPage();
  const linkId = "ff1d5648-aade-493e-8a60-08294d01bbf1";
  const fileId = "6c6e1bf4-36a6-482a-af63-5118367ddd83";
  const url = "https://example.test/share-history";
  try {
    await first.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('writer','Studio Bot','fixture',1),('offline','离线 Bot','fixture',0)");
    await second.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('writer','Laptop Bot','fixture',1)");
    const newest = await second.store.createConversation("owner", ["writer"], "同名会话", "shared");
    const middle = await first.store.createConversation("owner", ["writer"], "同名会话", "shared");
    const oldest = await second.store.createConversation("owner", ["writer"], "旧分镜", "older");
    await first.store.createConversation("owner", ["offline"], "离线 Bot 会话", "offline");
    for (const [hub, id] of [[second, oldest.id], [first, middle.id], [second, newest.id]] as const) {
      await hub.store.publishBotMessage("writer", { conversationId: id, blocks: [{ type: "text", text: "历史活动" }], status: "complete" });
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    await page.addInitScript(({ linkId, fileId, url }) => {
      const payload = "file for history";
      const items: SharedItem[] = [
        { id: linkId, createdAt: Date.now(), text: url, files: [] },
        { id: fileId, createdAt: Date.now(), text: "", files: [{ name: "history.txt", type: "text/plain", size: payload.length }] },
      ];
      const writes: string[] = [];
      Object.assign(window, { shareHistoryWrites: writes, Capacitor: {
        PluginHeaders: [{ name: "TaroCubShareInbox", methods: ["list", "prepare", "readChunk", "remove", "setMaxFileBytes", "pushTokenSnapshot"].map(name => ({ name, rtype: "promise" })) }],
        nativePromise: async (plugin: string, method: string, params: { id: string; delivery: ShareDelivery; offset: number; length: number }) => {
          if (plugin !== "TaroCubShareInbox") throw new Error("unexpected_native");
          if (method === "list") return { items: structuredClone(items) };
          if (["prepare", "readChunk", "remove"].includes(method)) writes.push(method + ":" + params.id);
          const index = items.findIndex(item => item.id === params.id);
          const item = items[index];
          if (method === "prepare" && item) { item.delivery ??= structuredClone(params.delivery); return structuredClone(item); }
          if (method === "readChunk" && item) return { data: btoa(payload.slice(params.offset, params.offset + params.length)) };
          if (method === "remove" && item) items.splice(index, 1);
          return {};
        },
      } });
    }, { linkId, fileId, url });

    await pair(page, first, "Studio");
    await pair(page, second, "Laptop", true);
    await page.evaluate(() => { Object.assign(window, { androidBridge: {} }); document.documentElement.dataset.platform = "android"; });
    await selectMobileView(page, "历史");
    const rows = mobileHome(page).locator(".mh-recent-list");
    await expect(rows.locator(".mh-row-title")).toHaveText(["同名会话", "同名会话", "旧分镜"]);
    await expect(rows.locator(".host-source-badge")).toHaveText(["Laptop", "Studio", "Laptop"]);
    await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^Bot/ }).click();

    await mobileHome(page).getByRole("button", { name: "待发送分享 (2)", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "选择会话", exact: true });
    const byHost = picker.getByRole("button", { name: "按主机", exact: true });
    const history = picker.getByRole("button", { name: "按历史", exact: true });
    const link = page.locator(`[data-share-id="${linkId}"]:visible`);
    const file = page.locator(`[data-share-id="${fileId}"]:visible`);
    const target = (draft: typeof link) => draft.getByRole("button", { name: "分享目标会话" });
    const send = (draft: typeof link) => draft.getByRole("button", { name: "发送分享", exact: true });
    const results = picker.locator(".share-option");
    const labels = results.locator("small");
    const studio = results.filter({ hasText: "Studio Bot" });
    const laptopNewest = results.filter({ hasText: "同名会话" }).filter({ hasText: "Laptop Bot" });
    const search = picker.getByRole("searchbox");
    const writes = () => page.evaluate(() => (window as Window & { shareHistoryWrites?: string[] }).shareHistoryWrites);
    const sharedMessage = (hub: HubServer, id: string) => hub.store.db.get<{ conversation_id: string; blocks_json: string }>(
      "SELECT conversation_id, blocks_json FROM messages WHERE client_msg_id=?", [`share_${id}`],
    );

    await target(link).click();
    await expect(byHost).toHaveAttribute("aria-pressed", "true");
    await expect(labels).toHaveText(["Laptop · Laptop Bot", "Laptop · Laptop Bot", "Studio · Studio Bot"]);
    await history.click();
    await expect(labels).toHaveText(["Laptop · Laptop Bot", "Studio · Studio Bot", "Laptop · Laptop Bot"]);
    await expect(results.locator("b")).toHaveText(["同名会话", "同名会话", "旧分镜"]);
    await studio.click();
    await expect(target(link)).toContainText("Studio");
    await target(link).click();
    await expect(history).toHaveAttribute("aria-pressed", "true");
    await expect(studio).toHaveAttribute("aria-pressed", "true");

    await search.fill("Laptop");
    await expect(results).toHaveCount(2);
    await expect(results.and(picker.locator('[aria-pressed="true"]'))).toHaveCount(0);
    await byHost.click();
    await expect(search).toHaveValue("Laptop");
    await expect(results).toHaveCount(2);
    await history.click();
    await search.fill("同名");
    await expect(labels).toHaveText(["Laptop · Laptop Bot", "Studio · Studio Bot"]);
    await expect(studio).toHaveAttribute("aria-pressed", "true");
    await expect(laptopNewest).toHaveAttribute("aria-pressed", "false");
    expect(await writes()).toEqual([]);
    expect(await sharedMessage(first, linkId)).toBeUndefined();
    expect(await sharedMessage(second, linkId)).toBeUndefined();

    await picker.getByRole("button", { name: "返回", exact: true }).click();
    await send(link).click();
    await expect.poll(() => sharedMessage(first, linkId)).toMatchObject({ conversation_id: middle.id, blocks_json: expect.stringContaining(url) });
    expect(await sharedMessage(second, linkId)).toBeUndefined();
    await expect.poll(writes).toEqual([`prepare:${linkId}`, `remove:${linkId}`]);

    await target(file).click();
    await expect(byHost).toHaveAttribute("aria-pressed", "true");
    await history.click();
    await studio.click();
    await target(file).click();
    await first.close();
    await expect(labels).toHaveText(["Laptop · Laptop Bot", "Laptop · Laptop Bot"]);
    await search.fill("studio");
    await expect(picker.getByRole("status")).toHaveText("没有匹配的会话");
    await picker.getByRole("button", { name: "返回", exact: true }).click();
    await expect(send(file)).toBeDisabled();
    await target(file).click();
    await laptopNewest.click();
    expect(await writes()).toEqual([`prepare:${linkId}`, `remove:${linkId}`]);
    expect(await second.store.db.get("SELECT COUNT(*) AS n FROM attachments")).toEqual({ n: 0 });
    expect(await sharedMessage(second, fileId)).toBeUndefined();

    await send(file).click();
    await expect.poll(() => sharedMessage(second, fileId)).toMatchObject({ conversation_id: newest.id, blocks_json: expect.stringContaining("history.txt") });
    expect(await second.store.db.get("SELECT name, complete FROM attachments")).toEqual({ name: "history.txt", complete: 1 });
    await expect(page.locator(".share-inbox-button:visible")).toHaveCount(0);
    const calls = (await writes())!;
    expect(calls.slice(0, 3)).toEqual([`prepare:${linkId}`, `remove:${linkId}`, `prepare:${fileId}`]);
    expect(new Set(calls.slice(3, -1))).toEqual(new Set([`readChunk:${fileId}`]));
    expect(calls.at(-1)).toBe(`remove:${fileId}`);
  } finally {
    await context.close(); await second.close(); await first.close(); await rm(root, { recursive: true, force: true });
  }
});
