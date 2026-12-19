import { test, expect, type Page } from "@playwright/test";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { deviceProof, hashSecret } from "../../src/hub/auth.js";
import { deviceActionProofText } from "../../src/client-protocol/device-actions.js";
import { networkCanonical, networkCommandSchema, type NetworkCommandInput } from "../../src/client-protocol/private-network.js";
import { openComputer } from "./fixtures/desktop-actions.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { deviceDetail, openSettings } from "./fixtures/settings.js";

test.use({ serviceWorkers: "block" });

async function owner(hub: HubServer, id: string) {
  const keys = generateKeyPairSync("ed25519"), publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pairing = await hub.auth.pair({ deviceId: id, name: "管理端", platform: "macos", publicKey }, "fixture"); await hub.auth.approve(pairing.code, "local-owner");
  const nonce = randomBytes(32).toString("base64url"), connection = randomBytes(16).toString("hex"), challenge = await hub.auth.challenge(connection, id, nonce, "fixture");
  const { token } = await hub.auth.authenticate(connection, sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"));
  return { keys, token, session: await hub.auth.authorize(token) };
}
async function command(hub: HubServer, actor: Awaited<ReturnType<typeof owner>>, input: NetworkCommandInput) {
  const value = networkCommandSchema.parse(input), statement = await hub.auth.prepareDeviceAction({ operation: "network", target: hashSecret(networkCanonical(value)) }, actor.token, actor.session);
  return hub.network.command(value, actor.session, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), actor.keys.privateKey).toString("base64") });
}
async function pair(page: Page, hub: HubServer, name: string) {
  await page.getByLabel("主机名称", { exact: true }).fill(name); await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
}
/** Two computers in one network; the page is connected to both. */
async function fixture(page: Page) {
  const root = await mkdtemp(path.join(os.tmpdir(), "settings-network-page-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url], networkExchange: (_host, request) => a.network.peer(request, "fixture") });
  const dispose = async () => { await page.close(); await b.close(); await a.close(); await rm(root, { recursive: true, force: true }); };
  try {
    await a.profile.update({ name: "Mac mini", revision: (await a.profile.read()).revision });
    await b.profile.update({ name: "工作站", revision: (await b.profile.read()).revision });
    const ownerA = await owner(a, "owner_a"), ownerB = await owner(b, "owner_b");
    const created = (await command(a, ownerA, { operation: "create", name: "我的网络" })).membership!;
    const proposal = (await command(b, ownerB, { operation: "propose", networkId: created.manifest.id, authorityKey: a.auth.publicKey, seenManifestHash: hashSecret(networkCanonical(created.manifest)) })).proposal!;
    const admitted = (await command(a, ownerA, { operation: "admit", proposal })).membership!;
    await command(b, ownerB, { operation: "join", membership: admitted, nonce: proposal.proposal.nonce });
    await page.goto(a.url); await pair(page, a, "Mac mini");
    await openSettings(page, "devices"); await page.getByRole("button", { name: "连接另一台电脑", exact: true }).click(); await pair(page, b, "工作站");
    const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    for (const hub of [a, b]) await hub.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES('phone','owner','测试手机','android',?,1,1)", [key]);
    return { a, b, dispose };
  } catch (error) { await dispose(); throw error; }
}

for (const phone of [false, true]) test(`computers, devices and networks open in the page and go back one level (${phone ? "phone" : "desktop"})`, async ({ page }) => {
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 860 });
  const { dispose } = await fixture(page);
  try {
    if (!await page.locator(".network-page").isVisible()) await openSettings(page, "devices");
    const settings = page.getByRole("dialog", { name: "设置", exact: true }), home = page.locator(".network-page-home"), header = settings.locator(".preferences-header");
    const back = page.getByRole("button", { name: "返回设备与网络", exact: true }).filter({ visible: true });
    const title = (name: string) => phone ? header.getByRole("heading", { name, exact: true }) : page.locator(".network-page-view").getByRole("heading", { name, exact: true }).filter({ visible: true });
    // One page names both computers, this host's devices and the network.
    const computers = home.locator(".network-member[data-host-key]");
    await expect(computers).toHaveCount(2); await expect(computers.filter({ hasText: "已连接" })).toHaveCount(2);
    const device = home.locator('[data-device-id="phone"]'); await expect(device).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(1);

    await openComputer(page, "工作站");
    await expect(home).toBeHidden(); await expect(title(phone ? "电脑" : "工作站")).toBeVisible();
    await expect(page.locator(".network-detail").getByRole("button", { name: "从此设备移除", exact: true })).toBeVisible();
    await back.click(); await expect(computers.filter({ hasText: "工作站" })).toBeFocused();

    await device.getByRole("button", { name: "管理", exact: true }).click();
    await expect(home).toBeHidden(); await expect(title("测试手机")).toBeVisible();
    await expect(deviceDetail(page).getByRole("button", { name: "撤销授权", exact: true })).toBeVisible();
    await page.keyboard.press("Escape"); await expect(device.getByRole("button", { name: "管理", exact: true })).toBeFocused();

    const network = home.locator('[data-view="network"]'); await expect(network).toContainText("由 Mac mini 协调 · 2 台电脑");
    await network.click(); await expect(title(phone ? "网络" : "我的网络")).toBeVisible();
    await back.click(); await expect(network).toBeFocused();

    const balancing = home.locator('[data-view="balancing"]'); await expect(balancing).toContainText("未开启");
    await balancing.click(); await expect(title("新建对话时自动选电脑")).toBeVisible();
    await page.locator(".lb-settings").getByRole("switch").first().click();
    await back.click(); await expect(balancing).toBeFocused(); await expect(balancing).toContainText("已开启");
    // Only the list itself is one level below the categories.
    await page.keyboard.press("Escape");
    if (phone) await expect(page.getByRole("navigation", { name: "设置分类" })).toBeVisible(); else await expect(settings).toHaveCount(0);
  } finally { await dispose(); }
});

