import { preparePairing } from "./fixtures/pairing-invite.js";
import { expect, test, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gatewayIsolatedAnswers } from "../../src/gateway/isolated-answer.js";
import { GatewayTransport } from "../../src/gateway/transport.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { FAKE, fakeIlink } from "../../tests/helpers/fake-ilink.js";
import { openWorkspacePage, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

/** The real App, Host and Bot transport. Only Tencent and the model are stand-ins. */
async function setup(page: Page, options: { controller?: boolean } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "weixin-ui-"))), stateDir = path.join(root, "host"), closers: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  await mkdir(stateDir);
  const ilink = fakeIlink(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const hub = await HubServer.start({ stateDir, clientDir: path.resolve("dist"), weixin: { client: ilink.client(), pause: (ms, signal) => delay(Math.min(ms, 20), undefined, { signal }) } });
  closers.push(() => hub.close());
  const model = { answer: (message: string) => message.includes("删") ? '{"type":"outside"}' : `答：${message}` };
  for (const [id, name, engine] of [["alpha", "研究助手", "claude"], ["beta", "写作助手", "claude"], ["gamma", "代码助手", "codex"]] as const) {
    const secret = randomBytes(32).toString("base64url"), folder = path.join(root, id);
    await mkdir(folder); await writeFile(path.join(folder, "config.json"), JSON.stringify({ engine }), { mode: 0o600 });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)", [id, name, hashSecret(secret), engine]);
    const transport = new GatewayTransport({ stateDir: folder, url: `${hub.instanceUrl.replace("http", "ws")}/instance`, botId: id, secret, engine });
    const answers = gatewayIsolatedAnswers({ stateDir: folder, botId: id, unavailable: () => false, bridge: { answerIsolated: async input => ({ text: model.answer((input.input as { message: string }).message) }) } });
    transport.onCall = (method, raw, meta) => { if (method !== "isolated.answer") throw new Error("unexpected_method"); return answers.answer(raw, meta); };
    const ready = new Promise<void>(resolve => { transport.onBoot = async () => resolve(); });
    await transport.connect(); await ready; closers.push(() => transport.disconnect());
  }
  await page.goto(hub.url);
  await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  const code = await page.getByLabel("配对码", { exact: true }).innerText();
  if (options.controller === false) await hub.auth.approve(code, "local-owner");
  else {
    // This computer's own App enrolls through native IPC; a paired device can never be promoted later.
    const device = await hub.store.db.get<{ device_id: string; name: string; platform: "web"; public_key: string }>("SELECT device_id,name,platform,public_key FROM pairing_requests WHERE status='pending'");
    await hub.enrollLocalController({ deviceId: device!.device_id, name: device!.name, platform: device!.platform, publicKey: device!.public_key });
  }
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await showDisconnectedBots(page);
  await waitForClientOnline(page);
  const panel = page.locator(".weixin-settings");
  return {
    root, hub, ilink, model, errors, panel,
    open: async () => { await openWorkspacePage(page, "设置"); await page.locator('.settings-navigation [data-section="weixin"]').click(); await expect(panel).toBeVisible(); },
    close: async () => { await page.close(); while (closers.length) await closers.pop()!(); },
  };
}

