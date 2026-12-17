import { expect, test, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import type { SharedItem, ShareDelivery } from "../src/share-controller.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { mobileHome } from "./fixtures/mobile.js";

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.profile.update({ name, revision: (await hub.profile.read()).revision });
  if (add) {
    await mobileHome(page).getByRole("button", { name: "我的", exact: true }).click();
    await mobileHome(page).getByRole("button", { name: "设备与网络", exact: true }).click();
    await page.getByRole("dialog", { name: "设备与网络", exact: true }).getByRole("button", { name: /^此设备连接另一台主机/ }).click();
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