test("repeated Escape leaves one level at a time", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { dispose } = await fixture(page);
  try {
    if (!await page.locator(".network-page").isVisible()) await openSettings(page, "devices");
    await openComputer(page, "工作站");
    await page.locator(".network-detail").getByRole("button", { name: "退出网络", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "让「工作站」退出网络？", exact: true })).toBeVisible();
    // The browser may close a dialog on a repeated Escape without asking first.
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    await expect(page.locator(".network-page .network-member[data-host-key]").filter({ hasText: "工作站" })).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(1);
  } finally { await dispose(); }
});

test("a computer name being typed survives another category and is never dropped silently", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { b, dispose } = await fixture(page);
  try {
    if (!await page.locator(".network-page").isVisible()) await openSettings(page, "devices");
    const category = (name: RegExp) => page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name });
    const detail = page.locator(".network-detail"), name = detail.getByRole("textbox", { name: "主机名称", exact: true });
    await openComputer(page, "工作站"); await detail.getByRole("button", { name: "修改主机名称", exact: true }).click();
    await name.fill("书房电脑");
    await category(/^通用/).click(); await expect(name).toBeHidden();
    await category(/^设备与网络/).click(); await expect(name).toHaveValue("书房电脑");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true }).getByRole("button", { name: "继续编辑", exact: true }).click();
    await expect(name).toHaveValue("书房电脑");
    await detail.getByRole("button", { name: "保存名称", exact: true }).click();
    await expect(detail.getByRole("heading", { name: "书房电脑", exact: true })).toBeVisible();
    expect((await b.profile.read()).name).toBe("书房电脑");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally { await dispose(); }
});

test("the Security page explains itself where a browser has nothing to set", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "settings-security-")), hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await page.goto(hub.url); await pair(page, hub, "Mac mini"); await openSettings(page, "security");
    const security = page.getByRole("region", { name: "安全", exact: true });
    await expect(security.getByText("当前设备和主机没有可调整的安全设置。应用锁可在手机 App 中开启。", { exact: true })).toBeVisible();
    await expect(security.locator(".device-row")).toHaveCount(0);
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
