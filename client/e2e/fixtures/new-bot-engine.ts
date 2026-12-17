import { expect, type Locator, type Page } from "@playwright/test";

/** Drive the engine control used by the current New Bot form. */
export function newBotEngine(scope: Page | Locator, label = "引擎") {
  const native = scope.getByRole("combobox", { name: label, exact: true });
  const desktop = scope.locator(".new-bot-engine-trigger");
  const phone = scope.locator(".phone-engine-trigger");
  const buttonTrigger = desktop.or(phone);
  const control = native.or(buttonTrigger);
  const menu = scope.getByRole("menu", { name: label, exact: true });
  // The phone dialog sits beside the form, so it can own focus and Back.
  const picker = phone.locator("xpath=ancestor::dialog[1]").locator(":scope > dialog.phone-engine-picker");
  const desktopRegistration = menu.getByRole("menuitem", { name: "添加其他 CLI ACP", exact: true });
  const phoneRegistration = picker.locator(".phone-engine-register");
  const nativeRegistration = scope.getByRole("button", { name: "添加其他 CLI（ACP）…", exact: true });
  const presentation = async () => {
    await expect(control).toBeVisible();
    if (await phone.isVisible()) return "phone";
    return await desktop.isVisible() ? "desktop" : "native";
  };
  const openMenu = async () => {
    await desktop.click();
    await expect(menu).toBeVisible();
  };
  const closeMenu = async () => {
    await menu.press("Escape");
    await expect(menu).toBeHidden();
  };
  const openPicker = async () => {
    await phone.click();
    await expect(picker).toBeVisible();
  };
  const closePicker = async () => {
    await picker.locator(":scope > header > button").click();
    await expect(picker).toBeHidden();
  };
  const desktopOption = (value: string) => menu.getByRole("menuitemradio").and(menu.locator(`[value=${JSON.stringify(value)}]`));
  const phoneOption = (value: string) => picker.locator(`.phone-engine-option[value=${JSON.stringify(value)}]`);
  const missingOption = (value: string) => picker.locator(`.phone-engine-unavailable[data-engine=${JSON.stringify(value)}]`);
  const nativeOption = (value: string) => native.locator(`option[value=${JSON.stringify(value)}]`);
  return {
    control,
    async selectOption(value: string) {
      const kind = await presentation();
      if (kind === "desktop") {
        await openMenu();
        await desktopOption(value).click();
        await expect(menu).toBeHidden();
      } else if (kind === "phone") {
        await openPicker();
        await phoneOption(value).click();
        await expect(picker).toBeHidden();
      } else {
        await native.selectOption(value);
      }
    },
    async value(): Promise<string> {
      return await presentation() === "native" ? native.inputValue() : buttonTrigger.evaluate((node: HTMLButtonElement) => node.value);
    },
    async expectValue(value: string) {
      if (await presentation() === "native") await expect(native).toHaveValue(value);
      else await expect(buttonTrigger).toHaveAttribute("value", value);
    },
    async expectOptionEnabled(value: string, enabled: boolean, timeout?: number) {
      const kind = await presentation();
      if (kind === "desktop") {
        await openMenu();
        const row = desktopOption(value);
        if (enabled) await expect(row).toBeEnabled({ timeout });
        else await expect(row).toBeDisabled({ timeout });
        await closeMenu();
      } else if (kind === "phone") {
        await openPicker();
        const option = phoneOption(value), missing = missingOption(value);
        if (enabled) {
          await expect(option).toBeEnabled({ timeout });
        } else {
          await expect(option.or(missing)).toHaveCount(1, { timeout });
          if (await option.count()) {
            await expect(option).toBeDisabled({ timeout });
          } else {
            await picker.locator(".phone-engine-missing > summary").click();
            await expect(missing).toBeVisible({ timeout });
            await expect(option).toHaveCount(0);
          }
        }
        await closePicker();
      } else {
        await expect(nativeOption(value)).toHaveJSProperty("disabled", !enabled, { timeout });
      }
    },
    async expectOptionAbsent(value: string) {
      const kind = await presentation();
      if (kind === "desktop") {
        await openMenu();
        await expect(desktopOption(value)).toHaveCount(0);
        await closeMenu();
      } else if (kind === "phone") {
        await openPicker();
        await expect(phoneOption(value).or(missingOption(value))).toHaveCount(0);
        await closePicker();
      } else {
        await expect(nativeOption(value)).toHaveCount(0);
      }
    },
    async expectRegistrationAbsent() {
      const kind = await presentation();
      if (kind === "desktop") {
        await openMenu();
        await expect(desktopRegistration).toHaveCount(0);
        await closeMenu();
      } else if (kind === "phone") {
        await openPicker();
        await expect(phoneRegistration).toHaveCount(0);
        await closePicker();
      } else {
        await expect(nativeRegistration).toHaveCount(0);
      }
    },
    async openRegistration(): Promise<Locator> {
      const kind = await presentation();
      if (kind === "desktop") {
        await openMenu();
        await desktopRegistration.click();
        return desktop;
      }
      if (kind === "phone") {
        await openPicker();
        await phoneRegistration.click();
        await expect(picker).toBeHidden();
        return phone;
      }
      await nativeRegistration.click();
      return nativeRegistration;
    },
  };
}
