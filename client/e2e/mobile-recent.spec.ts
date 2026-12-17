import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { ConversationPins } from '../../src/hub/conversation-pins.js';
import { HOST_PROFILE_KEY } from '../../src/hub/host-profile.js';
import { HubServer } from '../../src/hub/server.js';
import { mobileViewTrigger, openMobileSearch, openMobileViewMenu, selectMobileView } from './fixtures/mobile.js';
import { preparePairing } from './fixtures/pairing-invite.js';

test.use({ serviceWorkers: 'block', hasTouch: true });

const home = (page: Page) => page.locator('.host-workspace:not([hidden]) .mobile-home');
const nav = (page: Page) => home(page).getByRole('navigation', { name: '主导航' });
const back = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('tarocub-native-back', { cancelable: true })));

async function markRead(hub: HubServer, conversationId: string) {
  const row = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [conversationId]);
  if (row?.seq) await hub.store.markRead('owner', conversationId, row.seq);
}

async function pairHost(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run(
    'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) {
    await nav(page).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: '设备与网络', exact: true }).click();
    await page.getByRole('dialog', { name: '设备与网络', exact: true }).getByRole('button', { name: /^此设备连接另一台主机/ }).click();
  } else {
    await page.goto(hub.url);
  }
  await page.getByLabel('主机名称', { exact: true }).fill(name);
  await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
  await expect(home(page)).toBeVisible();
  if (add) await nav(page).getByRole('button', { name: /^消息/ }).click();
}

