import { expect, test, type Page } from "@playwright/test";
import type { CliUpdates } from "../../src/client-protocol/cli-updates.js";
import { createServer } from "./fixtures/vite.js";
import type {} from "./fixtures/cli-updates-footer.js";

let server: Awaited<ReturnType<typeof createServer>>;
let base: string;
const endpoint = "/api/settings/engines/updates";
const codex = { engine: "codex", installed: "0.150.0", latest: "0.159.3" } as const;
const claude = { engine: "claude", installed: "2.1.0", latest: "2.2.0" } as const;
const checkInterval = 4 * 60 * 60 * 1000;

test.beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  base = new URL("e2e/fixtures/cli-updates-footer.html", server.resolvedUrls!.local[0]).href;
});

test.afterAll(async () => { await server?.close(); });

const requests = (page: Page) => page.evaluate(() => window.cliUpdatesFooterFixture.requests());
const metrics = (page: Page) => page.locator(".resources-footer-metrics");
const badge = (page: Page) => page.locator(".cli-updates-trigger");
const respond = (page: Page, index: number, updates: CliUpdates["updates"]) =>
  page.evaluate(({ index, updates }) => window.cliUpdatesFooterFixture.respond(index, { checkedAt: Date.now(), updates, unavailable: [] }), { index, updates });

test("shows known updates beside both metrics and checks again on demand", async ({ page }) => {
  await page.goto(base);
  await expect(metrics(page)).toContainText("CPU 7.5%");
  await expect(metrics(page)).toContainText("内存 256 MB");
  await expect(badge(page)).toHaveCount(0);
  await expect.poll(() => requests(page)).toEqual([{ host: "Alpha", route: endpoint, aborted: false }]);
  await respond(page, 0, [codex]);

  await expect(badge(page)).toHaveAccessibleName("1 个 CLI 更新");
  await expect(badge(page)).toHaveText("1");
  await expect(badge(page)).toHaveAttribute("title", "1 个 CLI 更新");
  await expect(badge(page).locator("svg")).toBeVisible();
  await badge(page).click();
  const details = page.getByRole("group", { name: "CLI 更新" });
  await expect(details).toContainText("主机：Alpha");
  await expect(details.getByRole("listitem")).toContainText("Codex");
  await expect(details.getByRole("listitem")).toContainText("0.150.0 → 0.159.3");

  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(badge(page)).toBeFocused();
  await badge(page).click();
  await details.getByRole("button", { name: "查看 Codex 的 CLI 更新指南" }).click();
  expect(await page.evaluate(() => window.cliUpdatesFooterFixture.opened)).toEqual(["https://github.com/openai/codex"]);

  await badge(page).click();
  await details.getByRole("button", { name: "重新检查" }).click();
  await expect(details.getByRole("button", { name: "正在检查…" })).toBeDisabled();
  await expect.poll(() => requests(page)).toEqual([
    { host: "Alpha", route: endpoint, aborted: false },
    { host: "Alpha", route: `${endpoint}?refresh=1`, aborted: false },
  ]);
  await respond(page, 1, []);
  await expect(badge(page)).toHaveCount(0);
  await expect(details).toHaveCount(0);
  await expect(metrics(page)).toBeVisible();
});

test("keeps CPU and memory visible on a narrow rail and retains the Japanese accessible label", async ({ page }) => {
  await page.goto(`${base}?platform=win32&locale=ja&width=208`);
  await expect.poll(() => requests(page)).toHaveLength(1);
  await respond(page, 0, [codex, claude]);
  await expect(badge(page)).toHaveAccessibleName("CLI の更新 2 件");
  await expect(badge(page)).toHaveText("2");
  await expect(badge(page)).toHaveAttribute("title", "CLI の更新 2 件");
  await expect(badge(page).locator("svg")).toBeVisible();
  await expect(metrics(page)).toContainText("CPU 7.5%");
  await expect(metrics(page)).toContainText("メモリ 256 MB");
  const [footer, values, button] = await Promise.all([
    page.locator(".workspace-rail-footer").boundingBox(), metrics(page).boundingBox(), badge(page).boundingBox(),
  ]);
  expect(values!.x).toBeGreaterThanOrEqual(footer!.x);
  expect(values!.x + values!.width).toBeLessThanOrEqual(button!.x);
  expect(button!.x + button!.width).toBeLessThanOrEqual(footer!.x + footer!.width);
  expect(Math.abs(button!.y + button!.height / 2 - values!.y - values!.height / 2)).toBeLessThanOrEqual(1);

  await badge(page).click();
  const details = page.getByRole("group", { name: "CLI の更新" });
  await expect(details).toContainText("Claude Code");
  await expect(details.getByRole("button", { name: "再確認" })).toBeVisible();
});

test("discards replies from the previous Host and can show an update before resource data exists", async ({ page }) => {
  await page.goto(`${base}?noResources&locale=en`);
  await expect.poll(() => requests(page)).toHaveLength(1);
  await expect(page.locator(".workspace-rail-footer")).toHaveCount(0);
  await page.getByRole("button", { name: "Switch host" }).click();
  await expect.poll(() => requests(page)).toEqual([
    { host: "Alpha", route: endpoint, aborted: true },
    { host: "Beta", route: endpoint, aborted: false },
  ]);
  await respond(page, 1, [claude]);
  await expect(badge(page)).toHaveAccessibleName("1 CLI update");
  await respond(page, 0, [codex]);
  await badge(page).click();
  const details = page.getByRole("group", { name: "CLI updates" });
  await expect(details).toContainText("Host: Beta");
  await expect(details).toContainText("Claude Code");
  await expect(details).not.toContainText("Codex");
});

for (const query of ["legacy", "member", "readOnly", "platform=android", "platform=ios"]) {
  test(`does not query ineligible workspaces (${query})`, async ({ page }) => {
    await page.goto(`${base}?${query}`);
    await expect(metrics(page)).toBeVisible();
    expect(await requests(page)).toEqual([]);
    await expect(badge(page)).toHaveCount(0);
  });
}

test("stays quiet on errors and never reads in the background", async ({ page }) => {
  await page.clock.install();
  await page.goto(base);
  await expect.poll(() => requests(page)).toHaveLength(1);
  await page.evaluate(() => window.cliUpdatesFooterFixture.fail(0));
  await expect(badge(page)).toHaveCount(0);

  await page.evaluate(() => window.cliUpdatesFooterFixture.hide(true));
  await page.clock.fastForward(checkInterval + 1000);
  expect(await requests(page)).toHaveLength(1);
  await page.evaluate(() => window.cliUpdatesFooterFixture.hide(false));
  await expect.poll(() => requests(page)).toHaveLength(2);
  await respond(page, 1, [codex]);
  await expect(badge(page)).toBeVisible();
  await page.clock.fastForward(checkInterval + 1000);
  await expect.poll(() => requests(page)).toHaveLength(3);
  await respond(page, 2, []);
  await expect(badge(page)).toHaveCount(0);
});
