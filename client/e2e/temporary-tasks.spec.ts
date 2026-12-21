import { expect, test, type Page } from "@playwright/test";
import { randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { modelResultSchema } from "../../src/client-protocol/model.js";
import { blocksText } from "../../src/client-protocol/index.js";
import { deviceActionProofText } from "../../src/client-protocol/device-actions.js";
import { networkCanonical, networkCommandSchema, type NetworkCommandInput } from "../../src/client-protocol/private-network.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { attachGateway } from "../../src/gateway/service.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { mobileChatAction, openMobileHome, selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { enrollTrusted, loginFor, testDevice } from "../../tests/helpers/pairing-invite.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

const model = "fixture-model", originalTitle = "原始任务对话";
test.use({ serviceWorkers: "block" });
// Keep the Hub's real admission and network paths. Only the Playwright
// worker's CPU sampler is synthetic so concurrent builds do not alter eligibility.
const nativeCPU = os.cpus;
test.beforeEach(() => {
  let ticks = 0;
  os.cpus = () => {
    ticks += 1000;
    return Array.from({ length: 4 }, () => ({ model: "Fixture CPU", speed: 1000, times: { user: ticks, idle: 4 * ticks, nice: 0, sys: 0, irq: 0 } }));
  };
});
test.afterEach(() => { os.cpus = nativeCPU; });


async function syntheticWorker(hub: HubServer, root: string, id: string, name: string, effort: "high" | "low", report: (text: string, files: number) => void) {
  const secret = randomBytes(32).toString("base64url");
  const stateDir = path.join(root, "bots", id);
  await mkdir(stateDir, { recursive: true });
  const configPath = path.join(stateDir, "config.json");
  await writeFile(configPath, JSON.stringify({ engine: "codex", model, effort, locale: "zh" }));
  await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash,online) VALUES(?,?,'codex',?,0)", [id, name, hashSecret(secret)]);
  const gateway = await attachGateway({ stateDir, botId: id, secret, engine: "codex", model, effort,
    url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
      handleAuthorizedMessage: async turn => { report(turn.text, turn.files.length); return { text: `合成结果：${turn.text}` }; },
    },
  });
  const prior = gateway.onCall;
  gateway.onCall = (method, params, meta) => method === "model.get" ? Promise.resolve(modelResultSchema.parse({ ok: true, settings: {
    scope: "bot", revision: "0".repeat(64), engine: "codex", model, effort, choices: [{ id: model, efforts: [effort] }], customEfforts: [], activeTurns: 0,
  } })) : prior?.(method, params, meta) ?? Promise.resolve(null);
  return { gateway, configPath };
}

