import type { Page } from "@playwright/test";

/** Modern desktop lists workflows before entering the editor. Classic opens it directly. */
export async function enterTeamworkEditor(page: Page) {
  const directory = page.locator(".teamwork-directory:visible");
  await directory.locator(".agent-bus-saved, .teamwork-directory-empty button")
    .first().or(page.locator(".teamwork-topbar:visible").first()).first().waitFor();
  if (await directory.isVisible()) {
    await directory.locator(".agent-bus-saved, .teamwork-directory-empty button").first().click();
  }
}
