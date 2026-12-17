// Run the "shortcuts" scenario of teamwork-sidebar.smoke.mjs with an isolated native helper.
import { expect } from '@playwright/test';

export async function checkQuickShortcuts(app, page, main) {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(1260, 840);
    win.show();
    win.focus();
  });
  const composer = main.locator('.composer textarea:visible').first();
  const search = main.locator('.sidebar-find input');
  const host = main.locator('.host-controls select');
  const model = main.locator('.composer .composer-model-trigger');
  const mac = process.platform === 'darwin';
  const shortcut = suffix => page.keyboard.press((mac ? 'Meta+' : 'Control+') + suffix);
  const dialog = page.locator('dialog[open]:visible');
  const draft = 'Unsaved draft';
  await composer.fill(draft);
  await shortcut('k');
  await expect(search).toBeFocused();
  const previousHost = await host.inputValue();
  await shortcut('Shift+h');
  await expect(host).toBeFocused();
  await expect(host).toHaveValue(previousHost);
  await composer.focus();
  await shortcut('n');
  await expect(dialog).toContainText('新建对话');
  await shortcut('Shift+j');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(composer).toHaveValue(draft);

  await composer.focus();
  await shortcut('Shift+m');
  await expect(model).toHaveAttribute('aria-expanded', 'true');
  await shortcut('n');
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(model).toHaveAttribute('aria-expanded', 'false');
  await composer.focus();
  await shortcut('Shift+j');
  const back = page.getByRole('button', { name: '返回聊天', exact: true });
  await expect(back).toBeVisible();
  await back.click();
  await expect(composer).toHaveValue(draft);
  console.log('Search, host focus, creation dialog, model picker and Teamwork preserved the draft');

  await main.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await expect(search).toBeHidden();
  await composer.focus();
  await shortcut('k');
  await expect(search).toBeFocused();
  await composer.focus();
  for (const extra of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    const accepted = await composer.evaluate((el, options) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'k', code: 'KeyK', ...options })),
      { metaKey: mac, ctrlKey: !mac, ...extra });
    expect(accepted).toBe(true);
    await expect(composer).toBeFocused();
  }
  // Native text editors and remote-control surfaces keep their own keyboard events.
  for (const className of ['cm-editor', 'remote-screen-panel conversation-side-panel']) {
    await main.locator('.app-shell').evaluate((root, cls) => {
      const editor = document.createElement('div');
      editor.id = 'test-input-owner';
      editor.className = cls;
      editor.tabIndex = 0;
      root.append(editor);
      editor.focus();
    }, className);
    await shortcut('k');
    await expect(page.locator('#test-input-owner')).toBeFocused();
    await page.locator('#test-input-owner').evaluate(el => el.remove());
  }
  console.log('Collapsed directory, repeat, composition and input ownership passed');

  await main.locator('.sidebar-footer [data-settings-entry="settings"]').click();
  await dialog.locator('button[data-section="shortcuts"]').click();
  const section = dialog.locator('.shortcuts-settings');
  for (const id of ['focus_sidebar_search', 'new_conversation', 'choose_model', 'choose_host', 'open_teamwork']) {
    await expect(section.locator('[data-shortcut-id="' + id + '"] kbd')).toBeVisible();
  }
  const row = section.locator('[data-shortcut-id="focus_sidebar_search"]');
  const edit = () => row.getByRole('button', { name: '修改', exact: true }).click();
  await edit();
  await shortcut('f');
  await expect(section.locator('.shortcuts-feedback[role=alert]')).toContainText('搜索当前对话');
  await shortcut('Shift+k');
  await expect(section.locator('.shortcuts-feedback[role=alert]')).toContainText('侧边对话');
  await shortcut('n');
  await expect(section.locator('.shortcuts-feedback[role=alert]')).toContainText('新建对话');
  await shortcut('Shift+y');
  await expect(row.locator('kbd')).toContainText('Y');
  await dialog.getByRole('button', { name: '关闭设置', exact: true }).click();
  await composer.focus();
  await shortcut('k');
  await expect(composer).toBeFocused();
  await shortcut('Shift+y');
  await expect(search).toBeFocused();
  await expect(composer).toHaveValue(draft);
  console.log('Existing and new binding conflicts rejected, remap applied immediately');
}