test('phone 历史 view lists every Host\'s conversations newest first, ignoring pins and folders, and returns to Chats (#862)', async ({ page }, info) => {
  test.setTimeout(150_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-recent-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1)");
    const oldest = await a.store.createConversation('owner', ['alpha'], '周报整理', 'a_old');
    const middle = await b.store.createConversation('owner', ['gamma'], '部署检查', 'b_mid');
    const newest = await a.store.createConversation('owner', ['alpha'], '合同条款核对', 'a_new');
    // The normal list shows 部署检查 pinned on top and 周报整理 inside a folder; 历史 ignores both.
    await new ConversationPins(b.store.db).change('owner', { type: 'set', scope: 'global', conversationId: middle.id, pinned: true, revision: 0 });
    await new ConversationFolders(a.store.db).change('owner', { type: 'create', id: 'f-weekly', name: '周报', conversationId: oldest.id, revision: 0 });
    await a.store.publishBotMessage('alpha', { conversationId: oldest.id, blocks: [{ type: 'text', text: '周报好了' }], status: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 30));
    await b.store.publishBotMessage('gamma', { conversationId: middle.id, blocks: [{ type: 'text', text: '部署完成' }], status: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 30));
    await a.store.publishBotMessage('alpha', { conversationId: newest.id, blocks: [{ type: 'text', text: '条款核对完' }], status: 'complete' });

    await page.setViewportSize({ width: 390, height: 844 });
    await pairHost(page, a, 'macmini');
    await pairHost(page, b, 'studio-b', true);

    const viewTrigger = mobileViewTrigger(page);
    const recentList = () => home(page).locator('.mh-recent-list');
    const titles = () => recentList().locator('.mh-row-title');
    const backToList = async () => {
      await expect(viewTrigger).toHaveAccessibleName('会话');
      await expect(recentList()).toHaveCount(0);
      await expect(viewTrigger).toHaveAttribute('aria-expanded', 'false');
    };

    await backToList();
    await expect(viewTrigger).toHaveAttribute('aria-haspopup', 'menu');
    await expect(home(page).locator('.mh-overview-trigger, .mh-recent-trigger')).toHaveCount(0);
    const triggerBox = (await viewTrigger.boundingBox())!;
    expect(triggerBox.width).toBeGreaterThanOrEqual(44);
    expect(triggerBox.height).toBeGreaterThanOrEqual(44);
    await expect(home(page).locator('.folder-heading', { hasText: '周报' })).toBeVisible();
    await home(page).locator('.mh-titlebar').screenshot({ path: info.outputPath('recent-header-zh.png'), animations: 'disabled' });
    await home(page).screenshot({ path: info.outputPath('messages-list-zh.png'), animations: 'disabled' });

    const views = await openMobileViewMenu(page);
    await expect(views.getByRole('menuitemradio')).toHaveText(['会话', 'Bot', '历史', '全览']);
    await expect(views.getByRole('menuitemradio', { checked: true })).toHaveAccessibleName('会话');
    const historyItem = views.getByRole('menuitemradio', { name: '历史', exact: true });
    const historyBox = (await historyItem.boundingBox())!;
    expect(historyBox.width).toBeGreaterThanOrEqual(44);
    expect(historyBox.height).toBeGreaterThanOrEqual(44);
    await historyItem.click();
    await expect(views).toHaveCount(0);
    await expect(viewTrigger).toHaveAccessibleName('历史');
    await expect(titles()).toHaveText(['合同条款核对', '部署检查', '周报整理']);
    const sources = recentList().locator('.host-source-badge');
    await expect(sources).toHaveText(['macmini', 'studio-b', 'macmini']);
    await expect(sources.locator('svg')).toHaveCount(0);
    await expect(sources.nth(1)).toHaveAttribute('aria-label', '运行于 studio-b');
    await expect(home(page).locator('.folder-heading')).toHaveCount(0);
    await home(page).screenshot({ path: info.outputPath('recent-list-zh.png'), animations: 'disabled' });

    // A newer reply on the folder chat moves it to the top.
    await a.store.publishBotMessage('alpha', { conversationId: oldest.id, blocks: [{ type: 'text', text: '周报又改了一版' }], status: 'complete' });
    await expect(titles()).toHaveText(['周报整理', '合同条款核对', '部署检查']);

    // Filters and search narrow it.
    await markRead(a, newest.id);
    await home(page).getByRole('button', { name: /^未读/ }).click();
    await expect(titles()).toHaveText(['周报整理', '部署检查']);
    await home(page).getByRole('button', { name: '全部', exact: true }).click();
    await expect(titles()).toHaveText(['周报整理', '合同条款核对', '部署检查']);
    await openMobileSearch(page);
    await home(page).getByLabel('查找会话或 Bot', { exact: true }).fill('部署');
    await expect(titles()).toHaveText(['部署检查']);
    await expect(viewTrigger).toHaveAccessibleName('历史');
    await home(page).getByRole('button', { name: '关闭搜索', exact: true }).click();
    await expect(titles()).toHaveCount(3);

    // Opening a chat and coming back keeps 历史.
    const workspace = page.locator('.host-workspace:not([hidden])');
    await titles().filter({ hasText: '部署检查' }).click();
    await expect(workspace.getByRole('heading', { name: '部署检查', exact: true })).toBeVisible();
    await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(viewTrigger).toHaveAccessibleName('历史');
    await expect(titles()).toHaveCount(3);

    // Back arrow, system Back, 会话 in the view menu and the 消息 tab all return to the normal list.
    await home(page).getByRole('button', { name: '返回消息列表', exact: true }).click();
    await backToList();
    await selectMobileView(page, '历史');
    expect(await back(page)).toBe(true);
    await backToList();
    await selectMobileView(page, '历史');
    await selectMobileView(page, '会话');
    await backToList();
    await selectMobileView(page, '历史');
    await nav(page).getByRole('button', { name: /^消息/ }).click();
    await backToList();

    // 全览 and 历史 replace each other.
    await selectMobileView(page, '历史');
    await selectMobileView(page, '全览');
    await expect(recentList()).toHaveCount(0);
    await expect(home(page).locator('.conversation-overview.is-mobile')).toBeVisible();
    await openMobileViewMenu(page);
    await expect(views.getByRole('menuitemradio', { checked: true })).toHaveAccessibleName('全览');
    await expect(historyItem).toHaveAttribute('aria-checked', 'false');
    await historyItem.click();
    await expect(viewTrigger).toHaveAccessibleName('历史');
    await expect(home(page).locator('.conversation-overview')).toHaveCount(0);
    await home(page).getByRole('button', { name: '返回消息列表', exact: true }).click();
    await backToList();

    // English.
    await nav(page).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: /^通用/ }).click();
    await page.locator('#language').selectOption('en');
    await page.getByRole('button', { name: 'Back to settings categories', exact: true }).click();
    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await home(page).getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: /^Message/ }).click();
    await expect(viewTrigger).toHaveAccessibleName('Chats');
    await home(page).locator('.mh-titlebar').screenshot({ path: info.outputPath('recent-header-en.png'), animations: 'disabled' });
    await openMobileViewMenu(page);
    await expect(views.getByRole('menuitemradio')).toHaveText(['Chats', 'Bot', 'History', 'Overview']);
    await views.getByRole('menuitemradio', { name: 'History', exact: true }).click();
    await expect(viewTrigger).toHaveAccessibleName('History');
    await expect(home(page).locator('.mh-recent-list .mh-row-title')).toHaveText(['周报整理', '合同条款核对', '部署检查']);
    await home(page).screenshot({ path: info.outputPath('recent-list-en.png'), animations: 'disabled' });
  } finally {
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('phone Chats and History reset long lists when shared filters change and restore positions on navigation', async ({ page }) => {
  test.setTimeout(150_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-recent-scroll-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    for (const hub of [a, b]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Sample Bot','fixture',1)");
    }
    for (let index = 0; index < 36; index++) {
      const chat = await a.store.createConversation('owner', ['alpha'], `Sample Thread ${index}`, `sample-${index}`);
      await a.store.publishBotMessage('alpha', { conversationId: chat.id, blocks: [{ type: 'text', text: 'Sample reply' }], status: 'complete' });
      if (index % 3 === 0) await markRead(a, chat.id);
    }
    await b.store.createConversation('owner', ['alpha'], 'Other Thread', 'other-thread');

    await page.setViewportSize({ width: 390, height: 844 });
    await pairHost(page, a, 'Fixture Alpha');
    await pairHost(page, b, 'Fixture Bravo', true);

    const rows = home(page).locator('.mh-row');
    const body = home(page).locator('.mh-body');
    const scrollTop = () => body.evaluate(node => node.scrollTop);
    const scrollTo = async (top: number) => {
      await body.evaluate((node, value) => {
        node.scrollTop = value;
        node.dispatchEvent(new Event('scroll'));
      }, top);
      await expect.poll(scrollTop).toBe(top);
    };
    const expectResultsAtTop = async (count: number) => {
      await expect(rows).toHaveCount(count);
      await expect.poll(scrollTop).toBe(0);
      await expect(rows.first()).toBeInViewport();
    };

    await expect(rows).toHaveCount(37);
    await scrollTo(440);
    await selectMobileView(page, '历史');
    await expectResultsAtTop(37);
    const title = 'Sample Thread 18';
    const row = rows.filter({ has: page.getByText(title, { exact: true }) });
    await row.scrollIntoViewIfNeeded();
    const recentPosition = await scrollTop();
    expect(recentPosition).toBeGreaterThan(400);
    await scrollTo(recentPosition);
    await row.click();
    const workspace = page.locator('.host-workspace:not([hidden])');
    await expect(workspace.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(home(page)).toHaveAttribute('data-recent', 'true');
    await expect.poll(scrollTop).toBe(recentPosition);
    await expect(row).toBeInViewport();
    await selectMobileView(page, '会话');
    await expect.poll(scrollTop).toBe(440);
    await selectMobileView(page, '历史');
    await expect.poll(scrollTop).toBe(recentPosition);

    await scrollTo(600);
    await home(page).getByRole('button', { name: '未读', exact: true }).click();
    await expectResultsAtTop(24);
    await selectMobileView(page, '会话');
    await expectResultsAtTop(24);
    await home(page).getByRole('button', { name: '全部', exact: true }).click();
    await expectResultsAtTop(37);

    await scrollTo(440);
    await selectMobileView(page, '历史');
    await scrollTo(600);
    await openMobileSearch(page);
    await home(page).getByLabel('查找会话或 Bot', { exact: true }).fill('Sample Thread');
    await expectResultsAtTop(36);
    await selectMobileView(page, '会话');
    await expectResultsAtTop(36);
    await scrollTo(600);
    await home(page).getByRole('button', { name: '关闭搜索', exact: true }).click();
    await expectResultsAtTop(37);

    await scrollTo(440);
    await selectMobileView(page, '历史');
    await scrollTo(600);
    const hostTrigger = home(page).getByRole('button', { name: '全部主机', exact: true });
    await hostTrigger.click();
    await home(page).getByRole('menu', { name: '筛选运行主机', exact: true }).getByRole('menuitemradio', { name: 'Fixture Alpha', exact: true }).click();
    await expect(mobileViewTrigger(page)).toHaveAccessibleName('历史');
    await expect(home(page).locator('.mh-host-trigger')).toHaveAccessibleName('Fixture Alpha');
    await expectResultsAtTop(36);
    await selectMobileView(page, '会话');
    await expectResultsAtTop(36);
  } finally {
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});
