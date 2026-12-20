import { test, expect } from "@playwright/test";
import { imageViewerFixture } from "./fixtures/image-viewer.js";

test("desktop gallery keeps navigation and zoom targets still across aspect ratios and loading", async ({ page }) => {
  const env = await imageViewerFixture(page);
  try {
    await page.getByRole("button", { name: "第一张", exact: true }).click();
    const viewer = page.locator("dialog[data-image-window]");
    const photo = viewer.locator("img");
    const next = viewer.getByLabel("下一张", { exact: true });
    const controls = viewer.locator("footer button:not([aria-label='适应宽度'])");
    await expect(photo).toBeVisible();
    const box = (await next.boundingBox())!;
    const positions = () => controls.evaluateAll(nodes => nodes.map(n => {
      const { x, y } = n.getBoundingClientRect(); return [x, y];
    }));
    const initial = await positions();
    for (const name of ["第二张", "长图"]) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(photo).toHaveAttribute("alt", name);
      await expect(photo).toBeVisible();
      expect(await positions()).toEqual(initial);
    }
    await expect(next).toBeDisabled();
    await page.waitForTimeout(2250); // Hover must keep the controls usable even after the idle interval.
    await expect(next).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(photo).toHaveAttribute("alt", "第二张");
    await expect(photo).toBeVisible();
    expect(await positions()).toEqual(initial);
  } finally { await page.close(); await env.close(); }
});

test("idle desktop controls fade without moving the photo or losing gallery shortcuts", async ({ page }) => {
  const env = await imageViewerFixture(page);
  try {
    await page.getByRole("button", { name: "第一张", exact: true }).click();
    const viewer = page.locator("dialog[data-image-window]");
    const photo = viewer.locator("img");
    await expect(photo).toBeVisible();
    for (const full of [false, true]) {
      if (full) {
        await viewer.getByLabel("全屏", { exact: true }).click();
        await expect(viewer).not.toHaveAttribute("data-floating", "true");
      }
      await photo.hover();
      await expect(viewer.locator("header")).toBeVisible();
      const box = await photo.boundingBox();
      await expect(viewer.locator("footer")).toBeHidden({ timeout: 4000 });
      await expect(viewer.locator("header")).toBeHidden();
      expect(await photo.boundingBox()).toEqual(box);
      await page.keyboard.press("ArrowRight");
      await expect(photo).toHaveAttribute("alt", "第二张");
      await expect(viewer.locator("footer")).toBeHidden();
      await page.keyboard.press("ArrowLeft");
      await expect(photo).toHaveAttribute("alt", "第一张");
      await expect(photo).toBeVisible();
      await page.mouse.move(box!.x + box!.width / 2 + 12, box!.y + box!.height / 2);
      await expect(viewer.locator("footer")).toBeVisible();
      expect(await photo.boundingBox()).toEqual(box);
    }
    await page.keyboard.press("h");
    await expect(viewer.locator("header")).toBeHidden();
    await page.keyboard.press("Tab");
    await expect(viewer.getByRole("button", { name: "关闭", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveAttribute("data-floating", "true");
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
  } finally { await page.close(); await env.close(); }
});

test("dragging after idle and interacting with the menu keep desktop controls awake", async ({ page }) => {
  const env = await imageViewerFixture(page);
  try {
    await page.getByRole("button", { name: "第一张", exact: true }).click();
    const viewer = page.locator("dialog[data-image-window]");
    const photo = viewer.locator("img"), header = viewer.locator("header");
    await photo.hover();
    await expect(header).toBeHidden({ timeout: 4000 });
    // A pointerdown with no preceding mousemove wakes the window mid-drag.
    await page.mouse.down();
    await expect(header).toBeVisible();
    await page.waitForTimeout(2250);
    await expect(header).toBeVisible();
    await page.mouse.up();
    await expect(header).toBeHidden({ timeout: 4000 });
    await page.mouse.wheel(0, -100);
    await expect(header).toBeVisible();
    await photo.click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await page.waitForTimeout(2250);
    await expect(header).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(viewer).toBeVisible();
  } finally { await page.close(); await env.close(); }
});
