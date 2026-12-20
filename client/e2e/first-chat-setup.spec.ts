import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { colorPalettes, monoAccents } from "../src/palettes.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { passCliCheck } from "./fixtures/first-run.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { newBotEngine } from "./fixtures/new-bot-engine.js";
import { noviceNetworkFixture } from "./fixtures/novice-network.js";

test.use({ serviceWorkers: "block", viewport: { width: 1240, height: 816 } });

const composer = (page: Page) => page.getByRole("textbox", { name: "消息", exact: true });
const cards = (page: Page) => page.getByRole("region", { name: "推荐顺手开启", exact: true });

type HostSystem = "darwin" | "win32" | "linux";
/** The fixture Hub reports the system the tests run on. The voice card depends
 * on it, so the page reads a chosen system instead. Source-only: nothing ships. */
async function pinHostSystem(page: Page, system: HostSystem) {
  await page.evaluate(async chosen => {
    const source = "/src/connection.ts", { HubConnection } = await import(source);
    const update = HubConnection.prototype.update, fixture = { system: chosen, connections: new Set<any>() };
    HubConnection.prototype.update = function(changes: Record<string, unknown> = {}, ...rest: unknown[]) {
      fixture.connections.add(this);
      return update.call(this, "hostPlatform" in changes ? { ...changes, hostPlatform: fixture.system } : changes, ...rest);
    };
    Object.assign(window, { hostSystemFixture: fixture });
  }, system);
}
const setHostSystem = (page: Page, system: HostSystem) => page.evaluate(chosen => {
  const fixture = (window as any).hostSystemFixture; fixture.system = chosen;
  for (const connection of fixture.connections) connection.update({ hostPlatform: chosen });
}, system);

