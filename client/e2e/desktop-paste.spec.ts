import { test, expect, type Page } from "@playwright/test";
import { pairingLink, MAX_PAIRING_LINK_LENGTH } from "../src/pairing-link.js";
import { noviceNetworkFixture } from "./fixtures/novice-network.js";
import { fixtureInvitation } from "./fixtures/pairing-invite.js";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

// Drive the document paste event without touching the operating system clipboard.
async function paste(page: Page, text: string, selector = "body", file = false) {
  return page.evaluate(({ text, selector, file }) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    if (file) data.items.add(new File([""], "example.png", { type: "image/png" }));
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
    document.querySelector(selector)!.dispatchEvent(event);
    return event.defaultPrevented;
  }, { text, selector, file });
}

test("desktop paste previews one invitation and only an explicit click starts pairing", async ({ page }) => {
  const fixture = await noviceNetworkFixture();
  try {
    const host = fixture.hubs[0]!;
    const invitation = await fixtureInvitation(host);
    const info = pairingLink({ v: 1, kind: "connect", hubPublicKey: host.auth.publicKey, invite: invitation.invite,
      routes: (await host.network.view()).host.routes });
    const requests: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/api/pair")) requests.push("pair");
    });
    await page.goto(fixture.origin + "__novice");
    const receive = button(page, "我已有一台使用 TaroBird 的电脑");
    await expect(receive).toBeVisible();
    expect(await paste(page, info)).toBe(false);
    await receive.click();
    const action = button(page, "粘贴连接信息");
    await expect(action.locator("kbd")).toHaveText(/^(⌘V|Ctrl\+V)$/);
    const next = button(page, "配对此设备");
    expect(await paste(page, info, "body", true)).toBe(false);
    expect(await paste(page, info)).toBe(true);
    await expect(next).toBeFocused();
    await expect(page.locator(".pairing-import")).toContainText(new URL(host.url).hostname);
    await expect(page.locator(".pairing-paste-input")).toHaveCount(0);
    expect(await paste(page, "unrelated text")).toBe(false);
    await expect(next).toBeEnabled();
    expect(requests).toEqual([]);
    await next.click();
    await expect(page.getByLabel("配对码", { exact: true })).toHaveText(/^\d{8}$/, { timeout: 15000 });
    expect(await paste(page, info)).toBe(false);
    expect(requests).toEqual(["pair"]);
  } finally { await page.close(); await fixture.close(); }
});

test("desktop paste leaves editors and scanners alone and does not echo unrelated clipboard text", async ({ page }) => {
  const fixture = await noviceNetworkFixture();
  try {
    await page.goto(fixture.origin + "__novice");
    await button(page, "我已有一台使用 TaroBird 的电脑").click();
    await button(page, "导入二维码图片").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await paste(page, "not an invitation")).toBe(false);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await button(page, "手动连接与高级选项").click();
    const name = page.getByLabel("设备名称", { exact: true });
    await name.fill("Keep this device name");
    expect(await paste(page, "not an invitation", ".pairing-page input")).toBe(false);
    await expect(name).toHaveValue("Keep this device name");
    await expect(page.locator(".pairing-paste-input")).toHaveCount(0);
    expect(await paste(page, "unrelated clipboard text", ".pairing-import-actions button")).toBe(true);
    const input = page.getByLabel("连接信息", { exact: true });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(page.locator("#pairing-paste-error")).toBeVisible();
    await expect(page.locator(".pairing-page")).not.toContainText("unrelated clipboard text");
    expect(await paste(page, "draft", ".pairing-paste-input")).toBe(false);
    expect(await paste(page, "x".repeat(MAX_PAIRING_LINK_LENGTH + 1))).toBe(true);
    await expect(input).toHaveValue("");
    await expect(name).toHaveValue("Keep this device name");
    await expect(page.locator(".pairing-import")).toHaveCount(0);
  } finally { await page.close(); await fixture.close(); }
});
