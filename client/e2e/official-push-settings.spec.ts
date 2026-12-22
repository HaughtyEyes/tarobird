import { test, expect } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";
import type { ViteDevServer } from "vite";
import { fileURLToPath } from "node:url";

/** iPhone alerts through the TaroBird push service need no setup: one switch,
 * one silent verification of this phone, generic reminders only. Self-managed
 * APNs and Android keep their own behavior. */
let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ resolve: { alias: [
    { find: /^@capacitor\/core$/, replacement: fileURLToPath(new URL("./fixtures/notification-readiness-core.ts", import.meta.url)) },
    { find: /^@capacitor\/push-notifications$/, replacement: fileURLToPath(new URL("./fixtures/notification-readiness-push.ts", import.meta.url)) },
    { find: /^@capacitor\/app$/, replacement: fileURLToPath(new URL("./fixtures/notification-readiness-app.ts", import.meta.url)) },
  ] }, server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });
const open = async (page: any, query: string, width = 390) => {
  await page.setViewportSize({ width, height: 844 });
  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/notification-readiness.html?permission=granted&" + query);
  await page.waitForFunction(() => !!window.readinessFixture);
};
const toggle = (page: any, name: string) => page.getByRole("switch", { name, exact: true });
const writes = (page: any) => page.evaluate(() => window.readinessFixture.fixture.writes);
const routes = async (page: any) => (await writes(page)).map((w: any) => `${w.method} ${w.route}`);
const calls = (page: any) => page.evaluate(() => window.readinessFixture.nativeState.calls);
const grants = (page: any) => page.evaluate(() => window.readinessFixture.grants());
const fits = (page: any) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const ON = ["POST /api/push/official/start", "POST /api/push/official/confirm", "PUT /api/notifications"];
const generic = "只显示通用提醒";
const disclosure = "提醒经 TaroBird 推送服务和 Apple 发送，只含通用提示，不含聊天内容。关闭提醒会同时撤销登记。";
const waiting = "正在验证此设备，通常只需几秒，最长约 2 分钟…";

for (const [width, theme] of [[390, "light"], [320, "dark"]] as const) test(`one switch verifies this phone silently and turns alerts on (${width} ${theme})`, async ({ page }, info) => {
  await open(page, `platform=ios&official=off&enabled=false&theme=${theme}`, width);
  // Looking at the page never prompts, reads a token or asks for a verification.
  await expect(toggle(page, "消息提醒")).toBeEnabled();
  await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByText(disclosure, { exact: true })).toBeVisible();
  await expect(page.getByText(generic, { exact: true })).toBeVisible();
  await expect(toggle(page, "显示消息详情")).toHaveCount(0);
  await expect(page.locator(".settings-callout")).toHaveCount(0);
  expect(await writes(page)).toEqual([]); expect(await calls(page)).not.toContain("PROMPT"); expect(await calls(page)).not.toContain("APNs register");
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath("official-off.png"), fullPage: true });
  await page.evaluate(() => { window.readinessFixture.fixture.holdVerification = true; });
  await toggle(page, "消息提醒").click();
  await expect(page.getByText(waiting, { exact: true })).toBeVisible();
  await expect(toggle(page, "消息提醒")).toBeDisabled(); await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => routes(page)).toEqual(ON.slice(0, 1)); expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath("official-verifying.png"), fullPage: true });
  await page.evaluate(() => window.readinessFixture.verification.deliver());
  await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("接收条件已就绪", { exact: true })).toBeVisible();
  // The token goes out for this verification only, never as a stored subscription.
  expect(await routes(page)).toEqual(ON);
  expect((await writes(page))[0].body).toMatchObject({ topic: "com.tarobot.client", locale: "zh" }); expect((await writes(page))[0].body).not.toHaveProperty("expectedRevision");
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath("official-on.png"), fullPage: true });
});

