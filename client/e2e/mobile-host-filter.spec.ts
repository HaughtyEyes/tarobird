import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Block } from '../../src/client-protocol/index.js';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { HOST_PROFILE_KEY } from '../../src/hub/host-profile.js';
import { HubServer } from '../../src/hub/server.js';
import { mobileViewTrigger, openMobileSearch, selectMobileView } from './fixtures/mobile.js';
import { preparePairing } from './fixtures/pairing-invite.js';

test.use({ serviceWorkers: 'block', hasTouch: true });

const home = (page: Page) => page.locator('.host-workspace:not([hidden]) .mobile-home');
const hostTrigger = (page: Page) => home(page).locator('button.mh-host-trigger');
const back = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('tarocub-native-back', { cancelable: true })));

function approvalCard(title: string): Block[] {
  return [{
    type: 'card',
    title,
    elements: [{
      type: 'columns',
      children: [{
        type: 'column',
        children: [{
          type: 'button',
          actionId: 'approve',
          text: '允许此次',
          value: { cctb_lark: 'approval', requestId: title, decision: 'allow_once' },
        }],
      }],
    }],
  }];
}

async function markRead(hub: HubServer, conversationId: string) {
  const row = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [conversationId]);
  if (row?.seq) await hub.store.markRead('owner', conversationId, row.seq);
}

async function pairHost(page: Page, hub: HubServer, name: string, add = false, remote = false) {
  await hub.store.db.run(
    'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) {
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: '设备与网络', exact: true }).click();
    await page.getByRole('dialog', { name: '设备与网络', exact: true }).getByRole('button', { name: /^此设备连接另一台主机/ }).click();
  } else {
    await page.goto(hub.url);
  }
  await page.getByLabel('主机名称', { exact: true }).fill(name);
  await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
  await preparePairing(page, hub, remote ? [{ name: 'Tailscale', url: hub.url }] : undefined);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
  await expect(home(page)).toBeVisible();
  if (add) {
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
  }
}