test("links WeChat, confirms a request in a new draft and disconnects", async ({ page }, info) => {
  const app = await setup(page), { panel, ilink } = app;
  try {
    await app.open();
    await expect(panel).toContainText("聊天内容会经过腾讯");
    await expect(panel).toContainText("扫码连接 TaroBird");
    await expect(panel).not.toContainText(/clawbot/i);
    const choice = panel.getByLabel("由哪个 Bot 回复");
    await expect(choice.locator("option")).toHaveText(["研究助手", "写作助手"]);
    expect(ilink.state.calls).toEqual([]);
    await page.screenshot({ path: info.outputPath("1-off.png") });

    await panel.getByRole("button", { name: "显示二维码" }).click();
    await expect(panel.getByRole("img", { name: "微信绑定二维码" })).toBeVisible();
    await expect(panel).toContainText("确认连接 TaroBird");
    await expect(panel).not.toContainText(/clawbot/i);
    await page.screenshot({ path: info.outputPath("2-qr.png") });
    ilink.state.qr.push({ status: "scaned" }, ilink.confirmed());
    const code = await panel.getByLabel("要发送的数字").innerText();
    await expect(panel).toContainText("完成 TaroBird 身份验证");
    await expect(panel).not.toContainText(/clawbot/i);
    await page.screenshot({ path: info.outputPath("3-code.png") });
    ilink.deliver(ilink.message(code));
    await expect(panel).toContainText("已连接");
    expect(await page.content()).not.toContain(FAKE.token);

    ilink.deliver(ilink.message("帮我把下载里的旧文件删了"), ilink.message("不用了，也删掉这个"));
    const requests = panel.locator(".weixin-requests li");
    await expect(requests).toHaveCount(2, { timeout: 10_000 });
    await expect(requests.first()).toContainText("研究助手 会按它在 TaroBird 里的权限执行");
    await page.screenshot({ path: info.outputPath("4-requests.png") });
    await requests.nth(1).getByRole("button", { name: "拒绝" }).click();
    await expect(requests).toHaveCount(1);

    // The first creation is answered with an error after it was stored: trying again may not make a second one.
    let creations = 0;
    await page.route("**/api/conversations", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch(); creations++;
      await route.fulfill(creations === 1 ? { status: 503, json: { error: "lost_receipt" } } : { response });
    });
    await requests.getByRole("button", { name: "去确认" }).click();
    await expect(panel.getByRole("alert")).toContainText("未能确认操作是否完成");
    await expect(requests).toHaveCount(1);
    await requests.getByRole("button", { name: "去确认" }).click();
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("帮我把下载里的旧文件删了");
    await expect(panel).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("5-draft.png") });
    const conversations = await app.hub.store.db.all<{ id: string }>("SELECT id FROM conversations");
    expect(conversations).toHaveLength(1);
    expect((await app.hub.store.snapshot("owner", conversations[0]!.id)).messages).toHaveLength(0);
    expect((await app.hub.weixin.view(true)).requests).toEqual([]);

    await app.open();
    await panel.getByLabel("由哪个 Bot 回复").selectOption("beta");
    await page.getByRole("dialog", { name: "改由 写作助手 回复？" }).getByRole("button", { name: "更换", exact: true }).click();
    await expect(panel.getByLabel("由哪个 Bot 回复")).toHaveValue("beta");
    await panel.getByRole("button", { name: "停用", exact: true }).click();
    await expect(panel).toContainText("已停用");
    await panel.getByRole("button", { name: "恢复", exact: true }).click();
    await expect(panel).toContainText("已连接");
    await panel.getByRole("button", { name: "解除绑定" }).click();
    const dialog = page.getByRole("dialog", { name: "解除微信绑定？" });
    await expect(dialog).toContainText("TaroBird");
    await expect(dialog).not.toContainText(/clawbot/i);
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(panel).toContainText("已连接");
    await panel.getByRole("button", { name: "解除绑定" }).click();
    await dialog.getByRole("button", { name: "解除绑定", exact: true }).click();
    await expect(panel.getByRole("button", { name: "显示二维码" })).toBeVisible();
    expect(await readdir(path.join(app.root, "host"))).not.toContain("weixin-clawbot");
    expect(app.errors).toEqual([]);
  } finally { await app.close(); }
});