async function withFirstChat(page: Page, run: (local: Awaited<ReturnType<typeof noviceNetworkFixture>>["hubs"][number]) => Promise<void>, system: HostSystem = "darwin") {
  const fixture = await noviceNetworkFixture({ entrypoint: path.resolve("../tests/fixtures/managed-bot-worker.mjs"), env: { ...process.env, CODEX_EXECUTABLE: process.execPath } });
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(fixture.origin + "__novice");
    await pinHostSystem(page, system);
    await page.getByRole("button", { name: "第一次使用 TaroBird", exact: true }).click();
    await waitForClientOnline(page);
    await passCliCheck(page);
    const form = page.getByRole("dialog", { name: "创建你的第一个 Bot", exact: true });
    await form.getByLabel("Bot 名称", { exact: true }).fill("研究助手");
    await newBotEngine(form).selectOption("codex");
    await form.getByRole("button", { name: "创建并开始对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "与 研究助手 的新对话", exact: true })).toBeVisible();
    await run(fixture.hubs[1]!);
    expect(errors).toEqual([]);
  } finally { await page.close(); await fixture.close(); }
}

test("the first chat offers voice and search once, through their existing entries", async ({ page }, info) => {
  test.setTimeout(120_000);
  const asrReads: string[] = []; page.on("request", request => { if (request.url().includes("/api/integrations/asr")) asrReads.push(request.url()); });
  await withFirstChat(page, async local => {
    await expect(cards(page)).toBeVisible();
    await expect(page.getByRole("button", { name: "附加文件", exact: true }).first()).toBeVisible();
    await expect(composer(page)).toBeFocused();
    expect(await page.locator(".direct-empty-actions .first-chat-setup, .first-chat-setup .direct-empty-actions").count()).toBe(0);
    // Showing the card must not start the voice service's status polling.
    expect(asrReads).toEqual([]);
    await page.screenshot({ path: info.outputPath("first-chat.png"), animations: "disabled" });

    // The download is the official release page, opened by the system browser.
    // It leaves the chat as it was and reads nothing from the host.
    await page.evaluate(() => {
      const internals = (window as any).__TAURI_INTERNALS__, invoke = internals.invoke, opened: string[] = [];
      internals.invoke = (command: string, args: any, options: unknown) => {
        if (command !== "plugin:opener|open_url") return invoke(command, args, options);
        opened.push(args.url); return Promise.resolve(null);
      };
      Object.assign(window, { openedLinks: opened, restoreInvoke: () => { internals.invoke = invoke; } });
    });
    const voice = cards(page).locator("article").first();
    await expect(voice).toContainText("推荐清语 · Apple 芯片 Mac");
    await expect(voice).toContainText("模型需另行配置；已有本机千问可直接共用");
    await voice.getByRole("button", { name: "下载清语", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).openedLinks)).toEqual(["https://github.com/cloveric/tarovoice/releases/latest"]);
    await page.evaluate(() => (window as any).restoreInvoke());
    await expect(cards(page)).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(asrReads).toEqual([]);
    expect(await local.store.conversations("owner")).toHaveLength(1);

    await voice.getByRole("button", { name: "打开语音设置", exact: true }).click();
    await expect(page.locator('[data-section="voice"]')).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".local-asr-setup")).toBeVisible();
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();

    await cards(page).getByRole("button", { name: "更多能力（通义听悟 · Skills 与 MCP）", exact: true }).click();
    await expect(page.locator(".capabilities-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".capabilities-panel")).toHaveCount(0);

    await cards(page).getByRole("button", { name: "配置搜索", exact: true }).click();
    const preview = page.getByRole("textbox", { name: "配置消息", exact: true });
    await expect(preview).toHaveValue(/Tavily \+ Brave/);
    await expect(preview).not.toHaveValue(/Qwen3-ASR/);
    const draft = await preview.inputValue();
    expect(await local.store.conversations("owner")).toHaveLength(1);
    await page.getByRole("button", { name: "打开配置对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "能力设置 · 研究助手", exact: true })).toBeVisible();
    await expect(composer(page)).toHaveValue(draft);
    // The setup chat is an ordinary one: nothing was sent and it offers nothing.
    await expect(cards(page)).toHaveCount(0);
    const chats = await local.store.conversations("owner"); expect(chats).toHaveLength(2);
    for (const chat of chats) expect((await local.store.snapshot("owner", chat.id)).messages).toHaveLength(0);

    // Back in the first chat the cards remain until its first message.
    await page.getByRole("button", { name: /^与 研究助手 的新对话/ }).filter({ visible: true }).first().click();
    await expect(cards(page)).toBeVisible();
    await page.reload(); await waitForClientOnline(page);
    await expect(cards(page)).toBeVisible();
    await composer(page).fill("先看看这个项目");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(cards(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("tarobird:first-chat:v1"))).toBeNull();
  });
});

test("the voice card follows the local host's system and never reads its speech state", async ({ page }, info) => {
  test.setTimeout(120_000);
  const asrReads: string[] = []; page.on("request", request => { if (request.url().includes("/api/integrations/asr")) asrReads.push(request.url()); });
  await withFirstChat(page, async local => {
    // Located by structure: the region's name changes with the language below.
    const section = page.locator(".first-chat-setup"), voice = section.locator("article").first();
    const download = voice.getByRole("button", { name: "下载清语", exact: true });
    // QingYu has no Linux build: the earlier card stays, with no download.
    await expect(voice).toContainText("千问 Qwen3-ASR 0.6B");
    await expect(voice.getByRole("button", { name: "前往部署", exact: true })).toBeVisible();
    await expect(download).toHaveCount(0);
    await expect(voice).not.toContainText("清语");

    await setHostSystem(page, "darwin");
    await expect(voice).toContainText("推荐清语 · Apple 芯片 Mac");
    await expect(download).toBeVisible();
    await expect(voice.getByRole("button", { name: "打开语音设置", exact: true })).toBeVisible();

    // Windows has no one-click installer: its earlier entry stays the Bot draft.
    await setHostSystem(page, "win32");
    await expect(voice).toContainText("推荐清语 · Windows x64");
    await expect(download).toBeVisible();
    await expect(voice.getByRole("button", { name: "打开语音设置", exact: true })).toHaveCount(0);
    for (const locale of ["ja", "en", "zh"]) {
      await page.evaluate(async value => { const modulePath = "/src/i18n.ts"; (await import(modulePath)).setLocale(value); }, locale);
      for (const width of [1240, 640]) {
        await page.setViewportSize({ width, height: 816 });
        await expect(voice.getByRole("button")).toHaveCount(2);
        expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth), `${locale}/${width}`).toBe(true);
        expect(await voice.evaluate(node => [...node.querySelectorAll("button")].every(button => {
          const box = button.getBoundingClientRect(), card = node.getBoundingClientRect();
          return box.left >= card.left - 0.5 && box.right <= card.right + 0.5;
        })), `${locale}/${width}`).toBe(true);
        await page.screenshot({ path: info.outputPath(`first-chat-windows-${locale}-${width}.png`), animations: "disabled" });
      }
    }
    await voice.getByRole("button", { name: "让 Bot 协助配置", exact: true }).click();
    const preview = page.getByRole("textbox", { name: "配置消息", exact: true });
    await expect(preview).toHaveValue(/Qwen3-ASR-0\.6B/);
    // The draft asks for the host's existing speech services before any install.
    await expect(preview).toHaveValue(/是否已有清语或其他可用的本机语音服务/);
    await expect(preview).toHaveValue(/tarobot integrations asr status --json/);
    await expect(preview).not.toHaveValue(/8412|18413/);
    await expect(preview).not.toHaveValue(/Tavily/);
    await page.getByRole("button", { name: "关闭配置消息", exact: true }).click();
    expect(await local.store.conversations("owner")).toHaveLength(1);
    expect(asrReads).toEqual([]);
  }, "linux");
});

