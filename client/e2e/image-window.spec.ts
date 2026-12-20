import { test, expect, type Locator } from "@playwright/test";
import { imageViewerFixture } from "./fixtures/image-viewer.js";

test("desktop photo opens fully between controls, moves and resizes from each edge", async ({ page }, info) => {
  const env = await imageViewerFixture(page);
  try {
    const viewer = page.locator("dialog[data-floating]"), reader = viewer.locator(".image-preview-scroll"), photo = reader.locator("img");
    const button = (name: string) => viewer.getByRole("button", { name, exact: true });
    const bounds = async (node: Locator) => (await node.boundingBox())!;
    const checkFit = async (name: string) => {
      await expect(photo).toHaveAttribute("alt", name);
      await expect(photo).toBeVisible();
      await expect.poll(() => viewer.evaluate(node => {
        const box = (tag: string) => node.querySelector(tag)!.getBoundingClientRect();
        const image = box("img"), viewport = box(".image-preview-scroll");
        return image.width > 0 && image.height > 0
          && image.top >= box("header").bottom - .5 && image.bottom <= box("footer").top + .5
          && image.left >= viewport.left - .5 && image.right <= viewport.right + .5
          && Math.min(viewport.width - image.width, viewport.height - image.height) < 1
          && [image.left + 2, image.right - 2].every(x => [image.top + 2, image.bottom - 2].every(y =>
            document.elementFromPoint(x, y)?.tagName === "IMG"));
      })).toBe(true);
    };
    const drag = async (node: Locator, dx: number, dy: number) => {
      const r = await bounds(node), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 5 }); await page.mouse.up();
    };
    await page.getByRole("button", { name: "第一张", exact: true }).click();
    await checkFit("第一张");
    const initial = await bounds(viewer);
    const width = await page.evaluate(() => innerWidth);
    expect(initial.width).toBeGreaterThanOrEqual(Math.min(1200, width * .74));
    expect(Math.abs(initial.x * 2 + initial.width - width)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("open.png") });
    await drag(viewer.locator(".image-preview-title"), -36, 20);
    await expect.poll(async () => (await bounds(viewer)).x).toBe(initial.x - 36);
    await drag(photo, 24, 0);
    await expect.poll(async () => (await bounds(viewer)).x).toBe(initial.x - 12);
    for (const edge of ["n", "s", "e", "w", "ne", "nw", "sw", "se"]) {
      const r = await bounds(viewer);
      const dx = edge.includes("w") ? 12 : edge.includes("e") ? -12 : 0;
      const dy = edge.includes("n") ? 10 : edge.includes("s") ? -10 : 0;
      await drag(viewer.locator(`[data-resize="${edge}"]`), dx, dy);
      await expect.poll(() => bounds(viewer), { message: edge }).toEqual({
        x: r.x + Math.max(0, dx), y: r.y + Math.max(0, dy),
        width: r.width - Math.abs(dx), height: r.height - Math.abs(dy),
      });
      await checkFit("第一张");
    }
    const resized = await bounds(viewer);
    await photo.dblclick();
    await expect.poll(async () => (await bounds(photo)).width).toBe(1600);
    await drag(viewer.locator('[data-resize="e"]'), -44, 0);
    await expect.poll(async () => (await bounds(viewer)).width).toBe(resized.width - 44);
    await expect(button("原始尺寸")).toHaveText("100%");
    expect((await bounds(photo)).width).toBe(1600);
    await drag(viewer.locator('[data-resize="e"]'), 44, 0);
    const left = await reader.evaluate(n => n.scrollLeft);
    await drag(reader, -40, 0);
    await expect.poll(() => reader.evaluate(n => n.scrollLeft)).toBeGreaterThan(left + 25);
    expect(await bounds(viewer)).toEqual(resized);
    await reader.dblclick(); await checkFit("第一张");
    await button("放大图片").click();
    await expect.poll(async () => (await bounds(photo)).width).toBeGreaterThan(resized.width);
    const enlarged = (await bounds(photo)).width;
    await reader.hover(); await page.mouse.wheel(0, -160);
    await expect.poll(async () => (await bounds(photo)).width).toBeGreaterThan(enlarged);
    await expect.poll(async () => (await bounds(photo)).width).toBeGreaterThan(resized.width);
    await page.keyboard.press("ArrowRight"); await checkFit("第二张");
    await button("下一张").click(); await checkFit("长图");
    await page.screenshot({ path: info.outputPath("tall.png") });
    await button("适应宽度").click();
    await expect.poll(async () => (await bounds(photo)).width).toBeCloseTo((await bounds(reader)).width, 0);
    await drag(reader, 0, -115);
    await expect.poll(() => reader.evaluate(n => n.scrollTop)).toBeGreaterThan(100);
    await reader.hover(); await page.mouse.wheel(0, 160);
    await expect.poll(async () => (await bounds(photo)).width).toBeLessThan((await bounds(reader)).width - 50);
    await button("适应窗口").click(); await checkFit("长图");
    await button("原始尺寸").click();
    await expect.poll(async () => (await bounds(photo)).height).toBe(7200);
    await reader.hover(); await page.mouse.wheel(0, 160);
    await expect.poll(async () => (await bounds(photo)).height).toBeLessThan(7200);
    await page.keyboard.press("0"); await checkFit("长图");
    await page.keyboard.press("ArrowLeft"); await checkFit("第二张");
    expect(await bounds(viewer)).toEqual(resized);
    await button("关闭").click(); await expect(viewer).toHaveCount(0);
  } finally { await page.close(); await env.close(); }
});