async function selectHostFilter(page: Page, optionName: string, triggerLabel = '筛选运行主机') {
  const trigger = hostTrigger(page);
  await expect(trigger).toBeVisible();
  await trigger.click();
  const menu = home(page).getByRole('menu', { name: triggerLabel, exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitemradio', { name: optionName, exact: true }).click();
  await expect(menu).toHaveCount(0);
}

async function expectSelectedHost(page: Page, name: string) {
  const trigger = hostTrigger(page);
  await expect(mobileViewTrigger(page)).toHaveAccessibleName('会话');
  await expect(trigger).toHaveAccessibleName(name);
  await expect(trigger.locator('.mh-host-trigger-name')).toHaveText(name);
}

async function expectAllHosts(page: Page) {
  const trigger = hostTrigger(page);
  await expect(mobileViewTrigger(page)).toHaveAccessibleName('会话');
  await expect(trigger).toHaveAccessibleName('全部主机');
  await expect(trigger).toHaveText('');
  await expect(trigger.locator('svg.lucide-globe')).toBeVisible();
  await expect(trigger.locator('.mh-host-trigger-name')).toHaveCount(0);
}

async function cdpSwipe(cdp: CDPSession, page: Page, start: { x: number; y: number }, end: { x: number; y: number }) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y, id: 1 }] });
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    const p = i / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(start.x + (end.x - start.x) * p), y: Math.round(start.y + (end.y - start.y) * p), id: 1 }],
    });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('phone header Host filter scopes Messages list, filters, swipe, search, overview, folders and creation while keeping Bots tab and global badges', async ({ page }) => {
  test.setTimeout(150_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-filter-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bravo','Bravo Bot','fixture',1)");

    const alphaUnread = await a.store.createConversation('owner', ['alpha'], 'Alpha Unread', 'alpha-unread');
    await a.store.publishBotMessage('alpha', { conversationId: alphaUnread.id, blocks: [{ type: 'text', text: 'Alpha unread body' }], status: 'complete' });

    const alphaPending = await a.store.createConversation('owner', ['alpha'], 'Alpha Pending', 'alpha-pending');
    await a.store.publishBotMessage('alpha', { conversationId: alphaPending.id, blocks: approvalCard('Alpha Approval'), status: 'complete' });
    await markRead(a, alphaPending.id);

    const alphaWorking = await a.store.createConversation('owner', ['alpha'], 'Alpha Working', 'alpha-working');
    await a.store.publishBotMessage('alpha', { conversationId: alphaWorking.id, blocks: [{ type: 'text', text: 'Streaming on Alpha…' }], status: 'streaming' });
    await markRead(a, alphaWorking.id);

    const alphaRead = await a.store.createConversation('owner', ['alpha'], 'Alpha Read', 'alpha-read');
    await a.store.publishBotMessage('alpha', { conversationId: alphaRead.id, blocks: [{ type: 'text', text: 'Alpha history token' }], status: 'complete' });
    await markRead(a, alphaRead.id);
    await new ConversationFolders(a.store.db).change('owner', { type: 'create', id: 'f-alpha', name: 'Alpha Folder', conversationId: alphaRead.id, revision: 0 });

    const bravoUnread = await b.store.createConversation('owner', ['bravo'], 'Bravo Unread', 'bravo-unread');
    await b.store.publishBotMessage('bravo', { conversationId: bravoUnread.id, blocks: [{ type: 'text', text: 'Bravo unread body' }], status: 'complete' });

    const bravoWorking = await b.store.createConversation('owner', ['bravo'], 'Bravo Working', 'bravo-working');
    await b.store.publishBotMessage('bravo', { conversationId: bravoWorking.id, blocks: [{ type: 'text', text: 'Streaming on Bravo…' }], status: 'streaming' });
    await markRead(b, bravoWorking.id);

    const bravoRead = await b.store.createConversation('owner', ['bravo'], 'Bravo Read', 'bravo-read');
    await b.store.publishBotMessage('bravo', { conversationId: bravoRead.id, blocks: [{ type: 'text', text: 'Bravo history token' }], status: 'complete' });
    await markRead(b, bravoRead.id);
    await new ConversationFolders(b.store.db).change('owner', { type: 'create', id: 'f-bravo', name: 'Bravo Folder', conversationId: bravoRead.id, revision: 0 });

    await page.setViewportSize({ width: 390, height: 844 });
    await pairHost(page, a, 'Fixture Alpha');

    // A single Host shows the view selector without the Host filter.
    await expect(mobileViewTrigger(page)).toHaveAccessibleName('会话');
    await expect(hostTrigger(page)).toHaveCount(0);

    // Pair second Host.
    await pairHost(page, b, 'Fixture Bravo', true);
    const navBadge = () => home(page).getByRole('navigation', { name: '主导航' }).locator('.mh-tab-badge');
    const unreadChip = () => home(page).getByRole('button', { name: '未读', exact: true });
    const pendingChip = () => home(page).getByRole('button', { name: '待处理', exact: true });
    const workingChip = () => home(page).getByRole('button', { name: '工作中', exact: true });
    const allChip = () => home(page).getByRole('button', { name: '全部', exact: true });

    await expectAllHosts(page);
    await expect(home(page).locator(`[data-conversation-id="${alphaUnread.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoUnread.id}"]`)).toBeVisible();
    await expect(unreadChip().locator('.sidebar-unread-total')).toHaveText('2');
    await expect(pendingChip().locator('.sidebar-pending-total')).toHaveText('1');
    await expect(workingChip().locator('.sidebar-working-total')).toHaveText('3');
    await expect(navBadge()).toHaveText('2');
    await expect(page).toHaveTitle('(2) TaroBird');

    // Pick Fixture Alpha from header dropdown.
    await selectHostFilter(page, 'Fixture Alpha');
    await expectSelectedHost(page, 'Fixture Alpha');
    await expect(hostTrigger(page).locator('.host-os-icon')).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaUnread.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaRead.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoUnread.id}"]`)).toHaveCount(0);
    await expect(home(page).locator(`[data-conversation-id="${bravoRead.id}"]`)).toHaveCount(0);
    await expect(home(page).locator('.mh-row .host-source-badge')).toHaveCount(0);

    // Filter counts follow Fixture Alpha, while global tab badge & window title count all Hosts.
    await expect(unreadChip().locator('.sidebar-unread-total')).toHaveText('1');
    await expect(pendingChip().locator('.sidebar-pending-total')).toHaveText('1');
    await expect(workingChip().locator('.sidebar-working-total')).toHaveText('2');
    await expect(navBadge()).toHaveText('2');
    await expect(page).toHaveTitle('(2) TaroBird');

    // Tapping filters keeps Fixture Alpha.
    await unreadChip().click();
    await expect(unreadChip()).toHaveAttribute('aria-pressed', 'true');
    await expectSelectedHost(page, 'Fixture Alpha');
    await expect(home(page).locator(`[data-conversation-id="${alphaUnread.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoUnread.id}"]`)).toHaveCount(0);

    await workingChip().click();
    await expect(workingChip()).toHaveAttribute('aria-pressed', 'true');
    await expectSelectedHost(page, 'Fixture Alpha');
    await expect(home(page).locator(`[data-conversation-id="${alphaWorking.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoWorking.id}"]`)).toHaveCount(0);

    // Swiping between filters keeps Fixture Alpha.
    const cdp = await page.context().newCDPSession(page);
    await cdpSwipe(cdp, page, { x: 80, y: 340 }, { x: 300, y: 342 });
    await expect(pendingChip()).toHaveAttribute('aria-pressed', 'true');
    await expectSelectedHost(page, 'Fixture Alpha');
    await expect(home(page).locator(`[data-conversation-id="${alphaPending.id}"]`)).toBeVisible();
    await allChip().click();

    // Search & history search follow Fixture Alpha (even after switching active Host on the Me tab).
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: /Fixture Bravo 已连接/ }).click();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expectSelectedHost(page, 'Fixture Alpha');

    await openMobileSearch(page);
    const searchInput = home(page).getByLabel('查找会话或 Bot', { exact: true });
    await searchInput.fill('Bravo');
    await expect(home(page).locator('.mh-row')).toHaveCount(0);
    await expect(home(page).locator('.mh-bot-row')).toHaveCount(0);
    await expect(home(page).getByRole('button', { name: '搜索历史消息', exact: true })).toContainText('仅当前主机：Fixture Alpha');
    await searchInput.fill('history token');
    await home(page).getByRole('button', { name: '搜索历史消息', exact: true }).click();
    await expect(page.locator('.host-workspace:not([hidden]) .history-search-header')).toBeVisible();
    await expect(page.locator('.host-workspace:not([hidden])')).toContainText('Alpha history token');
    await expect(page.locator('.host-workspace:not([hidden])')).not.toContainText('Bravo history token');
    await page.locator('.host-workspace:not([hidden]) .history-search-header').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await searchInput.fill('Alpha');
    await expect(home(page).locator('.mh-bot-row')).toHaveCount(1);
    await expect(home(page).locator('.mh-bot-row')).toContainText('Alpha Bot');
    await home(page).getByRole('button', { name: '关闭搜索', exact: true }).click();

    // 全览 follows Fixture Alpha.
    await selectMobileView(page, '全览');
    await expect(home(page).locator('.mh-scope-host')).toHaveText('Fixture Alpha');
    await expect(home(page).locator('.conversation-overview')).toContainText('Alpha Working');
    await expect(home(page).locator('.conversation-overview')).not.toContainText('Bravo Working');
    await home(page).getByRole('button', { name: '返回消息列表', exact: true }).click();
    await expectSelectedHost(page, 'Fixture Alpha');

    // List options hide 按主机分组 and scope folder management to Fixture Alpha.
    await home(page).getByRole('button', { name: '列表选项', exact: true }).click();
    const listDialog = page.getByRole('dialog', { name: '列表选项', exact: true });
    await expect(listDialog.getByRole('checkbox', { name: '按主机分组', exact: true })).toHaveCount(0);
    await expect(listDialog).not.toContainText('跨主机排序与管理');
    await listDialog.getByRole('button', { name: '管理分组', exact: true }).click();
    const folderDialog = page.getByRole('dialog', { name: '管理分组', exact: true });
    await expect(folderDialog).toContainText('Alpha Folder');
    await expect(folderDialog).not.toContainText('Bravo Folder');
    await folderDialog.getByRole('button', { name: '关闭分组', exact: true }).click();

    // ＋ new chat defaults to Fixture Alpha (skips multi-host picker).
    await home(page).getByRole('button', { name: '新建', exact: true }).click();
    const newChatItem = home(page).getByRole('menuitem', { name: '新建对话', exact: true });
    await expect(newChatItem).toHaveAccessibleDescription('在 Fixture Alpha 上新建');
    await expect(home(page).getByRole('menuitem', { name: '新建群组', exact: true })).toHaveAccessibleDescription('在 Fixture Alpha 上新建');
    await expect(home(page).getByRole('menuitem', { name: '新建 Bot', exact: true })).toHaveAccessibleDescription('');
    await newChatItem.click();
    const newChatDialog = page.getByRole('dialog', { name: '新建对话', exact: true });
    await expect(newChatDialog).toBeVisible();
    await expect(newChatDialog.locator('select.phone-creation-host option:checked')).toHaveText('Fixture Alpha');
    await page.keyboard.press('Escape');
    await expect(newChatDialog).toHaveCount(0);

    // Bots tab stays multi-host and unchanged.
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Bot', exact: true }).click();
    await expect(hostTrigger(page)).toHaveCount(0);
    await expect(home(page).getByRole('button', { name: '查看 Alpha Bot 的全部对话', exact: true })).toBeVisible();
    await expect(home(page).getByRole('button', { name: '查看 Bravo Bot 的全部对话', exact: true })).toBeVisible();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expectSelectedHost(page, 'Fixture Alpha');

    // Switching Hosts from the header stays on MobileHome even after both Hosts previously had chats open.
    await home(page).locator(`[data-conversation-id="${alphaRead.id}"]`).click();
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Alpha Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expectSelectedHost(page, 'Fixture Alpha');

    await selectHostFilter(page, 'Fixture Bravo');
    await expectSelectedHost(page, 'Fixture Bravo');
    await home(page).locator(`[data-conversation-id="${bravoRead.id}"]`).click();
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Bravo Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expectSelectedHost(page, 'Fixture Bravo');

    // Switch back to Alpha: must remain on MobileHome, not jump into Alpha Read chat.
    await selectHostFilter(page, 'Fixture Alpha');
    await expect(home(page)).toBeVisible();
    await expectSelectedHost(page, 'Fixture Alpha');

    // Empty Unread on Bravo keeps Bravo selected while global badges keep Alpha's unread.
    await markRead(b, bravoUnread.id);
    await selectHostFilter(page, 'Fixture Bravo');
    await expect(unreadChip().locator('.sidebar-unread-total')).toHaveCount(0);
    await expect(navBadge()).toHaveText('1');
    await expect(page).toHaveTitle('(1) TaroBird');
    await unreadChip().click();
    await expectSelectedHost(page, 'Fixture Bravo');
    await expect(home(page).locator('.mh-empty')).toContainText('没有未读会话');
    await allChip().click();

    // Same-Host notification keeps Host filter; Cross-Host notification widens to All hosts.
    const hostIds = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.host-workspace')).map(el => el.dataset.activeHost ?? ''));
    const bravoHostId = await page.locator('.host-workspace:not([hidden])').getAttribute('data-active-host');
    const alphaHostId = hostIds.find(id => id && id !== bravoHostId);
    expect(alphaHostId).toBeTruthy();
    expect(bravoHostId).toBeTruthy();

    await selectHostFilter(page, 'Fixture Alpha');
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('tarocub-navigate', { cancelable: true, detail })), { hostId: alphaHostId, conversationId: alphaRead.id });
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Alpha Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expectSelectedHost(page, 'Fixture Alpha');

    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('tarocub-navigate', { cancelable: true, detail })), { hostId: bravoHostId, conversationId: bravoRead.id });
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Bravo Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expectAllHosts(page);
    await expect(home(page).locator(`[data-conversation-id="${alphaRead.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoRead.id}"]`)).toBeVisible();

    // Removing one Host drops to single-Host and hides the Host switch cleanly.
    await selectHostFilter(page, 'Fixture Alpha');
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: '设备与网络', exact: true }).click();
    const network = page.getByRole('dialog', { name: '设备与网络', exact: true });
    await network.getByRole('button', { name: '此设备的连接', exact: true }).click();
    const manager = page.getByRole('dialog', { name: '此设备的连接', exact: true });
    await manager.locator('.host-manager-row').filter({ hasText: 'Fixture Alpha' }).getByRole('button', { name: '从此设备移除', exact: true }).click();
    await page.getByRole('dialog', { name: '从此设备移除「Fixture Alpha」？', exact: true }).getByRole('button', { name: '确认移除', exact: true }).click();
    await expect(manager.locator('.host-manager-row')).toHaveCount(1);
    await manager.getByRole('button', { name: '关闭连接管理', exact: true }).click();
    await network.getByRole('button', { name: '关闭设备与网络', exact: true }).click();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expect(mobileViewTrigger(page)).toHaveAccessibleName('会话');
    await expect(hostTrigger(page)).toHaveCount(0);
    await expect(home(page).locator(`[data-conversation-id="${bravoRead.id}"]`)).toBeVisible();
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

