// Disposable documentation Hub only: bootstrap its fixture owner, then use
// the same bounded invitation and visible import flow as the current App.
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { deviceProof } from '../dist/src/hub/auth.js';
import { anyReadmeLabel } from './readme-appearance.mjs';

const owners = new WeakMap();
export async function prepareReadmePairing(page, hub) {
  let owner = owners.get(hub);
  if (!owner) {
    const keys = generateKeyPairSync('ed25519');
    owner = { deviceId: 'readme_fixture_owner', privateKey: keys.privateKey };
    const { code } = await hub.auth.pair({ deviceId: owner.deviceId, name: 'Documentation fixture', platform: 'web', publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }, '127.0.0.1');
    await hub.auth.approve(code, 'local-owner');
    owners.set(hub, owner);
  }
  const nonce = randomBytes(32).toString('base64url'), connection = randomBytes(16).toString('hex');
  const challenge = await hub.auth.challenge(connection, owner.deviceId, nonce, '127.0.0.1');
  const { token } = await hub.auth.authenticate(connection, sign(null, deviceProof(owner.deviceId, challenge.nonce, nonce), owner.privateKey).toString('base64'));
  const invitation = await hub.auth.issuePairingInvite(await hub.auth.authorize(token, '127.0.0.1'), { requestId: randomBytes(32).toString('base64url') });
  const data = { v: 1, kind: 'connect', hubPublicKey: hub.auth.publicKey, routes: [{ name: 'Direct', url: hub.url }] };
  const link = `tarocub://pair?data=${encodeURIComponent(JSON.stringify(data))}&invite=${invitation.invite}`;
  await page.getByRole('button', { name: anyReadmeLabel('粘贴连接信息') }).click();
  await page.getByLabel(anyReadmeLabel('配对信息')).fill(link);
  await page.getByRole('button', { name: anyReadmeLabel('使用配对信息') }).click();
  await page.getByRole('dialog', { name: anyReadmeLabel('粘贴配对信息') }).waitFor({ state: 'hidden' });
}

// Pair the page through the App's visible flow. Before saved preferences load
// the App follows the browser or OS language, so labels match any README locale.
export async function pairReadmeDevice(page, hub) {
  await page.getByRole('button', { name: anyReadmeLabel('配对此设备') }).click();
  await hub.auth.approve(await page.getByLabel(anyReadmeLabel('配对码')).innerText(), 'local-owner');
  await page.getByLabel(anyReadmeLabel('配对码')).waitFor({ state: 'hidden' });
}

// 1.11 desktop: the settings window replaces the old workspace menu entries for
// plugins and network, so open its real pages the way a user does.
export async function openReadmeSettings(page, section) {
  const navigation = page.locator('.settings-navigation').filter({ visible: true });
  if (!await navigation.count()) await page.locator('.sidebar-footer [data-settings-entry="settings"]').filter({ visible: true }).click();
  await navigation.locator(`[data-section="${section}"]`).click();
}
export async function connectAnotherReadmeHost(page) {
  await openReadmeSettings(page, 'network');
  await page.locator('.network-settings-option').filter({ has: page.getByText(anyReadmeLabel('此设备的连接')) }).filter({ visible: true }).click();
  await page.getByRole('dialog', { name: anyReadmeLabel('此设备的连接') }).getByRole('button', { name: anyReadmeLabel('连接另一台主机') }).click();
}
