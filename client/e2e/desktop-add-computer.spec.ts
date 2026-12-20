import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { noviceNetworkFixture } from "./fixtures/novice-network.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSettings, closeDevicePairing } from "./fixtures/settings.js";

test.use({ serviceWorkers: "block", viewport: { width: 1200, height: 820 } });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const choice = (page: Page) => page.getByRole("dialog", { name: /^已连接/ });
const bots = { entrypoint: path.resolve("../tests/fixtures/managed-bot-worker.mjs"), env: { ...process.env, CODEX_EXECUTABLE: process.execPath } };

test("adding a computer keeps invitation, pending requests and direct access separate", async ({ page }, info) => {
  const fixture = await noviceNetworkFixture(bots, { fresh: true });
  const [other, local] = fixture.hubs;
  const network = async () => (await local!.network.view()).membership?.manifest.id;
  const errors: string[] = [];
  const calls: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/(?:pair|[^?]*invite)/.test(request.url())) calls.push(new URL(request.url()).pathname);
  });
  try {
    await page.goto(fixture.origin + "__novice");
    await expect(page.locator(".desktop-welcome-service")).toContainText("本机服务已启动", { timeout: 20_000 });
    await button(page, "第一次使用 TaroBird").click();
    await waitForClientOnline(page);
    await button(page, "先跳过").click({ timeout: 20_000 });
    await expect.poll(network).toBeTruthy();
    const original = await network();
    await openSettings(page, "devices");
    calls.length = 0;
    await button(page, "添加电脑").click();
    await expect(button(page, "我有连接信息")).toBeInViewport();
    await page.screenshot({ path: info.outputPath("add-computer.png"), animations: "disabled" });
    expect(calls).toEqual([]);
    await button(page, "邀请另一台电脑").click();
    await expect(button(page, "另一台电脑")).toHaveAttribute("aria-pressed", "true");
    await closeDevicePairing(page);
    const receive = async () => {
      await button(page, "添加电脑").click();
      await button(page, "我有连接信息").click();
      await expect(button(page, "粘贴连接信息")).toBeVisible();
      await expect(page.locator(".desktop-welcome-page")).toHaveCount(0);
    };
    await receive();
    await button(page, "返回设备与网络").click();
    await receive();
    calls.length = 0;
    await button(page, "粘贴连接信息").click();
    await page.getByLabel("配对信息", { exact: true }).fill("not an invitation");
    await expect(page.locator("#pairing-paste-error")).toBeVisible();
    await expect(button(page, "配对此设备")).toBeHidden();
    await preparePairing(page, other!);
    await button(page, "更换连接信息").click();
    await preparePairing(page, other!);
    expect(calls).toEqual([]);
    await button(page, "配对此设备").click();
    const code = await page.getByLabel("配对码", { exact: true }).innerText();
    expect(code).toMatch(/^\d{8}$/);
    await button(page, "返回设备与网络").click();
    await receive();
    await expect(page.getByLabel("配对码", { exact: true })).toBeHidden();
    await button(page, "返回设备与网络").click();
    await other!.auth.approve(code, "local-owner");
    await expect(button(page, "继续加入网络")).toBeAttached({ timeout: 20_000 });
    expect(await network()).toBe(original);
    expect(fixture.native.opened).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await page.close(); await fixture.close(); }
});

test("review can be undone without carrying consent or opening this computer's network", async ({ page }, info) => {
  const fixture = await noviceNetworkFixture(bots, { fresh: true });
  const [other, local] = fixture.hubs;
  try {
    await page.goto(fixture.origin + "__novice");
    await expect(page.locator(".desktop-welcome-service")).toContainText("本机服务已启动", { timeout: 20_000 });
    await button(page, "我已有一台使用 TaroBird 的电脑").click();
    await preparePairing(page, other!);
    await button(page, "配对此设备").click();
    await other!.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    const review = page.getByRole("dialog", { name: "将这台电脑加入同一网络" });
    const join = choice(page).getByRole("button", { name: "加入网络", exact: true });
    await expect(join).toBeEnabled({ timeout: 20_000 });
    await page.screenshot({ path: info.outputPath("pair-choice.png"), animations: "disabled" });
    await join.click();
    await review.getByRole("checkbox").check();
    await review.getByRole("button", { name: "返回选择" }).click();
    await join.click();
    await expect(review.getByRole("checkbox")).not.toBeChecked();
    await review.getByRole("button", { name: "返回选择" }).click();
    await choice(page).getByRole("button", { name: "仅连接" }).click();
    await expect(page.getByRole("status").filter({ hasText: "本机的共享范围未改变" })).toBeVisible();
    await expect(page.locator(".network-pair-actions").getByRole("button", { name: "在「家里的 Mac mini」新建 Bot", exact: true })).toBeVisible();
    await expect(button(page, "添加设备")).toBeVisible();
    await page.screenshot({ path: info.outputPath("pair-direct.png"), animations: "disabled" });
    await page.locator(".network-pair-actions").getByRole("button", { name: "在「家里的 Mac mini」新建 Bot", exact: true }).click();
    await expect(page.getByRole("dialog", { name: /新建 Bot/ })).toBeVisible();
    await expect(page.locator('.bot-setup [aria-pressed="true"][title="家里的 Mac mini"]')).toBeVisible();
    await page.reload();
    await waitForClientOnline(page);
    expect(await page.evaluate(() => localStorage.getItem("tarobot:desktop-join-intent:v1"))).toBeNull();
    expect((await local!.network.view()).membership).toBeUndefined();
    expect(fixture.native.opened).toEqual([]);
  } finally { await page.close(); await fixture.close(); }
});

test("a desktop without a local service can view the paired computer's Bots and receive another invitation", async ({ page }) => {
  const fixture = await noviceNetworkFixture(bots, { fresh: true });
  const other = fixture.hubs[0]!;
  fixture.native.failStart = true;
  try {
    const bot = await other.botManager!.create("owner", { requestId: "remote_helper", name: "研究助手", engine: "codex", model: "", effort: "", workspace: "" });
    await expect.poll(async () => (await other.store.bots("owner")).find(item => item.id === bot.id)?.online, { timeout: 15_000 }).toBe(1);
    await page.goto(fixture.origin + "__novice");
    await button(page, "先连接另一台电脑").click({ timeout: 20_000 });
    await preparePairing(page, other);
    await button(page, "配对此设备").click();
    await other.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.locator(".network-pair-actions").getByRole("button", { name: /^查看「.+」的 Bot$/ }).click({ timeout: 20_000 });
    await expect(page.locator(`.bot-tree[data-bot-id="${bot.id}"]`)).toBeVisible();
    await openSettings(page, "devices");
    await button(page, "添加电脑").click();
    await button(page, "我有连接信息").click();
    await expect(button(page, "粘贴连接信息")).toBeVisible();
    await expect(button(page, "返回设备与网络")).toBeVisible();
    expect(fixture.native.starts).toBe(1);
    expect(fixture.native.opened).toEqual([]);
  } finally { await page.close(); await fixture.close(); }
});