test("a verification for another Host or attempt turns nothing on; waiting ends with 'try later'", async ({ page }, info) => {
  await page.clock.install(); await open(page, "platform=ios&official=off&enabled=false");
  await page.evaluate(() => { window.readinessFixture.fixture.holdVerification = true; });
  await toggle(page, "消息提醒").click(); await expect.poll(() => routes(page)).toEqual(ON.slice(0, 1));
  await page.evaluate(() => { const v = window.readinessFixture.verification; v.deliver({ hostId: "hub_" + "b".repeat(64) }); v.deliver({ attempt: "X".repeat(43) }); v.deliver({ code: "bad" }); });
  await expect(page.getByText(waiting, { exact: true })).toBeVisible(); expect(await routes(page)).toEqual(ON.slice(0, 1));
  await page.clock.fastForward(116_000);
  await expect(page.getByRole("alert")).toHaveText("没有等到 Apple 送达的验证，iOS 可能暂时限制了静默推送。请过一会儿再试；提醒尚未接通。");
  await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "false"); await expect(toggle(page, "消息提醒")).toBeEnabled();
  await page.screenshot({ path: info.outputPath("official-timeout.png"), fullPage: true });
  // Nothing is repeated without another tap.
  await page.evaluate(() => window.readinessFixture.foreground()); await page.clock.fastForward(600_000); expect(await routes(page)).toEqual(ON.slice(0, 1));
  await page.evaluate(() => { window.readinessFixture.fixture.holdVerification = false; }); await toggle(page, "消息提醒").click();
  await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true"); await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const [step, reason, text] of [["start", "push_gateway_unavailable", "暂时连不上推送服务"], ["start", "push_gateway_busy", "验证次数过多"], ["start", "push_token_rejected", "App Store 或 TestFlight"], ["start", "push_clock_skew", "主机的时间不准"], ["confirm", "push_challenge_expired", "这次验证已失效"]] as const) test(`${reason} is explained and leaves alerts off`, async ({ page }) => {
  await open(page, "platform=ios&official=off&enabled=false");
  await page.evaluate(([step, reason]) => { window.readinessFixture.fixture.officialError = { [step]: reason }; }, [step, reason]);
  await toggle(page, "消息提醒").click();
  await expect(page.getByRole("alert")).toContainText(text); await expect(page.getByRole("alert")).not.toContainText("push_");
  await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "false"); await expect(toggle(page, "消息提醒")).toBeEnabled();
  expect(await routes(page)).not.toContain("PUT /api/notifications");
  await expect.poll(() => grants(page)).toEqual([]);
});

test("turning alerts off withdraws this phone directly too, and repeats it if the service is away", async ({ page }) => {
  await open(page, "platform=ios&official=active"); await expect(page.getByText("接收条件已就绪", { exact: true })).toBeVisible();
  await page.evaluate(() => { window.readinessFixture.fixture.revokeFails = true; });
  await toggle(page, "消息提醒").click(); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "false");
  expect(await routes(page)).toEqual(["PUT /api/notifications"]); await expect(page.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.readinessFixture.fixture.revokes)).toEqual([{ hostId: expect.stringMatching(/^hub_[0-9a-f]{64}$/), grant: "G".repeat(43), revoke: "R".repeat(43) }]);
  await expect.poll(() => grants(page)).toMatchObject([{ phase: "revoking", tries: 1 }]);
  // Turning them on again is a new permission.
  await toggle(page, "消息提醒").click(); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true");
  const start = (await writes(page)).find((w: any) => w.route.endsWith("/start")); expect(start.body.grant).not.toBe("G".repeat(43));
});

test("other choices keep the saved preview value while the push service hides it", async ({ page }) => {
  await open(page, "platform=ios&official=active");
  await page.evaluate(() => { const c = window.readinessFixture.connection; c.acceptNotificationPreferences({ ...c.state.notifications.preferences, showPreview: false }); });
  await toggle(page, "收到文件").click(); await expect(toggle(page, "收到文件")).toHaveAttribute("aria-checked", "false");
  expect((await writes(page))[0].body).toMatchObject({ enabled: true, filesReceived: false, showPreview: false }); expect(await grants(page)).toMatchObject([{ phase: "live" }]);
});