const creationTest = test.extend<{
  creation: {
    chats: { alpha: string; bravo: string };
    hubs: { alpha: HubServer; bravo: HubServer };
  };
}>({
  creation: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-filter-create-'));
    const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
    const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
    try {
      await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
      await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bravo','Bravo Bot','fixture',1)");
      const alpha = await a.store.createConversation('owner', ['alpha'], 'Alpha Chat', 'alpha-chat');
      const bravo = await b.store.createConversation('owner', ['bravo'], 'Bravo Chat', 'bravo-chat');
      await page.setViewportSize({ width: 390, height: 844 });
      await pairHost(page, a, 'Fixture Alpha');
      await pairHost(page, b, 'Fixture Bravo', true);
      await selectHostFilter(page, 'Fixture Bravo');
      await use({ chats: { alpha: alpha.id, bravo: bravo.id }, hubs: { alpha: a, bravo: b } });
    } finally {
      await page.close();
      await a.close();
      await b.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

for (const entry of ['manual direct picker', 'group picker'] as const) {
  creationTest(`phone keeps the Messages Host filter after cancelling creation from the ${entry}`, async ({ page, creation }) => {
    const { chats } = creation;
    const nav = () => home(page).getByRole('navigation', { name: '主导航' });
    await nav().getByRole('button', { name: 'Bot', exact: true }).click();
    const title = entry === 'group picker' ? '新建群组' : '新建对话';
    await home(page).getByRole('button', { name: '新建', exact: true }).click();
    await home(page).getByRole('menuitem', { name: title, exact: true }).click();
    const picker = page.getByRole('dialog', { name: entry === 'group picker' ? '选择运行主机' : title, exact: true });
    if (entry === 'manual direct picker') {
      const select = picker.locator('select.phone-creation-host');
      await select.selectOption({ label: '自动选择主机' });
      await expect(select).toHaveValue('auto');
      await select.selectOption({ label: 'Fixture Alpha' });
    } else await picker.getByRole('button', { name: /^Fixture Alpha/ }).click();
    const form = page.getByRole('dialog', { name: title, exact: true });
    if (entry === 'group picker') await expect(form).toContainText('Fixture Alpha');
    else await expect(form.locator('select.phone-creation-host option:checked')).toHaveText('Fixture Alpha');
    await form.getByRole('button', { name: entry === 'group picker' ? '关闭新建对话' : '返回', exact: true }).click();
    await expect(form).toHaveCount(0);
    await nav().getByRole('button', { name: /^消息/ }).click();
    await expectSelectedHost(page, 'Fixture Bravo');
    await expect(home(page).locator(`[data-conversation-id="${chats.alpha}"]`)).toHaveCount(0);
    await expect(home(page).locator(`[data-conversation-id="${chats.bravo}"]`)).toBeVisible();
  });
}

creationTest('phone Bot row opens one empty conversation and widens the Messages Host filter only for another Host', async ({ page, creation }) => {
  const { chats, hubs } = creation;
  const workspace = page.locator('.host-workspace:not([hidden])');
  for (const [host, botId] of [['Bravo', 'bravo'], ['Alpha', 'alpha']] as const) {
    const title = `与 ${host} Bot 的新对话`;
    const hub = hubs[botId];
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Bot', exact: true }).click();
    const quickCreate = home(page).getByRole('button', { name: `与 ${host} Bot 新建对话`, exact: true });
    await expect(quickCreate).toHaveText('新对话');
    if (host === 'Bravo') await quickCreate.click();
    else await quickCreate.dblclick();
    await expect(workspace.locator('.conversation-header').getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(page.getByRole('dialog', { name: '新建对话', exact: true })).toHaveCount(0);
    const composer = workspace.getByRole('textbox', { name: '消息', exact: true });
    await expect(composer).toBeVisible();
    await expect(composer).toHaveValue('');
    await expect(composer).toBeFocused();

    const created = (await hub.store.conversations('owner')).filter(conversation => conversation.id !== chats[botId]);
    expect(created).toHaveLength(1);
    const conversation = created[0]!;
    expect(conversation).toMatchObject({ title, type: 'direct', botIds: [botId] });
    if (host === 'Bravo') expect(await hubs.alpha.store.conversations('owner')).toMatchObject([{ id: chats.alpha }]);

    await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    if (host === 'Bravo') await expectSelectedHost(page, 'Fixture Bravo');
    else await expectAllHosts(page);
    await expect(home(page).locator(`[data-conversation-id="${conversation.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${chats.bravo}"]`)).toBeVisible();
    const alpha = home(page).locator(`[data-conversation-id="${chats.alpha}"]`);
    if (host === 'Bravo') await expect(alpha).toHaveCount(0);
    else await expect(alpha).toBeVisible();

    await home(page).locator(`[data-conversation-id="${chats[botId]}"]`).click();
    await expect(workspace.locator('.conversation-header').getByRole('heading', { name: `${host} Chat`, exact: true })).toBeVisible();
    await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
    expect(await hub.store.db.get('SELECT COUNT(*) AS count FROM messages WHERE conversation_id=?', [conversation.id])).toEqual({ count: 0 });
  }
  expect(await hubs.alpha.store.conversations('owner')).toHaveLength(2);
  expect(await hubs.bravo.store.conversations('owner')).toHaveLength(2);
});

creationTest('phone stays on the filtered list after cancelling creation on a Host with an open chat', async ({ page, creation }) => {
  const { chats, hubs } = creation;
  const workspace = page.locator('.host-workspace:not([hidden])');
  const bravoHostId = await workspace.getAttribute('data-active-host');
  await selectHostFilter(page, 'Fixture Alpha');
  await home(page).locator(`[data-conversation-id="${chats.alpha}"]`).click();
  await expect(workspace.locator('.conversation-header')).toContainText('Alpha Chat');

  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('tarocub-navigate', { cancelable: true, detail })), { hostId: bravoHostId, conversationId: chats.bravo });
  await expect(workspace.locator('.conversation-header')).toContainText('Bravo Chat');
  await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
  await selectHostFilter(page, 'Fixture Bravo');

  const nav = () => home(page).getByRole('navigation', { name: '主导航' });
  await nav().getByRole('button', { name: 'Bot', exact: true }).click();
  await home(page).getByRole('button', { name: '新建', exact: true }).click();
  await home(page).getByRole('menuitem', { name: '新建对话', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新建对话', exact: true });
  const select = form.locator('select.phone-creation-host');
  await select.selectOption({ label: 'Fixture Alpha' });
  await expect(select.locator('option:checked')).toHaveText('Fixture Alpha');
  await form.getByRole('button', { name: '返回', exact: true }).click();
  await expect(home(page)).toBeVisible();
  await expect(workspace.locator('.conversation-header')).toBeHidden();
  await nav().getByRole('button', { name: /^消息/ }).click();
  await expectSelectedHost(page, 'Fixture Bravo');
  await expect(home(page).locator(`[data-conversation-id="${chats.bravo}"]`)).toBeVisible();
  await expect(home(page).locator(`[data-conversation-id="${chats.alpha}"]`)).toHaveCount(0);
  expect(await hubs.alpha.store.conversations('owner')).toMatchObject([{ id: chats.alpha }]);
  expect(await hubs.bravo.store.conversations('owner')).toMatchObject([{ id: chats.bravo }]);
});

test('phone header Host filter fits 320px width in zh, en and ja across light and dark themes without overflow', async ({ page }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-filter-320-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const longHost = 'Living Room MacBook Pro Studio';
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bravo','Bravo Bot','fixture',1)");
    const chatA = await a.store.createConversation('owner', ['alpha'], 'Release Checklist', 'chat-a');
    await a.store.publishBotMessage('alpha', { conversationId: chatA.id, blocks: [{ type: 'text', text: 'Ready on A' }], status: 'complete' });
    const chatB = await b.store.createConversation('owner', ['bravo'], 'Studio Notes', 'chat-b');
    await b.store.publishBotMessage('bravo', { conversationId: chatB.id, blocks: [{ type: 'text', text: 'Ready on B' }], status: 'complete' });

    await page.setViewportSize({ width: 320, height: 568 });
    await pairHost(page, a, longHost);
    await pairHost(page, b, 'Studio Desk', true);

    const assertNoOverflow = async (label: string, menuLabel: string, viewLabel: string) => {
      const trigger = hostTrigger(page);
      await expect(mobileViewTrigger(page)).toHaveAccessibleName(viewLabel);
      await expect(trigger).toHaveAccessibleName(longHost);
      await expect(trigger.locator('.mh-host-trigger-name')).toHaveText(longHost);
      const metrics = await home(page).evaluate(() => {
        const vw = window.innerWidth;
        const bar = document.querySelector<HTMLElement>('.host-workspace:not([hidden]) .mh-titlebar')!;
        const title = bar.querySelector<HTMLElement>('.mh-view-trigger-name')!;
        const view = bar.querySelector('.mh-view-trigger')!.getBoundingClientRect();
        const host = bar.querySelector('.mh-host-trigger')!.getBoundingClientRect();
        const search = bar.querySelector('.mh-title-actions > button')!.getBoundingClientRect();
        const buttons = Array.from(bar.querySelectorAll('button'), button => button.getBoundingClientRect());
        const centerY = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
        return {
          docOverflow: document.documentElement.scrollWidth > vw + 1,
          barOverflow: bar.scrollWidth > bar.clientWidth + 1,
          titleClipped: title.scrollWidth > title.clientWidth + 1,
          anyClipped: buttons.some(button => button.left < -1 || button.right > vw + 1 || button.width < 20),
          sameRow: buttons.every(button => Math.abs(centerY(button) - centerY(view)) < 10),
          viewHostSearchOrder: view.right <= host.left + 1 && host.right <= search.left + 1,
          vw,
        };
      });
      expect(metrics, `${label} closed state`).toEqual({
        docOverflow: false, barOverflow: false, titleClipped: false, anyClipped: false,
        sameRow: true, viewHostSearchOrder: true, vw: 320,
      });

      await trigger.click();
      const menu = home(page).getByRole('menu', { name: menuLabel, exact: true });
      await expect(menu).toBeVisible();
      const menuBox = (await menu.boundingBox())!;
      expect(menuBox.x, `${label} menu left`).toBeGreaterThanOrEqual(0);
      expect(menuBox.x + menuBox.width, `${label} menu right`).toBeLessThanOrEqual(320.5);
      await page.screenshot({ path: info.outputPath(`320-${label}-open.png`), animations: 'disabled' });

      // Native back closes menu cleanly and restores focus to trigger.
      expect(await back(page)).toBe(true);
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.screenshot({ path: info.outputPath(`320-${label}-closed.png`), animations: 'disabled' });
    };

    await selectHostFilter(page, longHost, '筛选运行主机');
    await assertNoOverflow('zh-light', '筛选运行主机', '会话');

    // Escape key also closes menu and restores focus.
    const triggerZh = hostTrigger(page);
    await triggerZh.click();
    await expect(home(page).getByRole('menu', { name: '筛选运行主机', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(home(page).getByRole('menu', { name: '筛选运行主机', exact: true })).toHaveCount(0);
    await expect(triggerZh).toBeFocused();

    // Switch locale & theme in Settings (phone settings opens category overview first).
    const setAppearance = async (
      from: { nav: string; me: string; settings: string; categories: string; general: RegExp },
      to: { locale: 'en' | 'ja' | 'zh'; theme: 'light' | 'dark'; backCategories: string; closeSettings: string; nav: string; msgPattern: RegExp },
    ) => {
      await home(page).getByRole('navigation', { name: from.nav }).getByRole('button', { name: from.me, exact: true }).click();
      await home(page).getByRole('button', { name: from.settings, exact: true }).click();
      await page.getByRole('navigation', { name: from.categories }).getByRole('button', { name: from.general }).click();
      await page.locator('#language').selectOption(to.locale);
      await page.locator('#theme').selectOption(to.theme);
      await page.getByRole('button', { name: to.backCategories, exact: true }).click();
      await page.getByRole('button', { name: to.closeSettings, exact: true }).click();
      await home(page).getByRole('navigation', { name: to.nav }).getByRole('button', { name: to.msgPattern }).click();
    };

    await setAppearance(
      { nav: '主导航', me: '我的', settings: '设置', categories: '设置分类', general: /^通用/ },
      { locale: 'en', theme: 'dark', backCategories: 'Back to settings categories', closeSettings: 'Close settings', nav: 'Main navigation', msgPattern: /^Message/ },
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await assertNoOverflow('en-dark', 'Filter runtime hosts', 'Chats');

    await setAppearance(
      { nav: 'Main navigation', me: 'Me', settings: 'Settings', categories: 'Settings categories', general: /^General/ },
      { locale: 'ja', theme: 'light', backCategories: '設定カテゴリに戻る', closeSettings: '設定を閉じる', nav: 'メインナビゲーション', msgPattern: /^メッセージ/ },
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await assertNoOverflow('ja-light', 'ホストで絞り込む', '会話');

    // Offline filtered Host at 320px: dismissing connection notice shows offline dot on the same title row without wrapping or overflow.
    await a.close();
    const notice = home(page).locator('.mh-connection-notice');
    await expect(notice).toBeVisible();
    await notice.locator('.mh-connection-close').click();
    const offlineDot = home(page).locator('.mh-offline-dot');
    await expect(offlineDot).toBeVisible();
    const offlineMetrics = await home(page).evaluate(() => {
      const vw = window.innerWidth;
      const bar = document.querySelector<HTMLElement>('.host-workspace:not([hidden]) .mh-titlebar')!;
      const dot = bar.querySelector<HTMLElement>('.mh-offline-dot')!.getBoundingClientRect();
      const trigger = bar.querySelector<HTMLElement>('.mh-host-trigger')!.getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth > vw + 1,
        barOverflow: bar.scrollWidth > bar.clientWidth + 1,
        sameRow: Math.abs((dot.top + dot.height / 2) - (trigger.top + trigger.height / 2)) < 12,
      };
    });
    expect(offlineMetrics).toEqual({ docOverflow: false, barOverflow: false, sameRow: true });
    await page.screenshot({ path: info.outputPath('320-ja-offline-dot.png'), animations: 'disabled' });

    await offlineDot.click();
    await expect(notice).toBeVisible();
    await notice.locator('.mh-connection-close').click();
    await hostTrigger(page).click();
    await expect(home(page).getByRole('menuitemradio', { name: longHost, exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await selectMobileView(page, '全体');
    await expect(home(page).locator('.mh-scope-host')).toHaveText(longHost);
    expect(await back(page)).toBe(true);
    await home(page).getByRole('button', { name: '会話または Bot を検索', exact: true }).click();
    await expect(home(page).getByRole('button', { name: '検索を閉じる', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await home(page).getByRole('button', { name: '検索を閉じる', exact: true }).click();
    await home(page).getByRole('button', { name: '新規作成', exact: true }).click();
    const create = home(page).getByRole('menuitem', { name: '新しい会話', exact: true });
    await expect(create).toHaveAccessibleDescription('');
    await create.click();
    const picker = page.getByRole('dialog', { name: '新しい会話', exact: true });
    const selector = picker.locator('select.phone-creation-host');
    await expect(selector).toBeVisible();
    await expect(selector).not.toHaveValue('auto');
    await expect(selector.locator('option').filter({ hasText: longHost })).toBeDisabled();
    await expect(selector.locator('option').filter({ hasText: /^Studio Desk/ })).toBeEnabled();
    expect(await picker.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(mobileViewTrigger(page)).toHaveAccessibleName('会話');
    await expect(hostTrigger(page)).toHaveAccessibleName(longHost);
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('phone Host filter shows readable distinct names at narrow widths in all three locales', async ({ page }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-title-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const labels = {
    zh: { nav: '主导航', me: '我的', settings: '设置', categories: '设置分类', back: '返回设置分类', close: '关闭设置', messages: '消息', view: '会话', filter: '筛选运行主机' },
    en: { nav: 'Main navigation', me: 'Me', settings: 'Settings', categories: 'Settings categories', back: 'Back to settings categories', close: 'Close settings', messages: 'Message', view: 'Chats', filter: 'Filter runtime hosts' },
    ja: { nav: 'メインナビゲーション', me: 'マイページ', settings: '設定', categories: '設定カテゴリ', back: '設定カテゴリに戻る', close: '設定を閉じる', messages: 'メッセージ', view: '会話', filter: 'ホストで絞り込む' },
  };
  type Locale = keyof typeof labels;
  const measurements: object[] = [];
  try {
    await page.setViewportSize({ width: 320, height: 844 });
    await pairHost(page, a, 'MacBook Pro');
    await pairHost(page, b, 'Mac mini', true);

    let current: Locale = 'zh';
    for (const locale of ['ja', 'en', 'zh'] as const) {
      const from = labels[current];
      const to = labels[locale];
      await home(page).getByRole('navigation', { name: from.nav }).getByRole('button', { name: from.me, exact: true }).click();
      await home(page).getByRole('button', { name: from.settings, exact: true }).click();
      await page.getByRole('navigation', { name: from.categories }).locator('button[data-section="general"]').click();
      if (current === 'zh') await page.getByRole('radio', { name: '宽松', exact: true }).check();
      await page.locator('#language').selectOption(locale);
      await page.getByRole('button', { name: to.back, exact: true }).click();
      await page.getByRole('button', { name: to.close, exact: true }).click();
      await home(page).getByRole('navigation', { name: to.nav }).getByRole('button', { name: to.messages, exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('data-density', 'comfortable');
      current = locale;

      for (const width of [320, 360, 390, 480]) {
        await page.setViewportSize({ width, height: 844 });
        for (const name of ['MacBook Pro', 'Mac mini']) {
          await selectHostFilter(page, name, to.filter);
          const trigger = hostTrigger(page);
          await expect(trigger.locator('.mh-host-trigger-name')).toHaveText(name);
          await expect(trigger.locator('.host-os-icon')).toBeVisible();
          await expect(mobileViewTrigger(page)).toHaveAccessibleName(to.view);
          const geometry = await trigger.evaluate(node => {
            const bar = node.closest('.mh-titlebar')!;
            const title = bar.querySelector<HTMLElement>('.mh-view-trigger-name')!;
            const host = node.querySelector<HTMLElement>('.mh-host-trigger-name')!;
            const heading = bar.querySelector<HTMLElement>('h1')!;
            const headingStyle = getComputedStyle(heading);
            const titleStyle = getComputedStyle(title);
            const box = host.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(host);
            const ink = text.getBoundingClientRect();
            return {
              matchesHeading: titleStyle.fontSize === headingStyle.fontSize && titleStyle.fontWeight === headingStyle.fontWeight &&
                titleStyle.lineHeight === headingStyle.lineHeight && Math.abs(title.getBoundingClientRect().left - heading.getBoundingClientRect().left) < 0.5,
              titleClipped: title.scrollWidth > title.clientWidth + 1,
              hostClipped: ink.width > box.width + 1 || ink.width === 0,
              hostWidth: Math.round(box.width),
              textWidth: Math.round(ink.width),
              sameRow: Math.abs(title.getBoundingClientRect().top - box.top) < 10,
              overflow: bar.scrollWidth > bar.clientWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1,
            };
          });
          measurements.push({ locale, width, name, ...geometry });
          expect(geometry, `${locale} ${width}px ${name}`).toMatchObject({ matchesHeading: true, titleClipped: false, hostClipped: false, sameRow: true, overflow: false });
          await expect(trigger).toHaveAccessibleName(name);
        }
        if (width === 320) await home(page).locator('.mh-header').screenshot({ path: info.outputPath(`${locale}-320-comfortable.png`), animations: 'disabled' });
      }
    }
  } finally {
    await info.attach('host-title-widths', { contentType: 'application/json', body: JSON.stringify(measurements, null, 2) });
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Bot view isolates identical IDs across Hosts and restores folds after filtering and history', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-bot-view-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    for (const [hub, name] of [[a, 'First'], [b, 'Second']] as const) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('shared','Writer','fixture',1)");
      const chat = await hub.store.createConversation('owner', ['shared'], name, 'same');
      await hub.store.publishBotMessage('shared', { conversationId: chat.id, blocks: [{ type: 'text', text: name }], status: 'complete' });
    }
    await page.setViewportSize({ width: 344, height: 780 });
    await pairHost(page, a, 'Host A');
    await pairHost(page, b, 'Host B', true);
    await selectMobileView(page, 'Bot', 'tap');
    const groups = home(page).locator('.mh-bot-group');
    const first = groups.filter({ hasText: 'Host A' });
    const second = groups.filter({ hasText: 'Host B' });
    await expect(groups).toHaveCount(2);
    await first.locator('.mh-bot-toggle').tap();
    await expect(first.locator('.mh-row')).toHaveCount(0);
    await expect(first.locator('.mh-inline-unread')).toHaveText('1');
    await expect(second.locator('.mh-row-title')).toHaveText('Second');
    await home(page).getByRole('button', { name: '未读', exact: true }).tap();
    await expect(first.locator('.mh-row-title')).toHaveText('First');
    await home(page).getByRole('button', { name: '全部', exact: true }).tap();
    await expect(first.locator('.mh-row')).toHaveCount(0);
    await selectHostFilter(page, 'Host B');
    await expect(groups).toHaveCount(1);
    await expect(groups.locator('.host-source-badge')).toHaveCount(0);
    await expect(groups.locator('.mh-row-title')).toHaveText('Second');
    await selectHostFilter(page, '全部主机');
    await selectMobileView(page, '历史');
    await expect(home(page).locator('.mh-recent-list .mh-row')).toHaveCount(2);
    expect(await back(page)).toBe(true);
    await expect(mobileViewTrigger(page)).toHaveAccessibleName('Bot');
    await expect(first.locator('.mh-bot-toggle')).toHaveAttribute('aria-expanded', 'false');
    await second.locator('.mh-row').tap();
    await expect(page.getByRole('heading', { name: 'Second', exact: true, level: 1 })).toBeVisible();
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('cold inbox shows cached rows while both probes wait and accepts updates independently', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-cold-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  try {
    for (const [hub, id] of [[a, 'alpha'], [b, 'bravo'], [a, 'stopped']] as const) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?, 'fixture',?)", [id, id, id === 'stopped' ? 0 : 1]);
      await hub.store.createConversation('owner', [id], id + '-cached', id + '-first');
    }
    await pairHost(page, a, 'Alpha', false, true);
    await expect(home(page).getByText('alpha-cached', { exact: true })).toBeVisible();
    await pairHost(page, b, 'Bravo', true, true);
    const inbox = home(page);
    await expect(inbox.getByText('bravo-cached', { exact: true })).toBeVisible();
    await expect(inbox.getByText('stopped-cached', { exact: true })).toHaveCount(0);
    const workspace = page.locator('.host-workspace:not([hidden])');
    const selected = await workspace.getAttribute('data-active-host');
    const held = new Set<string>();
    for (const [hub, gate] of [[a, first], [b, second]] as const) {
      await page.route(hub.url + '/health', async route => {
        held.add(hub.url);
        await gate.promise;
        await route.continue().catch(() => {});
      });
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => held.size).toBe(2);
    await expect(inbox.getByText('alpha-cached', { exact: true })).toBeVisible({ timeout: 3000 });
    await expect(inbox.getByText('bravo-cached', { exact: true })).toBeVisible();
    await expect(inbox.getByText('stopped-cached', { exact: true })).toHaveCount(0);
    await expect(workspace).toHaveAttribute('data-active-host', selected!);
    await expect(inbox.locator('.mh-connection-notice')).toBeVisible();
    await expect(inbox.locator('.mh-presence')).toHaveCount(0);
    await inbox.getByRole('button', { name: '新建', exact: true }).tap();
    await inbox.getByRole('menuitem', { name: '新建对话', exact: true }).tap();
    const creation = page.getByRole('dialog', { name: '新建对话', exact: true });
    await expect(creation.getByRole('status')).toHaveText('正在连接主机…');
    await expect(creation.getByText('先创建一个 Bot，之后就能快速开对话和群组。', { exact: true })).toHaveCount(0);
    await expect(creation.getByRole('button', { name: '新建 Bot', exact: true })).toHaveCount(0);
    await expect(creation.getByRole('button', { name: '创建对话', exact: true })).toBeDisabled();
    await creation.getByRole('button', { name: '返回', exact: true }).tap();
    await a.store.createConversation('owner', ['alpha'], 'alpha-new', 'alpha-later');
    await b.store.createConversation('owner', ['bravo'], 'bravo-new', 'bravo-later');
    first.resolve();
    await expect(inbox.getByText('alpha-new', { exact: true })).toBeVisible();
    await expect(inbox.getByText('bravo-new', { exact: true })).toHaveCount(0);
    await expect(inbox.getByText('bravo-cached', { exact: true })).toBeVisible();
    second.resolve();
    await expect(inbox.getByText('bravo-new', { exact: true })).toBeVisible();
    await expect(inbox.getByText('stopped-cached', { exact: true })).toHaveCount(0);
    await expect(inbox.locator('.mh-connection-notice')).toHaveCount(0);
    await expect(workspace).toHaveAttribute('data-active-host', selected!);
  } finally {
    first.resolve(); second.resolve();
    await page.close(); await b.close(); await a.close();
    await rm(root, { recursive: true, force: true });
  }
});
