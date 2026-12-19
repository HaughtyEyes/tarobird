import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

// Issue #63: when the stopped local host is the coordinator, the network
// status explains it and offers the same start entry as the local row.
test("the stopped coordinator's network status offers the local start entry", async ({ page }) => {
  const html = '<!doctype html><html><body><div id="root"></div><script type="module" src="/e2e/fixtures/local-host-start-network.tsx"></script></body></html>';
  const vite = await createServer({ optimizeDeps: { entries: ["e2e/fixtures/local-host-start-network.tsx"] }, plugins: [{ name: "local-start-network-fixture", configureServer(server) { server.middlewares.use(async (request, response, next) => { if (request.url !== "/__local-start-network") return next(); response.setHeader("Content-Type", "text/html"); response.end(await server.transformIndexHtml("/__local-start-network", html)); }); } }], server: { host: "127.0.0.1", port: 0, hmr: false } });
  await vite.listen();
  try {
    await page.goto(`${vite.resolvedUrls!.local[0]}__local-start-network`);
    // The list says it where this computer is, above its own row.
    const members = page.getByRole("region", { name: "电脑", exact: true });
    const notice = members.locator(".network-local-start").filter({ has: page.locator(".network-availability") }), own = members.locator(".network-member-list .network-local-start");
    await expect(page.locator('.network-member[data-view="network"]')).toContainText("未连接协调主机");
    await expect(notice.getByRole("status")).toHaveText("协调主机「macmini」就是这台电脑上的主机，目前已停用，所以暂时无法管理网络。启动后会自动重新连接。");
    const noticeStart = notice.getByRole("button", { name: "启动本机主机" }), rowStart = own.getByRole("button", { name: "启动本机主机" });
    await expect(members.getByRole("button", { name: /macmini.*本机.*本机主机已停用，App 不会自动重新启用。.*已停止/ })).toBeVisible();
    // Members stay in the list, connected or not: neither this desktop's
    // stopped coordinator nor another saved member is ever "not joined".
    await expect(members.getByRole("button", { name: /离线工作机.*未连接/ })).toBeVisible();
    await expect(members).not.toContainText("未加入网络");
    await expect(page.getByRole("button", { name: "启动本机主机" })).toHaveCount(2);
    await expect(noticeStart).toBeEnabled(); await expect(rowStart).toBeEnabled();
    await page.screenshot({ path: test.info().outputPath("coordinator-stopped.png"), fullPage: true });
    await noticeStart.click();
    // One shared state: both entries are busy, then both show the reason; it
    // is announced once (the member row), not twice.
    for (const place of [notice, own]) await expect(place.getByRole("button", { name: "正在启动本机主机…" })).toHaveAttribute("aria-disabled", "true");
    await page.evaluate(() => (window as any).startFixture.release());
    for (const place of [notice, own]) await expect(place.locator(".local-host-start-error")).toContainText("数据未改动");
    await expect(page.locator(".local-host-start-error[role]")).toHaveCount(1);
    await expect(noticeStart).not.toHaveAttribute("aria-disabled");
    // The network's own page repeats the reason and the same action.
    await page.locator('.network-member[data-view="network"]').click();
    await expect(page.getByRole("region", { name: "网络概况" }).getByRole("button", { name: "启动本机主机" })).toBeVisible();
    expect(await page.evaluate(() => (window as any).startFixture.starts.length)).toBe(1);
  } finally { await vite.close(); }
});