test("keeps an edited draft and does not bring back a rejected request", async ({ page }) => {
  const app = await setup(page), { panel, ilink } = app;
  try {
    await app.open();
    await panel.getByRole("button", { name: "显示二维码" }).click();
    ilink.state.qr.push(ilink.confirmed());
    ilink.deliver(ilink.message(await panel.getByLabel("要发送的数字").innerText()));
    ilink.deliver(ilink.message("删掉旧文件"));
    const requests = panel.locator(".weixin-requests li");
    await expect(requests).toHaveCount(1, { timeout: 10_000 });
    // The draft is saved, then closing the request fails.
    let refuse = true;
    await page.route("**/api/host-weixin", async route => {
      if (route.request().method() !== "POST" || !refuse) return route.continue();
      await route.fulfill({ status: 503, json: { error: "lost" } });
    });
    await requests.getByRole("button", { name: "去确认" }).click();
    await expect(panel.getByRole("alert")).toBeVisible();
    const [conversation] = await app.hub.store.db.all<{ id: string; title: string }>("SELECT id,title FROM conversations");
    await page.locator(".settings-back, .preferences-header button").first().click();
    await page.getByText(conversation!.title).first().click();
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await expect(composer).toHaveValue("删掉旧文件");
    await composer.fill("只列出旧文件，不要删");
    await page.waitForTimeout(500);
    refuse = false;
    await app.open();
    await requests.getByRole("button", { name: "去确认" }).click();
    await expect(panel).toHaveCount(0);
    await expect(composer).toHaveValue("只列出旧文件，不要删");
    expect(await app.hub.store.db.all("SELECT id FROM conversations")).toHaveLength(1);

    ilink.deliver(ilink.message("再删一次"));
    await app.open();
    await expect(requests).toHaveCount(1, { timeout: 10_000 });
    // Rejected from the command line while this page still shows it.
    await page.route("**/api/conversations", async route => {
      if (route.request().method() === "POST") await app.hub.weixin.execute({ action: "close-request", requestId: (await app.hub.weixin.view(true)).requests[0]!.id, outcome: "rejected" }, async () => undefined);
      await route.continue();
    });
    await requests.getByRole("button", { name: "去确认" }).click();
    await expect(panel.getByRole("alert")).toContainText("已经处理过或已过期");
    const drafts = await page.evaluate(async () => {
      const found: string[] = [];
      for (const { name } of await indexedDB.databases()) await new Promise<void>(resolve => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => { const db = request.result; if (!db.objectStoreNames.contains("settings")) { db.close(); return resolve(); } const all = db.transaction("settings").objectStore("settings").getAll(); all.onsuccess = () => { found.push(JSON.stringify(all.result)); db.close(); resolve(); }; };
        request.onerror = () => resolve();
      });
      return found.join();
    });
    expect(drafts).toContain("只列出旧文件");
    expect(drafts).not.toContain("再删一次");
    expect(app.errors).toEqual([]);
  } finally { await app.close(); }
});

test("authorizes one folder after confirmation and shows where results are", async ({ page }, info) => {
  const app = await setup(page), { panel, ilink } = app;
  // Temporary folders count as system folders on some platforms, so this one lives in the build output.
  const folder = await realpath(await mkdtemp(path.resolve("test-results", "weixin-folder-")).catch(async () => { await mkdir(path.resolve("test-results"), { recursive: true }); return mkdtemp(path.resolve("test-results", "weixin-folder-")); }));
  try {
    await writeFile(path.join(folder, "会议.md"), "# 周会\n\n讨论了发布计划。");
    await app.open();
    await panel.getByRole("button", { name: "显示二维码" }).click();
    ilink.state.qr.push(ilink.confirmed());
    ilink.deliver(ilink.message(await panel.getByLabel("要发送的数字").innerText()));
    await expect(panel).toContainText("未授权");
    await app.hub.weixin.execute({ action: "select-folder", folder }, async () => undefined);
    await expect(panel.locator(".weixin-folder code")).toHaveText(folder, { timeout: 10_000 });
    app.model.answer = () => '{"type":"document","title":"周会小结","summary":"已经整理好。"}\n# 小结';
    ilink.deliver(ilink.message("写份小结"));
    await expect.poll(() => ilink.texts().at(-1)).toContain("已存为新文件：周会小结-");
    const [name] = await readdir(path.join(folder, "TaroBird 结果"));
    expect(await readFile(path.join(folder, "TaroBird 结果", name!), "utf8")).toContain("# 小结");
    await page.screenshot({ path: info.outputPath("6-linked.png") });
    await panel.getByRole("button", { name: "取消授权" }).click();
    await expect(panel).toContainText("未授权");
    await panel.getByRole("button", { name: "选择…" }).click();
    await panel.getByRole("button", { name: "选择当前文件夹" }).click();
    const dialog = page.getByRole("dialog", { name: "授权这个文件夹？" });
    await expect(dialog).toContainText("请不要放入密码等敏感资料");
    await dialog.getByRole("button", { name: "授权", exact: true }).click();
    // The browser starts at the home folder, which is too much to hand over.
    await expect(panel.getByRole("alert")).toContainText("不能选择这个文件夹");
    await expect(panel).toContainText("未授权");
    expect(app.errors).toEqual([]);
  } finally { await app.close(); await rm(folder, { recursive: true, force: true }); }
});

test("only shows the state on a computer that does not run this Host", async ({ page }) => {
  const app = await setup(page, { controller: false }), { panel } = app;
  try {
    await app.open();
    await expect(panel).toContainText("请在运行这台主机的电脑上");
    await expect(panel.getByRole("button")).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.settings-navigation [data-section="weixin"]')).toHaveCount(0);
    expect(app.errors).toEqual([]);
  } finally { await app.close(); }
});
