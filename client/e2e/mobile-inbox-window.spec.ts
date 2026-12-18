import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HubServer } from '../../src/hub/server.js';
import { mobileHome, selectMobileView, showDisconnectedBots, waitForClientOnline } from './fixtures/mobile.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { openSettings, closeSettings } from './fixtures/settings.js';

test.use({
  serviceWorkers: 'block',
  hasTouch: true,
  viewport: { width: 390, height: 844 },
});

const conversationCount = 96;
const newest = conversationCount - 1;
const newestUnread = conversationCount - 3;
const title = (index: number) => `Sample Thread ${String(index).padStart(2, '0')}`;

for (const [platform, density, densityLabel, rowHeight] of [
  ['web', 'compact', '紧凑', 60],
  ['ios', 'compact', '紧凑', 64],
  ['android', 'standard', '标准', 68],
  ['android', 'comfortable', '宽松', 80],
] as const) test(`long ${platform} ${density} inbox windows the rows and restores exact scroll offsets`, async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-inbox-window-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await hub.profile.update({ name: 'Sample Host', revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Sample Bot','fixture')");
    for (let index = 0; index < conversationCount; index++) {
      // Give the first and last rows of each list distinct millisecond sort keys.
      if ([1, 2, newestUnread, newest].includes(index)) await delay(5);
      const chat = await hub.store.createConversation('owner', ['alpha'], title(index), `sample-${index}`);
      if (index % 4 === 1) {
        await hub.store.publishBotMessage('alpha', {
          conversationId: chat.id,
          blocks: [{ type: 'text', text: 'Sample reply' }],
          status: 'complete',
        });
      }
    }

    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole('button', { name: '配对此设备', exact: true }).click();
    await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
    await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
    await waitForClientOnline(page);
    await showDisconnectedBots(page);
    await openSettings(page);
    await page.getByRole('radio', { name: densityLabel, exact: true }).check();
    await closeSettings(page);

    const home = mobileHome(page);
    await home.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).tap();
    // Exercise the actual platform-specific density styles without replacing
    // the working browser connection with a native transport.
    await page.evaluate(value => { document.documentElement.dataset.platform = value; }, platform);
    const body = home.locator('.mh-body');
    const rows = body.locator('.mh-row[data-conversation-id]');
    const row = (index: number) => rows.filter({ has: page.getByText(title(index), { exact: true }) });
    const filters = home.getByRole('group', { name: '筛选会话', exact: true });
    const all = filters.getByRole('button', { name: '全部', exact: true });
    const unread = filters.getByRole('button', { name: '未读', exact: true });
    const scrollTop = () => body.evaluate(node => node.scrollTop);

    const expectTop = async (index: number) => {
      await expect.poll(scrollTop).toBe(0);
      await expect(row(index)).toBeInViewport({ ratio: 0.9 });
    };
    const scrollToEnd = async (index: number) => {
      await body.evaluate(node => { node.scrollTop = node.scrollHeight; });
      await expect(row(index)).toBeInViewport({ ratio: 0.9 });
      const position = await scrollTop();
      expect(position).toBeGreaterThan(0);
      return position;
    };
    const expectWindow = async () => {
      await expect.poll(() => rows.count()).toBeLessThan(conversationCount / 2);
      // The virtual spacers must leave the mounted rows flush with each other.
      const gap = await rows.evaluateAll(elements => {
        const mounted = elements.filter(node => node.parentElement!.style.position !== 'absolute');
        return mounted[1].getBoundingClientRect().top - mounted[0].getBoundingClientRect().bottom;
      });
      expect(Math.abs(gap)).toBeLessThanOrEqual(2);
    };

    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(unread).toHaveAccessibleDescription(`${conversationCount / 4} 条未读`);
    await expectTop(newest);
    await expect(row(newest)).toHaveCSS('min-height', `${rowHeight}px`);
    await expect(row(0)).not.toBeInViewport();
    await expect(row(1)).toHaveCount(0);
    await expectWindow();

    await scrollToEnd(0);
    await expect(row(newest)).not.toBeInViewport();
    await expect(row(newest - 1)).toHaveCount(0);
    await expectWindow();
    await body.evaluate(node => { node.scrollTop = 0; });
    await expectTop(newest);

    const messagesPosition = await scrollToEnd(0);
    await row(0).tap();
    const workspace = page.locator('.host-workspace:not([hidden])');
    await expect(workspace.getByRole('heading', { level: 1, name: title(0), exact: true })).toBeVisible();
    await workspace.getByRole('button', { name: '打开会话列表', exact: true }).tap();
    await expect.poll(scrollTop).toBe(messagesPosition);
    await expect(row(0)).toBeInViewport({ ratio: 0.9 });

    await selectMobileView(page, '历史', 'tap');
    await expectTop(newest);
    await expectWindow();
    const historyPosition = await scrollToEnd(0);
    await selectMobileView(page, '会话', 'tap');
    await expect.poll(scrollTop).toBe(messagesPosition);
    await expect(row(0)).toBeInViewport({ ratio: 0.9 });
    await selectMobileView(page, '历史', 'tap');
    await expect.poll(scrollTop).toBe(historyPosition);
    await expect(row(0)).toBeInViewport({ ratio: 0.9 });
    await selectMobileView(page, '会话', 'tap');

    await unread.tap();
    await expect(unread).toHaveAttribute('aria-pressed', 'true');
    await expect(all).toHaveAttribute('aria-pressed', 'false');
    await expectTop(newestUnread);
    await expect(body.locator('.mh-row[data-conversation-id]:not([data-unread])')).toHaveCount(0);
    await scrollToEnd(1);
    await all.tap();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(unread).toHaveAttribute('aria-pressed', 'false');
    await expectTop(newest);

    // A shared filter change also clears the previous Recent offset.
    await selectMobileView(page, '历史', 'tap');
    await expectTop(newest);

    // Start outside a scrolled section, in both directions. A keyboard user
    // should reach the same first and last buttons as in a non-windowed list.
    await selectMobileView(page, '会话', 'tap');
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    for (const backwards of [false, true]) {
      await body.evaluate(node => { node.scrollTop = node.scrollHeight / 2; });
      await expect.poll(() => rows.first().evaluate(node => node.closest('[aria-posinset]')?.parentElement?.style.paddingBlockStart
        ?? node.parentElement?.parentElement?.style.paddingBlockStart)).toMatch(/^[1-9]/);
      await rows.first().evaluate((node, reverse) => {
        const boundary = document.createElement('button');
        boundary.id = 'keyboard-entry';
        node.parentElement!.parentElement!.insertAdjacentElement(reverse ? 'afterend' : 'beforebegin', boundary);
        boundary.focus({ preventScroll: true });
      }, backwards);
      await page.keyboard.press(backwards ? 'Shift+Tab' : 'Tab');
      await expect(row(backwards ? 0 : newest)).toBeFocused();
      await expect(row(backwards ? 0 : newest)).toBeInViewport();
      await page.locator('#keyboard-entry').evaluate(node => { (document.activeElement as HTMLElement).blur(); node.remove(); });
      await expectWindow();
    }
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