for (const [name, query] of [["the Host lost its ticket", "official=off&subscribed=false"], ["this phone's record is gone", "official=active&granted=false"]] as const) test(`reconnects on request when ${name}`, async ({ page }, info) => {
  await open(page, `platform=ios&${query}`); const readiness = page.locator(".notification-readiness");
  await expect(readiness).toHaveAttribute("data-state", "subscription"); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true");
  expect(await writes(page)).toEqual([]);
  await page.evaluate(() => { window.readinessFixture.fixture.holdVerification = true; });
  await readiness.getByRole("button", { name: "重新连接推送", exact: true }).click();
  await expect(readiness.getByText("正在验证此设备…", { exact: true })).toBeVisible(); await expect.poll(() => routes(page)).toEqual(ON.slice(0, 1));
  await page.screenshot({ path: info.outputPath("official-reconnect.png"), fullPage: true });
  await page.evaluate(() => window.readinessFixture.verification.deliver());
  await expect(readiness).toHaveAttribute("data-state", "ready"); expect(await routes(page)).toEqual(ON.slice(0, 2));
  expect((await writes(page))[0].body.expectedRevision).toBeTruthy();
});

test("a failed reconnect says why and keeps the switch on", async ({ page }) => {
  await open(page, "platform=ios&official=off&subscribed=false"); const readiness = page.locator(".notification-readiness");
  await page.evaluate(() => { window.readinessFixture.fixture.officialError = { start: "push_gateway_busy" }; });
  await readiness.getByRole("button", { name: "重新连接推送", exact: true }).click();
  await expect(readiness.getByRole("alert")).toHaveText("验证次数过多，请过一会儿再试。"); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true");
});

test("system permission, connection and delivery stay separate", async ({ page }) => {
  await open(page, "platform=ios&official=active"); const readiness = page.locator(".notification-readiness");
  await expect(readiness).toHaveAttribute("data-state", "ready");
  await page.evaluate(() => { window.readinessFixture.nativeState.permission = "denied"; window.readinessFixture.foreground(); });
  await expect(readiness).toHaveAttribute("data-state", "denied"); await expect(readiness.getByRole("button", { name: "前往系统设置", exact: true })).toBeVisible();
  await page.evaluate(() => { window.readinessFixture.nativeState.permission = "granted"; window.readinessFixture.foreground(); });
  await expect(readiness).toHaveAttribute("data-state", "ready"); await readiness.locator("summary").click();
  await expect(readiness).toContainText("实际提醒仍取决于网络、系统和勿扰设置");
});

test("opening the App checks the connection without verifying again; renewal replaces the grant", async ({ page }) => {
  const settled = () => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  await open(page, "platform=ios&official=active"); await page.evaluate(() => { window.readinessFixture.startNativeMaintenance(); }); await settled();
  await page.evaluate(() => window.readinessFixture.foreground()); await settled(); expect(await writes(page)).toEqual([]);
  await open(page, "platform=ios&official=renew"); await page.evaluate(() => { window.readinessFixture.startNativeMaintenance(); });
  await expect.poll(() => routes(page)).toEqual(ON.slice(0, 2)); const [start] = await writes(page);
  expect(start.body.grant).not.toBe("G".repeat(43)); expect(start.body.expectedRevision).toBeTruthy();
  await expect.poll(() => page.evaluate(() => window.readinessFixture.fixture.revokes.map((item: any) => item.grant))).toEqual(["G".repeat(43)]);
  // A Host cannot make a phone register that never agreed or has withdrawn.
  await open(page, "platform=ios&official=off&granted=false"); await page.evaluate(() => { window.readinessFixture.startNativeMaintenance(); }); await settled();
  expect(await writes(page)).toEqual([]);
});

test("self-managed APNs keeps its token route and preview choice", async ({ page }) => {
  await open(page, "platform=ios&enabled=false");
  await expect(page.getByText(disclosure, { exact: true })).toHaveCount(0); await expect(page.getByText(generic, { exact: true })).toHaveCount(0);
  await toggle(page, "消息提醒").click(); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true");
  expect((await writes(page)).map((w: any) => [w.method, w.route, w.body.topic])).toEqual([["PUT", "/api/push", "com.tarobot.client"], ["PUT", "/api/notifications", undefined]]);
  await toggle(page, "显示消息详情").click(); await expect(toggle(page, "显示消息详情")).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => window.readinessFixture.fixture.revokes)).toEqual([]);
});