test("dismissing the cards is final and later Bots never bring them back", async ({ page }) => {
  test.setTimeout(120_000);
  await withFirstChat(page, async () => {
    await cards(page).getByRole("button", { name: "收起", exact: true }).click();
    await expect(cards(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "和 研究助手 开始这段对话", exact: true })).toBeVisible();
    await page.reload(); await waitForClientOnline(page);
    await expect(page.getByRole("heading", { name: "和 研究助手 开始这段对话", exact: true })).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
    await clickAppAction(page, "新建 Bot");
    const form = page.getByRole("dialog", { name: "新建 Bot", exact: true });
    await form.getByLabel("Bot 名称", { exact: true }).fill("代码助手");
    await newBotEngine(form).selectOption("codex");
    await form.getByRole("button", { name: "创建并对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "和 代码助手 开始这段对话", exact: true })).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
  });
});

test("card buttons keep the palette's primary fill in every accent and theme", async ({ page }, info) => {
  test.setTimeout(120_000);
  await withFirstChat(page, async () => {
    await page.addStyleTag({ content: "*{transition:none!important}" });
    const button = cards(page).getByRole("button", { name: "配置搜索", exact: true });
    const paint = () => button.evaluate(node => {
      const style = getComputedStyle(node), probe = document.createElement("i");
      const resolve = (value: string) => { probe.style.color = value; node.append(probe); const colour = getComputedStyle(probe).color; probe.remove(); return colour; };
      return { fill: style.backgroundColor, ink: style.color, primary: resolve("var(--primary-bg)"), on: resolve("var(--on-primary)") };
    });
    const set = (values: Record<string, string>) => page.evaluate(next => { Object.assign(document.documentElement.dataset, next); }, values);
    for (const scheme of ["light", "dark"] as const) for (const theme of ["light", "dark", "system"]) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const accent of ["none", ...monoAccents.map(item => typeof item === "string" ? item : (item as { id: string }).id)]) {
        await set({ palette: "mono", monoAccent: accent, theme });
        expect(await paint(), `mono/${accent}/${theme}/${scheme}`).toMatchObject({ fill: "rgb(231, 226, 220)", ink: "rgb(23, 23, 23)" });
      }
      for (const palette of colorPalettes.map(item => typeof item === "string" ? item : (item as { id: string }).id).filter(id => id !== "mono")) {
        await set({ palette, theme });
        const { fill, ink, primary, on } = await paint();
        expect({ fill, ink }, `${palette}/${theme}/${scheme}`).toEqual({ fill: primary, ink: on });
        expect(fill, `${palette}/${theme}/${scheme}`).not.toBe("rgb(17, 17, 17)");
      }
    }
    await page.emulateMedia({ colorScheme: "dark" });
    await set({ palette: "mono", monoAccent: "warm-gray", theme: "dark" });
    await page.screenshot({ path: info.outputPath("first-chat-dark.png"), animations: "disabled" });
    await set({ theme: "light" });
    await page.setViewportSize({ width: 640, height: 816 });
    await expect(cards(page)).toBeVisible();
    expect(await cards(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("first-chat-narrow.png"), animations: "disabled" });
  });
});

