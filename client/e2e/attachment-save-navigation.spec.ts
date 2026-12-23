import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CHUNK_BYTES } from "../../src/client-protocol/index.js";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

for (const cancel of [false, true]) {
  test(cancel ? "a pending save can be cancelled after returning to its conversation" : "an attachment saves while another conversation is open", async ({ page }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "attachment-save-navigation-"));
    const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
    let releaseRange!: () => void;
    const heldRange = new Promise<void>(resolve => { releaseRange = resolve; });
    try {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('files','文件助手','fixture')");
      const source = await hub.store.createConversation("owner", ["files"], "文件对话", "file-source");
      const other = await hub.store.createConversation("owner", ["files"], "其他对话", "other-chat");
      const name = "example.bin", mime = "application/octet-stream";
      const bytes = Buffer.alloc(CHUNK_BYTES + 1024, 82);
      bytes.fill(83, CHUNK_BYTES);
      const size = bytes.length, sha256 = createHash("sha256").update(bytes).digest("hex");
      const attachmentId = await hub.attachments.importForBot("files", { conversationId: source.id, name, mime, size, sha256 }, bytes);
      await hub.store.publishBotMessage("files", { conversationId: source.id, blocks: [{ type: "file", attachmentId, name, size, mime }], status: "complete" });
      await hub.store.publishBotMessage("files", { conversationId: other.id, blocks: [{ type: "text", text: "另一条消息" }], status: "complete" });

      const endpoint = `${hub.url}/api/attachments/${attachmentId}`;
      const ranges: string[] = [];
      let cancelled = false;
      const expectedRanges = [`bytes=0-${CHUNK_BYTES - 1}`, `bytes=${CHUNK_BYTES}-${size - 1}`];
      await page.route(endpoint, async route => {
        if (route.request().method() === "GET") {
          const range = route.request().headers().range ?? "";
          ranges.push(range);
          if (range === expectedRanges[1]) await heldRange;
        }
        if (cancelled) await route.abort().catch(() => undefined);
        else await route.continue();
      });

      await page.goto(hub.url);
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      const code = page.getByLabel("配对码", { exact: true });
      await hub.auth.approve(await code.innerText(), "local-owner");
      await expect(code).toBeHidden({ timeout: 15_000 });
      await waitForClientOnline(page);
      await showDisconnectedBots(page);
      await selectConversation(page, source.title);

      const card = page.locator(".file-card:visible").filter({ hasText: name });
      const status = card.getByRole("status");
      const save = card.getByRole("button", { name: `另存为 ${name}`, exact: true });
      const open = card.getByRole("button", { name: "打开文件", exact: true });
      const cancelDownload = card.getByRole("button", { name: "取消下载", exact: true });
      await expect(save).toBeVisible();
      expect(ranges).toEqual([]);
      await save.click();
      await expect.poll(() => ranges).toEqual(expectedRanges);
      await expect(status).toHaveText("下载中 99%");
      await selectConversation(page, other.title);
      await expect(card).toHaveCount(0);
      await selectConversation(page, source.title);
      await expect(status).toHaveText("下载中 99%");
      await expect(cancelDownload).toBeVisible();
      await expect(save).toBeDisabled();
      await save.dispatchEvent("click");
      expect(ranges).toEqual(expectedRanges);

      const saveCalls: string[] = [];
      const written = createHash("sha256");
      await page.exposeFunction("recordAttachmentSave", (command: string, value?: string) => {
        if (command === "desktop_save_write") {
          const bytes = Buffer.from(value!, "base64");
          written.update(bytes);
          return bytes.length;
        }
        saveCalls.push(value === undefined ? command : `${command}:${value}`);
      });
      // Keep the paired Hub transport real. The bridge intercepts delivery only,
      // after the final HTTP range is already in flight.
      const savedPath = "/fixture/example.bin";
      await page.evaluate(({ size, savedPath }) => {
        Object.assign(window, { tarobotDesktop: {
          version: 1, engine: "electron", platform: "linux", openSocket() {}, on() { return () => {}; },
          async invoke(command: string, args: { data?: string; path?: string }) {
            const record = (window as unknown as { recordAttachmentSave(command: string, value?: string): Promise<number | undefined> }).recordAttachmentSave;
            if (command === "desktop_save_write") return { written: await record(command, args.data) };
            if (command === "desktop_save_begin") { await record(command); return { token: "fixture" }; }
            if (command === "desktop_save_commit") { await record(command); return { path: savedPath, size }; }
            if (command === "open_saved_file") await record(command, args.path);
            if (command === "desktop_save_cancel") await record(command);
          },
        } });
      }, { size, savedPath });

      if (cancel) {
        await cancelDownload.click();
        await expect(status).toHaveText(/^下载已取消/);
        cancelled = true;
        releaseRange();
        await selectConversation(page, other.title);
        await selectConversation(page, source.title);
        await expect(status).toHaveText(/^下载已取消/);
        await expect(open).toHaveCount(0);
        await expect(save).toBeEnabled();
        expect(saveCalls).toEqual([]);
      } else {
        await selectConversation(page, other.title);
        await expect(card).toHaveCount(0);
        releaseRange();
        await expect.poll(() => saveCalls).toEqual(["desktop_save_begin", "desktop_save_commit"]);
        expect(written.digest("hex")).toBe(sha256);
        await selectConversation(page, source.title);
        await expect(status).toHaveText("已下载");
        await expect(save).toHaveAttribute("title", "已下载，另存一份");
        await open.click();
        await expect.poll(() => saveCalls).toEqual(["desktop_save_begin", "desktop_save_commit", `open_saved_file:${savedPath}`]);
      }
      expect(ranges).toEqual(expectedRanges);
    } finally {
      releaseRange();
      await page.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
