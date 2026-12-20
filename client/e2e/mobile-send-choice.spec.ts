import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block", hasTouch: true, isMobile: true, viewport: { width: 320, height: 700 } });

let server: Awaited<ReturnType<typeof createServer>>;
let url: string;
test.beforeAll(async () => {
  server = await createServer({
    optimizeDeps: { entries: ["e2e/fixtures/mobile-send-choice.tsx"] },
    server: { port: 0, host: "127.0.0.1", hmr: false },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0] + "e2e/fixtures/mobile-send-choice.html";
});
test.afterAll(async () => { await server.close(); });

for (const platform of ["ios", "android"]) {
  test(`${platform} keeps send modes and Help reachable beside Tasks and the queue`, async ({ page }) => {
    await page.goto(`${url}?platform=${platform}&lang=en&keyboardOverlay=1`);
    const selector = page.getByRole("radiogroup", { name: "Send mode" });
    const next = selector.getByRole("radio", { name: "Queue", exact: true });
    const steer = selector.getByRole("radio", { name: "Supplement", exact: true });
    const help = page.locator(".send-choice-help");
    const tasks = page.locator(".engine-tasks-trigger");
    const queue = page.locator(".prompt-queue-trigger");
    const input = page.getByRole("textbox", { name: "消息" });
    for (const target of [steer, next, help, tasks, queue]) await expect(target).toBeVisible();
    const geometry = async () => page.locator(".composer-wrap").evaluate(root => {
      return [...root.querySelectorAll("fieldset [role=radio], .send-choice-help, .engine-tasks-trigger, .prompt-queue-trigger")]
        .map(element => {
          const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
          const hit = document.elementFromPoint(left + width / 2, top + height / 2);
          return { left, right, top, bottom, width, height, hit: element.contains(hit) };
        });
    });
    await input.fill("draft");
    await page.evaluate(() => window.dispatchEvent(
      new CustomEvent("tarobot-keyboard", { detail: { height: 290, duration: 0 } }),
    ));
    await expect.poll(async () => (await geometry()).every(rect => rect.hit && rect.left >= 0 &&
      rect.right <= 321 && rect.bottom <= 411 && rect.height >= 44 && rect.width >= 44)).toBe(true);
    const sendChoicePositions = async () => (await geometry()).slice(-3);
    const initial = await sendChoicePositions();
    for (const bot of ["Codex", "Claude", "Antigravity", "Pi", "OMP", "OpenCode"]) {
      await page.getByLabel("Bot", { exact: true }).selectOption(bot);
      await input.focus();
      await expect.poll(sendChoicePositions).toEqual(initial);
      await next.tap();
      await expect(next).toBeChecked();
      await expect(input).toBeFocused();
      await expect.poll(sendChoicePositions).toEqual(initial);
      await steer.tap();
      await expect(steer).toBeChecked();
      await expect(input).toBeFocused();
      await expect.poll(sendChoicePositions).toEqual(initial);
    }
    await help.tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByLabel("样例附件").check();
    await expect(steer).toBeDisabled();
    await expect(next).toBeChecked();
    await page.getByRole("button", { name: "发送", exact: true }).tap();
    await expect(page.getByRole("status")).toHaveText("OpenCode: queue · draft");
    await queue.tap();
    await expect(page.getByRole("dialog")).toBeVisible();
  });
}