test("a single GitHub invitation can be closed without dismissing setup or stealing focus", async ({ page }, info) => {
  test.setTimeout(90_000);
  await withFirstChat(page, async local => {
    const invite = page.locator(".project-invite");
    await expect(invite).toBeVisible();
    await expect(composer(page)).toBeFocused();
    await page.screenshot({ path: info.outputPath("first-invitation.png"), animations: "disabled" });
    await invite.getByRole("button", { name: "不再提醒加星" }).click();
    await expect(invite).toHaveCount(0);
    await expect(cards(page)).toBeVisible();
    await page.reload(); await waitForClientOnline(page);
    await expect(cards(page)).toBeVisible();
    await expect(invite).toHaveCount(0);
    // Another profile has no local receipt. The common Host still vetoes it.
    await page.evaluate(() => localStorage.removeItem("tarobird:project-invitation:v1"));
    await page.reload(); await waitForClientOnline(page);
    await expect(cards(page)).toBeVisible();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("tarobird:project-invitation:v1"))).toBe("1");
    await expect(invite).toHaveCount(0);
    expect(await local.store.conversations("owner")).toHaveLength(1);
  });
});

test("an existing desktop gets one quiet invitation only when idle, and can still visit About", async ({ page }, info) => {
  test.setTimeout(120_000);
  // Model a pre-upgrade chat with a completed activity gate and no first-chat marker.
  await page.addInitScript(() => {
    const put = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key !== "tarobird:first-chat:v1") put.call(this, key, value);
    };
  });
  await withFirstChat(page, async local => {
    const chat = (await local.store.conversations("owner"))[0]!;
    await local.store.publishBotMessage(chat.botIds[0]!, { conversationId: chat.id, blocks: [{ type: "text", text: "测试回复" }] });
    await page.evaluate(() => localStorage.setItem("tarobird:project-activity:v1", JSON.stringify({ count: 10, days: ["2025-1-2", "2025-1-3", "2025-1-4"] })));
    await page.reload(); await waitForClientOnline(page); await page.bringToFront();
    await expect(page.getByText("测试回复", { exact: true }).first()).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
    const invite = page.locator(".project-invite.is-idle");
    await composer(page).fill("还在输入");
    await expect(invite).toHaveCount(0);
    await composer(page).fill("");
    await expect(invite).toBeVisible({ timeout: 42_000 });
    await expect(composer(page)).toBeFocused();
    await page.screenshot({ path: info.outputPath("quiet-invitation.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(invite).toHaveCount(0);
    await page.getByRole("button", { name: "设置", exact: true }).filter({ visible: true }).click();
    await page.locator('.settings-navigation [data-section="about"]').click();
    const about = page.locator(".about-settings .project-star");
    await expect(about).toBeVisible();
    await page.evaluate(() => {
      const internals = (window as any).__TAURI_INTERNALS__, invoke = internals.invoke, opened: string[] = [];
      internals.invoke = (command: string, args: any, options: unknown) => {
        if (command !== "plugin:opener|open_url") return invoke(command, args, options);
        opened.push(args.url); return Promise.resolve(null);
      };
      Object.assign(window, { opened });
    });
    await about.click();
    await expect.poll(() => page.evaluate(() => (window as any).opened)).toEqual(["https://github.com/cloveric/tarobird"]);
  });
});