test("a Host without an iPhone route explains the next step, then needs only a recheck", async ({ page }, info) => {
  await open(page, "platform=ios&configured=false&enabled=false"); const note = page.getByRole("note");
  await expect(note).toContainText("此主机还不能向 iPhone / iPad 发送提醒"); await expect(note.getByText("请将主机更新到最新版", { exact: false })).toBeVisible();
  await expect(note).not.toContainText(/APNs|Hub/); await expect(toggle(page, "消息提醒")).toBeDisabled();
  await expect(toggle(page, "消息提醒")).toHaveAccessibleDescription(/暂不可用.*此主机还不能向/);
  await page.screenshot({ path: info.outputPath("blocked.png"), fullPage: true });
  await page.evaluate(() => window.readinessFixture.connection.setOfficial({ v: 1, state: "off" }));
  await note.getByRole("button", { name: "重新检查", exact: true }).click(); await expect(note).toHaveCount(0);
  await expect(toggle(page, "消息提醒")).toBeEnabled(); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "false"); expect(await writes(page)).toEqual([]);
});

test("an App the push service does not cover is told to install the released one", async ({ page }) => {
  for (const enabled of [false, true]) {
    await open(page, `platform=ios&official=${enabled ? "active" : "off"}&app=com.example.other&enabled=${enabled}`);
    await expect(page.getByText("此 App 版本无法接收推送", { exact: true })).toBeVisible(); await expect(page.getByText("接收条件已就绪", { exact: true })).toHaveCount(0);
  }
});

for (const query of ["enabled=false", "", "configured=false&enabled=false", "configured=false"]) test(`Android shows and does the same with or without the iPhone push service (${query || "on"})`, async ({ page }) => {
  const read = async (official: string) => {
    await open(page, `platform=android&${query}${official}`); await expect(toggle(page, "消息提醒")).toBeVisible(); await page.waitForTimeout(200);
    if (query === "enabled=false") { await toggle(page, "消息提醒").click(); await expect(toggle(page, "消息提醒")).toHaveAttribute("aria-checked", "true"); await expect(page.getByText("接收条件已就绪", { exact: true })).toBeVisible(); }
    return { page: await page.locator("main").evaluate((node: HTMLElement) => node.innerHTML), writes: await writes(page), revokes: await page.evaluate(() => window.readinessFixture.fixture.revokes) };
  };
  const plain = await read(""), offered = await read("&official=off");
  expect(offered).toEqual(plain); expect(plain.page).not.toContain("TaroBird 推送服务");
});

for (const [lang, label, text, blocked] of [
  ["en", "Generic alerts only", "Alerts are sent through the TaroBird push service and Apple. They carry only a generic notice, never chat content. Turning alerts off also withdraws this device’s registration.", "Update the host to the latest version"],
  ["ja", "一般的なお知らせのみ表示", "通知は TaroBird プッシュサービスと Apple を経由して送信されます。一般的なお知らせのみで、チャットの内容は含みません。通知をオフにすると、このデバイスの登録も取り消されます。", "ホストを最新バージョンに更新して"],
] as const) test(`copy is localized and fits a 320 px phone (${lang})`, async ({ page }, info) => {
  await open(page, `platform=ios&official=off&enabled=false&lang=${lang}`, 320);
  await expect(page.getByText(label, { exact: true })).toBeVisible(); await expect(page.getByText(text, { exact: true })).toBeVisible();
  await page.evaluate(() => { window.readinessFixture.fixture.holdVerification = true; }); await page.getByRole("switch").first().click();
  await expect.poll(() => routes(page)).toEqual(ON.slice(0, 1)); expect((await writes(page))[0].body.locale).toBe(lang); expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath(`official-${lang}.png`), fullPage: true });
  await open(page, `platform=ios&configured=false&enabled=false&lang=${lang}`, 320);
  await expect(page.getByRole("note")).toContainText(blocked); expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath(`blocked-${lang}.png`), fullPage: true });
});

test("desktop ignores the iPhone push service", async ({ page }) => {
  await open(page, "platform=macos&official=active", 1200);
  await expect(toggle(page, "显示消息详情")).toBeEnabled(); await expect(page.getByText(disclosure, { exact: true })).toHaveCount(0);
});