async function pairTemporaryFixture(page: Page, hub: HubServer) {
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await expect(page.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
  await waitForClientOnline(page);
}

async function fixture(page: Page) {
  const root = await mkdtemp(path.join(os.tmpdir(), "temporary-task-browser-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const reported: Array<{ text: string; files: number }> = [];
  const configs: string[] = [];
  const gateways: Awaited<ReturnType<typeof attachGateway>>[] = [];
  const close = async () => { await Promise.all(gateways.map(gateway => gateway.disconnect())); await hub.close(); await rm(root, { recursive: true, force: true }); };
  try {
    for (const [id, name, effort] of [["test_high", "高强度助手", "high"], ["test_low", "低强度助手", "low"]] as const) {
      const { gateway, configPath } = await syntheticWorker(hub, root, id, name, effort, (text, files) => reported.push({ text, files }));
      configs.push(configPath); gateways.push(gateway);
    }
    const origin = await hub.store.createConversation("owner", ["test_high"], originalTitle, "task_browser_origin");
    await expect.poll(async () => (await hub.store.bots("owner")).filter(bot => bot.online).length).toBe(2);
    await page.goto(hub.url);
    await pairTemporaryFixture(page, hub);
    await selectConversation(page, originalTitle);
    if ((page.viewportSize()?.width ?? 1360) <= 760) await mobileChatAction(page, "Bot 设置");
    else {
      await page.getByRole("button", { name: "查看对话详情", exact: true }).click();
      await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
    }
    const control = page.getByRole("switch", { name: "允许自动接单", exact: true });
    await expect(control).not.toBeChecked();
    await control.click();
    await expect(control).toBeChecked();
    await page.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    return { hub, origin, reported, configs, close };
  } catch (error) { await close(); throw error; }
}

async function openTemporaryFromHome(page: Page) {
  if ((page.viewportSize()?.width ?? 1360) <= 760) {
    await openMobileHome(page);
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("menuitem", { name: "临时任务", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "临时任务", exact: true }).click();
  }
  return page.getByRole("dialog", { name: "临时任务", exact: true });
}

for (const width of [1360, 390]) test(`submits an exact temporary task from the create menu at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const { hub, origin, reported, configs, close } = await fixture(page);
  try {
    if (width === 390) await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 45000; });
    const dialog = await openTemporaryFromHome(page);
    await expect(dialog).toBeVisible();
    await dialog.getByRole("textbox", { name: "任务内容", exact: true }).fill("整理合成任务正文");
    await dialog.getByRole("textbox", { name: "任务名称（选填）", exact: true }).fill("合成临时任务");
    await dialog.getByRole("combobox", { name: "模型", exact: true }).selectOption({ value: JSON.stringify(["codex", "", model]) });
    const efforts = dialog.getByRole("combobox", { name: "思考强度", exact: true });
    await efforts.selectOption({ label: "low" });
    await expect(dialog.getByText(`${model} · low · 0 个匹配 · 0 个空闲`, { exact: true })).toBeVisible();
    await expect(dialog.getByText("尚未开启自动接单", { exact: true })).toBeVisible();
    await expect(dialog.getByText(/手动指定/)).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "提交临时任务", exact: true })).toBeDisabled();
    await efforts.selectOption({ label: "high" });
    await expect(dialog.getByText(`${model} · high · 1 个匹配 · 1 个空闲`, { exact: true })).toBeVisible();
    if (width === 390) await dialog.locator('input[type="file"]').setInputFiles({ name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("isolated data") });
    await dialog.getByRole("button", { name: "提交临时任务", exact: true }).click();
    await expect(page.getByRole("heading", { name: "合成临时任务", exact: true, level: 1 })).toBeVisible();
    await expect.poll(() => reported.map(item => item.files)).toEqual([width === 390 ? 1 : 0]);
    const task = await hub.store.db.get<{ id: string }>("SELECT id FROM conversations WHERE title=?", ["合成临时任务"]);
    expect(task?.id).toBeTruthy();
    const work = await hub.store.conversation("owner", task!.id);
    expect(work).toMatchObject({ botIds: ["test_high"], modelOverrides: { test_high: model }, effortOverrides: { test_high: "high" } });
    const input = (await hub.store.snapshot("owner", task!.id)).messages.find(message => message.authorType === "user");
    expect(input?.blocks[0]).toMatchObject({ type: "text", text: "整理合成任务正文" });
    if (width === 390) expect(input?.blocks[1]).toMatchObject({ type: "file", name: "fixture.txt", size: 13 });
    expect((await hub.store.snapshot("owner", origin.id)).messages).toHaveLength(0);
    expect(JSON.parse(await readFile(configs[0]!, "utf8"))).toMatchObject({ model, effort: "high" });
    expect(JSON.parse(await readFile(configs[1]!, "utf8"))).toMatchObject({ model, effort: "low" });
    await selectConversation(page, originalTitle);
    await selectConversation(page, "合成临时任务");
  } finally { await page.close(); await close(); }
});

test("requires selecting @自动 and recovers an unconfirmed receipt on the same Host", async ({ page }) => {
  const { hub, origin, reported, close } = await fixture(page);
  try {
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await composer.fill("讨论一下示例 @自动，不要指派");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await hub.store.snapshot("owner", origin.id)).messages.filter(message => message.authorType === "user").map(message => blocksText(message.blocks))).toEqual(["讨论一下示例 @自动，不要指派"]);
    await expect(page.getByRole("dialog", { name: "自动匹配", exact: true })).toHaveCount(0);
    await expect(page.locator(".message-blocks").getByText("合成结果：讨论一下示例 @自动，不要指派", { exact: true })).toBeVisible();
    await composer.fill("@");
    await page.getByRole("group", { name: "临时任务", exact: true }).getByRole("button", { name: /^@自动 按模型/ }).click();
    await composer.fill(`@自动 用 ${model} effort 选 high，写摘要`);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "自动匹配", exact: true });
    await expect(dialog.getByRole("combobox", { name: "思考强度", exact: true })).toHaveValue("effort:high");
    await dialog.getByRole("textbox", { name: "任务名称（选填）", exact: true }).fill("回执验收任务");
    const submitted: string[] = [];
    await page.route("**/api/temporary-tasks", async route => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      submitted.push(route.request().postDataJSON().requestId);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("connectionfailed");
    });
    await dialog.getByRole("button", { name: "提交临时任务", exact: true }).click();
    await dialog.getByRole("button", { name: "核对并重试", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(new Set(submitted).size).toBe(1);
    await expect(page.getByRole("heading", { name: originalTitle, exact: true, level: 1 })).toBeVisible();
    const card = page.getByRole("region", { name: "指派的临时任务" }).getByRole("article").filter({ hasText: "回执验收任务" });
    await expect(card.getByText("已完成", { exact: true })).toBeVisible();
    await expect(card.locator(".temporary-task-result")).toContainText("合成结果");
    await expect(card.locator(".temporary-task-result")).not.toContainText("**已完成**");
    await card.getByRole("button", { name: "补充要求", exact: true }).click();
    await card.getByRole("textbox", { name: "补充要求", exact: true }).fill("只追加给原任务");
    await card.getByRole("button", { name: "发送补充", exact: true }).click();
    await expect.poll(() => reported.filter(item => item.text.includes("只追加给原任务"))).toHaveLength(1);
    await card.getByRole("button", { name: "查看执行对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "回执验收任务", exact: true, level: 1 })).toBeVisible();
    await selectConversation(page, originalTitle);
    await card.getByRole("button", { name: "移除", exact: true }).click();
    await expect(page.getByRole("region", { name: "指派的临时任务" })).toHaveCount(0);
    await page.reload(); await waitForClientOnline(page);
    await selectConversation(page, originalTitle);
    await expect(page.locator(".message-blocks").first()).toBeVisible();
    await expect(page.getByRole("region", { name: "指派的临时任务" })).toHaveCount(0);
    const rows = await hub.store.db.all("SELECT id FROM conversations WHERE title=?", ["回执验收任务"]);
    expect(rows).toHaveLength(1);
  } finally { await page.close(); await close(); }
});

async function networkFixtureOwner(hub: HubServer, id: string) {
  const device = testDevice(id);
  await enrollTrusted(hub.auth, device);
  const { token, session } = await loginFor(hub.auth, device);
  return {
    async network(raw: NetworkCommandInput) {
      const command = networkCommandSchema.parse(raw);
      const statement = await hub.auth.prepareDeviceAction({ operation: "network", target: hashSecret(networkCanonical(command)) }, token, session);
      return hub.network.command(command, session, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), device.privateKey).toString("base64") });
    },
    async optIn(botId: string) {
      const response = await fetch(`${hub.url}/api/temporary-tasks`, { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ botId, enabled: true }) });
      expect(response.status).toBe(200);
    },
  };
}

test("sends a high-effort task only to the eligible Host in the same private network", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "temporary-task-network-"));
  const stateA = path.join(root, "alpha"), stateB = path.join(root, "beta");
  const a = await HubServer.start({ stateDir: stateA, clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: stateB, origins: [a.url], networkExchange: (_host, request) => a.network.peer(request, "fixture") });
  const gateways: Awaited<ReturnType<typeof attachGateway>>[] = [];
  const delivered: string[] = [];
  try {
    for (const [hub, name] of [[a, "任务主机 A"], [b, "任务主机 B"]] as const) await hub.profile.update({ name, revision: (await hub.profile.read()).revision });
    const ownerA = await networkFixtureOwner(a, "temporary_owner_a"), ownerB = await networkFixtureOwner(b, "temporary_owner_b");
    const manifest = (await ownerA.network({ operation: "create", name: "临时任务测试网络" })).membership!.manifest;
    const { proposal } = await ownerB.network({ operation: "propose", networkId: manifest.id, authorityKey: manifest.authorityKey, seenManifestHash: hashSecret(networkCanonical(manifest)) });
    const { membership } = await ownerA.network({ operation: "admit", proposal: proposal! });
    await ownerB.network({ operation: "join", membership: membership!, nonce: proposal!.proposal.nonce });
    gateways.push((await syntheticWorker(a, stateA, "network_low", "低强度接单方", "low", () => delivered.push("a"))).gateway);
    gateways.push((await syntheticWorker(b, stateB, "network_high", "高强度接单方", "high", () => delivered.push("b"))).gateway);
    await ownerA.optIn("network_low"); await ownerB.optIn("network_high");
    await a.store.createConversation("owner", ["network_low"], "网络来源对话", "network_source_fixture");
    await page.goto(a.url);
    await pairTemporaryFixture(page, a);
    await clickAppAction(page, "连接另一台主机");
    await page.getByLabel("主机名称", { exact: true }).fill("任务主机 B");
    await page.getByLabel("Hub 地址", { exact: true }).fill(b.url);
    await pairTemporaryFixture(page, b);
    await page.locator(".host-workspace:not([hidden])").getByRole("button", { name: "网络来源对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "网络来源对话", level: 1, exact: true })).toBeVisible();
    const dialog = await openTemporaryFromHome(page);
    await expect(dialog.getByText("当前私有网络 · 2 台主机", { exact: true })).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole("textbox", { name: "任务内容", exact: true }).fill("网络隔离验收正文");
    await dialog.getByRole("combobox", { name: "模型", exact: true }).selectOption({ value: JSON.stringify(["codex", "", model]) });
    await dialog.getByRole("combobox", { name: "思考强度", exact: true }).selectOption({ label: "high" });
    await expect(dialog.getByText("预计接单：任务主机 B / 高强度接单方", { exact: true })).toBeVisible();
    const posted: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/api/temporary-tasks" && request.method() === "POST") posted.push(url.origin);
    });
    await dialog.getByRole("button", { name: "提交临时任务", exact: true }).click();
    await expect(page.getByRole("heading", { name: "网络隔离验收正文", level: 1, exact: true })).toBeVisible();
    await expect.poll(() => delivered).toEqual(["b"]);
    expect(posted).toEqual([b.url]);
    expect(await a.store.db.get("SELECT id FROM conversations WHERE title=?", ["网络隔离验收正文"])).toBeUndefined();
    const composer = page.getByRole("textbox", { name: "消息", exact: true }).filter({ visible: true });
    await page.locator(".host-workspace").getByRole("button", { name: "网络来源对话", exact: true }).filter({ visible: true }).click();
    await composer.fill("@");
    await page.getByRole("group", { name: "临时任务", exact: true }).getByRole("button", { name: /^@自动 按模型/ }).click();
    await composer.fill(`@自动 用 ${model} effort 选 high，整理旧资料`);
    await page.getByRole("button", { name: "发送消息", exact: true }).filter({ visible: true }).click();
    const matching = page.getByRole("dialog", { name: "自动匹配", exact: true });
    await matching.getByRole("button", { name: "提交临时任务", exact: true }).click();
    await expect(matching).toBeHidden();
    const cards = page.getByRole("region", { name: "指派的临时任务" }).filter({ visible: true });
    await expect(cards.getByText("已完成", { exact: true })).toBeVisible();
    await b.close();
    await expect(cards.getByText("等待原接单主机恢复连接", { exact: true })).toBeVisible();
    await expect(cards.getByRole("button", { name: "移除", exact: true })).toHaveCount(0);
    await ownerA.network({ operation: "remove", networkId: manifest.id, publicKey: b.auth.publicKey, expectedState: "active" });
    await expect(cards.getByText("接单主机已不在当前网络中", { exact: true })).toBeVisible();
    await cards.getByRole("button", { name: "移除", exact: true }).click();
    await expect(cards).toHaveCount(0);
  } finally {
    await page.close(); await Promise.all(gateways.map(gateway => gateway.disconnect()));
    await b.close(); await a.close(); await rm(root, { recursive: true, force: true });
  }
});

test("can cancel a busy queue before any dispatch and wait again for the matching slot", async ({ page }) => {
  const { hub, reported, close } = await fixture(page);
  try {
    let full = true;
    const submitted: string[] = [];
    await page.route("**/api/temporary-tasks", async route => {
      const request = route.request();
      if (request.method() === "POST") submitted.push(request.postDataJSON().requestId);
      if (request.method() !== "GET" || !full) return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), availableSlots: 0 } });
    });
    const dialog = await openTemporaryFromHome(page);
    await dialog.getByRole("textbox", { name: "任务内容", exact: true }).fill("空位释放后执行");
    await dialog.getByRole("combobox", { name: "模型", exact: true }).selectOption({ value: JSON.stringify(["codex", "", model]) });
    await dialog.getByRole("combobox", { name: "思考强度", exact: true }).selectOption({ label: "high" });
    await dialog.getByRole("button", { name: "排队等候" }).click();
    await dialog.getByRole("button", { name: "取消排队" }).click();
    const refresh = dialog.getByRole("button", { name: "刷新匹配情况" });
    full = false;
    await refresh.click();
    await expect(dialog.getByRole("button", { name: "提交临时任务" })).toBeEnabled();
    expect(submitted).toEqual([]);
    expect(reported).toEqual([]);
    full = true;
    await refresh.click();
    await dialog.getByRole("button", { name: "排队等候" }).click();
    full = false;
    await refresh.click();
    await expect(page.getByRole("heading", { name: "空位释放后执行", exact: true, level: 1 })).toBeVisible();
    await expect.poll(() => reported.length).toBe(1);
    expect(submitted).toHaveLength(1);
    expect(await hub.store.db.all("SELECT id FROM conversations WHERE title=?", ["空位释放后执行"])).toHaveLength(1);
  } finally { await page.close(); await close(); }
});

test("reopening with draft B shows only task A and retrying preserves B", async ({ page }) => {
  const { hub, reported, close } = await fixture(page);
  try {
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    const dialog = page.getByRole("dialog", { name: "自动匹配", exact: true });
    const assignment = async (suffix: string) => {
      await composer.fill("@");
      await page.getByRole("group", { name: "临时任务", exact: true }).getByRole("button", { name: /^@自动 按模型/ }).click();
      await composer.fill(`@自动 用 ${model} effort 选 high，${suffix}`);
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect(dialog).toBeVisible();
    };
    await assignment("原始任务 A");
    await dialog.getByRole("textbox", { name: "任务名称（选填）" }).fill("只发 A");
    await page.route("**/api/temporary-tasks", route => route.request().method() === "POST" ? route.abort("connectionfailed") : route.continue());
    await dialog.getByRole("button", { name: "提交临时任务" }).click();
    const retry = dialog.getByRole("button", { name: "核对并重试" });
    await expect(retry).toBeVisible();
    await page.unroute("**/api/temporary-tasks");
    await dialog.getByRole("button", { name: "关闭临时任务" }).click();
    await assignment("新的任务 B");
    const original = dialog.getByRole("textbox", { name: "任务内容", exact: true });
    await expect(original).toHaveValue(`用 ${model} effort 选 high，原始任务 A`);
    await expect(original).not.toBeEditable();
    await expect(dialog.getByText("只发 A", { exact: true })).toBeVisible();
    await retry.click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => reported.map(r => r.text)).toEqual([`用 ${model} effort 选 high，原始任务 A`]);
    await expect(composer).toHaveValue(`@自动 用 ${model} effort 选 high，新的任务 B`);
    expect(await hub.store.db.all("SELECT id FROM conversations WHERE title=?", ["只发 A"])).toHaveLength(1);
  } finally { await page.close(); await close(); }
});

for (const phase of ["missing", "prepared", "committed"]) test(`reload after a lost ${phase} receipt`, async ({ page }) => {
  const { hub, reported, close } = await fixture(page);
  try {
    const dialog = await openTemporaryFromHome(page);
    const text = dialog.getByRole("textbox", { name: "任务内容", exact: true });
    await text.fill("恢复验证" + phase);
    await dialog.getByRole("combobox", { name: "模型", exact: true }).selectOption({ index: 1 });
    await dialog.getByRole("combobox", { name: "思考强度", exact: true }).selectOption({ label: "high" });
    if (phase === "prepared") await dialog.locator('input[type="file"]').setInputFiles({ name: "demo.txt", mimeType: "text/plain", buffer: Buffer.from("sample") });
    await page.route("**/api/temporary-tasks", async route => {
      if (route.request().method() !== "POST") return route.continue();
      if (phase !== "missing") expect((await route.fetch()).ok()).toBe(true);
      await route.abort("connectionfailed");
    });
    await dialog.getByRole("button", { name: "提交临时任务" }).click();
    await expect(dialog.getByRole("button", { name: "核对并重试" })).toBeVisible();
    await page.unroute("**/api/temporary-tasks");
    await page.reload();
    await waitForClientOnline(page);
    await openTemporaryFromHome(page);
    await expect(dialog.getByText("上一个任务尚未确认")).toBeVisible();
    await expect(dialog.getByText(/没有可读的模型组合/)).toHaveCount(0);
    if (phase === "missing") {
      await dialog.getByRole("button", { name: "核对任务", exact: true }).click();
      await expect(dialog.getByRole("alert")).toHaveText("任务尚未确认");
      await page.route("**/api/temporary-tasks/*/abandon", route => route.abort("connectionfailed"), { times: 1 });
      await dialog.getByRole("button", { name: "放弃未发送的任务" }).click();
      await expect(dialog.getByRole("alert")).toContainText("未能确认作废");
      await expect(text).toHaveCount(0);
    }
    await dialog.getByRole("button", { name: "放弃未发送的任务" }).click();
    if (phase === "committed") {
      await expect(dialog).toBeHidden();
      await expect.poll(() => reported.length).toBe(1);
      await expect(page.getByRole("heading", { name: "恢复验证committed", exact: true, level: 1 })).toBeVisible();
    } else {
      await expect(text).toBeEditable();
      const rows = await hub.store.db.all("SELECT archived FROM conversations WHERE title=?", ["恢复验证" + phase]);
      expect(rows).toEqual(phase === "prepared" ? [{ archived: 0 }] : []);
      expect(reported).toEqual([]);
      await text.fill("另一项任务");
      await dialog.getByRole("combobox", { name: "模型", exact: true }).selectOption({ index: 1 });
      await dialog.getByRole("combobox", { name: "思考强度", exact: true }).selectOption({ label: "high" });
      await dialog.getByRole("button", { name: "提交临时任务" }).click();
      await expect.poll(() => reported.map(r => r.text)).toEqual(["另一项任务"]);
    }
  } finally { await page.close(); await close(); }
});

test("a failed opt-in read stays visible and retries without a model scan", async ({ page }) => {
  const { close } = await fixture(page);
  try {
    const settings = page.getByRole("button", { name: "Bot 设置", exact: true });
    if (!await settings.isVisible()) await page.getByRole("button", { name: "查看对话详情", exact: true }).click();
    let scans = 0;
    await page.route("**/api/temporary-tasks", route => { scans++; return route.abort(); });
    await page.route("**/api/temporary-tasks/settings/*", route => route.fulfill({ status: 503, json: { error: "busy" } }), { times: 1 });
    await settings.click();
    const control = page.getByRole("switch", { name: "允许自动接单", exact: true });
    await expect(control).toBeDisabled();
    await page.locator(".temporary-task-opt-in").getByRole("button", { name: "重试" }).click();
    await expect(control).toBeChecked();
    expect(scans).toBe(0);
  } finally { await page.close(); await close(); }
});
