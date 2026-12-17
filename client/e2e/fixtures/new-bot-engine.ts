import { expect, type Locator, type Page } from "@playwright/test";

/** Use the visible controls of the desktop menu or the phone's native select. */
export function newBotEngine(scope: Page | Locator, label = "引擎") {
  const native = scope.getByRole("combobox", { name: label, exact: true });
  const desktop = scope.locator(".new-bot-engine-trigger");
  const control = native.or(desktop);
  const menu = scope.getByRole("menu", { name: label, exact: true });
  const desktopRegistration = menu.getByRole("menuitem", { name: "添加其他 CLI ACP", exact: true });
  const nativeRegistration = scope.getByRole("button", { name: "添加其他 CLI（ACP）…", exact: true });
  const isDesktop = async () => {
    await expect(control).toBeVisible();
    return desktop.isVisible();
  };
  const openMenu = async () => {
    await desktop.click();
    await expect(menu).toBeVisible();
  };
  const closeMenu = async () => {
    await menu.press("Escape");
    await expect(menu).toBeHidden();
  };
  const desktopOption = (value: string) => menu.getByRole("menuitemradio").and(menu.locator(`[value=${JSON.stringify(value)}]`));
  const nativeOption = (value: string) => native.locator(`option[value=${JSON.stringify(value)}]`);
  return {
    control,
    async selectOption(value: string) {
      if (await isDesktop()) {
        await openMenu();
        await desktopOption(value).click();
        await expect(menu).toBeHidden();
      } else {
        await native.selectOption(value);
      }
    },
    async value(): Promise<string> {
      return await isDesktop() ? desktop.evaluate((node: HTMLButtonElement) => node.value) : native.inputValue();
    },
    async expectValue(value: string) {
      if (await isDesktop()) await expect(desktop).toHaveAttribute("value", value);
      else await expect(native).toHaveValue(value);
    },
    async expectOptionEnabled(value: string, enabled: boolean, timeout?: number) {
      if (await isDesktop()) {
        await openMenu();
        const row = desktopOption(value);
        if (enabled) await expect(row).toBeEnabled({ timeout });
        else await expect(row).toBeDisabled({ timeout });
        await closeMenu();
      } else {
        await expect(nativeOption(value)).toHaveJSProperty("disabled", !enabled, { timeout });
      }
    },
    async expectOptionAbsent(value: string) {
      if (await isDesktop()) {
        await openMenu();
        await expect(desktopOption(value)).toHaveCount(0);
        await closeMenu();
      } else {
        await expect(nativeOption(value)).toHaveCount(0);
      }
    },
    async expectRegistrationAbsent() {
      if (await isDesktop()) {
        await openMenu();
        await expect(desktopRegistration).toHaveCount(0);
        await closeMenu();
      } else {
        await expect(nativeRegistration).toHaveCount(0);
      }
    },
    async openRegistration(): Promise<Locator> {
      if (await isDesktop()) {
        await openMenu();
        await desktopRegistration.click();
        return desktop;
      }
      await nativeRegistration.click();
      return nativeRegistration;
    },
  };
}
