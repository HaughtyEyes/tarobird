import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NATIVE_PLUGIN_FORMAT, PLUGIN_APPEARANCE, PLUGIN_HOST_READY, PLUGIN_HOST_REPLY, PLUGIN_HOST_REQUEST, validateViewRequest } from '../contract.mjs';
import { NATIVE_PLUGIN_PURPOSE, NativePluginStore, nativePluginManifest, parseNativePackage, readNativePackage } from '../native-plugin-package.mjs';
import { NativePlugins, pluginAppearance } from '../native-plugins.mjs';
import { testMinisignKey } from './fixtures/minisign.mjs';

const key = testMinisignKey(), target = { platform: 'darwin', arch: 'arm64', appVersion: '1.12.2' };
const id = 'tarobird.fixture';
const program = `
const calls = globalThis.__nativePluginCalls ??= [];
exports.createPlugin = (electron, context) => {
  calls.push(['create', context.version, context]);
  return {
    open: () => { calls.push(['open', context.version]); },
    setAppearance: value => { calls.push(['appearance', value.theme]); },
    isBusy: () => globalThis.__nativePluginBusy === true,
    prepareQuit: async () => ({ allowQuit: globalThis.__nativePluginUnsaved !== true }),
    cancelQuit: () => { calls.push(['cancelQuit']); },
    dispose: async () => { calls.push(['dispose', context.version]); },
  };
};`;
const calls = globalThis.__nativePluginCalls ??= [];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function bundle({ version = '1.0.0', files = { 'main.cjs': program, 'ui/index.html': '<!doctype html>', 'bin/helper': '#!/bin/sh\n' }, comment = `purpose:${NATIVE_PLUGIN_PURPOSE}`,
  signer = key, change = value => value, content = value => value } = {}) {
  const manifest = change({ format: 1, id, version, apiVersion: 1, minAppVersion: '1.12.0', platform: 'darwin', arch: 'arm64',
    name: { zh: '测试插件', en: 'Fixture' }, description: { zh: '测试', en: 'Test' }, permissions: ['microphone', 'conversations'], entry: 'main.cjs',
    files: Object.entries(files).map(([name, text]) => ({ path: name, sha256: sha(text), size: Buffer.byteLength(text), ...(name === 'bin/helper' ? { executable: true } : {}) })) });
  const manifestJson = JSON.stringify(manifest);
  return Buffer.from(JSON.stringify({ format: NATIVE_PLUGIN_FORMAT, schemaVersion: 1, manifestJson, signature: signer.sign(Buffer.from(manifestJson), comment),
    files: content(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, Buffer.from(text).toString('base64')]))) }));
}
async function temporary(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'native-plugin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('verification works without BLAKE2 in the crypto library, as in Electron', t => {
  const packed = bundle(), original = crypto.createHash;
  t.after(() => { crypto.createHash = original; syncBuiltinESMExports(); });
  crypto.createHash = (name, ...rest) => { if (/blake/i.test(name)) throw new Error('Digest method not supported'); return original(name, ...rest); };
  syncBuiltinESMExports();
  assert.equal(parseNativePackage(packed, key.publicKey).manifest.id, id);
});

test('a package needs the App key, the native-plugin purpose and unchanged files', () => {
  assert.equal(parseNativePackage(bundle(), key.publicKey).manifest.id, id);
  for (const [options, code] of [
    [{ signer: testMinisignKey() }, 'native_plugin_untrusted'],
    [{ comment: 'purpose:tarobird-local-plugin-v1' }, 'native_plugin_untrusted'],
    [{ content: files => ({ ...files, 'main.cjs': Buffer.from(program.replace('open', 'nope')).toString('base64') }) }, 'native_plugin_modified'],
    [{ content: files => ({ ...files, 'extra.cjs': '' }) }, 'native_plugin_invalid'],
    [{ content: ({ 'bin/helper': _helper, ...files }) => files }, 'native_plugin_invalid'],
    [{ change: value => ({ ...value, apiVersion: 2 }) }, 'native_plugin_app_outdated'],
    [{ change: value => ({ ...value, unknown: true }) }, 'native_plugin_invalid'],
  ]) assert.throws(() => parseNativePackage(bundle(options), key.publicKey), { message: code });
  assert.throws(() => parseNativePackage(bundle(), undefined), { message: 'native_plugin_verifier_unavailable' });
  assert.throws(() => parseNativePackage(Buffer.from('<!doctype html>'), key.publicKey), { message: 'native_plugin_invalid' });
});

test('signed paths cannot leave the plugin folder or collide on another file system', () => {
  const { manifest } = parseNativePackage(bundle(), key.publicKey);
  const accepts = names => nativePluginManifest.safeParse({ ...manifest, files: ['main.cjs', ...names].map(name => ({ ...manifest.files[0], path: name })) }).success;
  assert.equal(accepts(['ui/app.js', 'ui/app.css']), true);
  for (const name of ['../main.cjs', '/etc/x', 'ui//x', 'ui/../x', 'ui\\x', 'C:/x', '.hidden', 'ui/.x', 'con', 'ui/NUL.txt', 'x.', 'a b', '']) assert.equal(accepts([name]), false, name);
  assert.equal(accepts(['MAIN.cjs']), false);
  assert.equal(accepts(['ui', 'ui/x']), false);
});

test('install, update, repair and removal keep one verified release and the plugin data', async t => {
  const root = await temporary(t), store = new NativePluginStore(root, { ...target, publicKey: key.publicKey });
  const parse = options => parseNativePackage(bundle(options), key.publicKey);
  assert.equal((await store.install(parse())).action, 'install');
  const first = await store.verify(id);
  if (process.platform !== 'win32') {
    assert.equal((await stat(path.join(first.root, 'bin/helper'))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(first.root, 'main.cjs'))).mode & 0o777, 0o600);
  }
  await mkdir(store.dataDirectory(id)); await writeFile(path.join(store.dataDirectory(id), 'record.json'), 'kept');
  await store.setEnabled(id, false);
  assert.deepEqual(await store.plan(parse({ version: '1.10.0' })), { action: 'update', from: '1.0.0', enabled: false });
  await store.install(parse({ version: '1.10.0' }));
  assert.equal((await store.inspect(id)).enabled, false, 'an update does not turn a plugin back on');
  assert.equal((await readdir(path.join(root, id, 'releases'))).length, 1);
  await assert.rejects(store.install(parse({ version: '1.9.0' })), { message: 'native_plugin_older_version' });
  await assert.rejects(store.install(parse({ version: '1.10.0', files: { 'main.cjs': program + '//' } })), { message: 'native_plugin_version_conflict' });
  await writeFile(path.join((await store.inspect(id)).root, 'main.cjs'), 'changed');
  await assert.rejects(store.verify(id), { message: 'native_plugin_modified' });
  assert.equal((await store.install(parse({ version: '1.10.0' }))).action, 'repair');
  await store.verify(id);
  await store.remove(id);
  assert.deepEqual(await store.list(), []);
  assert.equal(await readFile(path.join(root, id, 'data/record.json'), 'utf8'), 'kept');
});

test('nothing changed, added or forged on disk is loaded', async t => {
  const root = await temporary(t), store = new NativePluginStore(root, { ...target, publicKey: key.publicKey });
  const reinstall = async () => { await store.remove(id); await store.install(parseNativePackage(bundle(), key.publicKey)); return (await store.inspect(id)).root; };
  for (const tamper of [
    files => writeFile(path.join(files, 'ui/index.html'), '<!doctype htmx>'),
    files => writeFile(path.join(files, 'added.cjs'), ''),
    files => rm(path.join(files, 'bin/helper')),
    async files => { const file = path.join(files, '../manifest.json'); await writeFile(file, (await readFile(file, 'utf8')).replace('"microphone",', '')); },
    async files => { await writeFile(path.join(files, '../signature.txt'), testMinisignKey().sign(await readFile(path.join(files, '../manifest.json')), `purpose:${NATIVE_PLUGIN_PURPOSE}`)); },
  ]) {
    await tamper(await reinstall());
    await assert.rejects(store.load(id), error => ['native_plugin_modified', 'native_plugin_untrusted'].includes(error.message));
  }
  await reinstall();
  await writeFile(path.join(root, id, 'state.json'), JSON.stringify({ release: '../../../elsewhere', enabled: true }));
  await assert.rejects(store.load(id), { message: 'native_plugin_modified' });
  assert.deepEqual(await store.list(), [{ id, enabled: false, problem: 'native_plugin_modified' }]);
});

test('another platform or a too old App is refused before anything is written', async t => {
  const root = await temporary(t), parsed = parseNativePackage(bundle(), key.publicKey);
  for (const [change, code] of [[{ arch: 'x64' }, 'native_plugin_wrong_platform'], [{ platform: 'win32' }, 'native_plugin_wrong_platform'], [{ appVersion: '1.11.9' }, 'native_plugin_app_outdated']]) {
    await assert.rejects(new NativePluginStore(root, { ...target, publicKey: key.publicKey, ...change }).install(parsed), { message: code });
  }
  assert.deepEqual(await readdir(root), []);
});

function app({ answer = 1 } = {}) {
  const dialogs = [], sent = [], frame = { origin: 'tarobot://app', url: 'tarobot://app/index.html' };
  const contents = Object.assign(new EventEmitter(), { id: 7, mainFrame: frame, isDestroyed: () => false, isLoadingMainFrame: () => false, send: (...args) => sent.push(args) });
  const window = { webContents: contents, isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {} };
  const electron = { app: { getLocale: () => 'zh-CN' }, ipcMain: new EventEmitter(), BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [window] },
    dialog: { showMessageBox: async (...args) => { dialogs.push(args.at(-1)); return { response: electron.answer }; } }, answer };
  return { electron, window, contents, dialogs, sent, event: { sender: contents, senderFrame: frame } };
}
async function plugins(t, fixture = app(), options = {}) {
  const root = await temporary(t);
  let changes = 0;
  const manager = new NativePlugins(fixture.electron, { root: path.join(root, 'plugins'), publicKey: key.publicKey, ...target, owned: contents => contents.id === 7,
    nodeExecutable: '/host/node', changed: () => { changes++; }, ...options });
  t.after(() => manager.dispose());
  await manager.start();
  const file = async (name, bytes) => { const target = path.join(root, name); await writeFile(target, bytes); return target; };
  calls.length = 0; globalThis.__nativePluginBusy = false; globalThis.__nativePluginUnsaved = false;
  return { manager, file, root, get changes() { return changes; } };
}

test('main asks the person, then the page can only open what was installed', async t => {
  const fixture = app({ answer: 0 }), { manager, file } = await plugins(t, fixture), first = await file('first.tarobird-plugin', bundle());
  assert.deepEqual(await manager.install(fixture.window, first), { installed: false });
  assert.deepEqual(manager.snapshot().plugins, []);
  assert.match(fixture.dialogs[0].message, /安装「测试插件」1\.0\.0/);
  assert.match(fixture.dialogs[0].detail, /不受网页插件的隔离限制[\s\S]*麦克风[\s\S]*会话/);
  await assert.rejects(manager.open(id), { message: 'native_plugin_missing' });
  fixture.electron.answer = 1;
  await assert.rejects(manager.install(fixture.window, first, () => false), { message: 'native_document_retired' });
  assert.deepEqual(await manager.install(fixture.window, first), { installed: true, id, action: 'install' });
  assert.equal(fixture.sent.at(-1)[1].name, 'native-plugins');
  fixture.electron.ipcMain.emit(PLUGIN_APPEARANCE, fixture.event, { theme: 'dark', palette: 'mono', tokens: { bg: '#111', unknown: 'x' } });
  await manager.open(id); await manager.open(id);
  const [[, , context], ...rest] = calls;
  assert.deepEqual(rest, [['open', '1.0.0'], ['open', '1.0.0']]);
  assert.equal(context.origin, `tarobird-plugin://${id}`); assert.equal(context.nodeExecutable, '/host/node');
  assert.deepEqual(context.appearance, { theme: 'dark', palette: 'mono', tokens: { bg: '#111' } });
  await access(context.dataDirectory);
  assert.deepEqual(manager.menu().map(item => item.label), ['测试插件']);
  await manager.setEnabled(id, false);
  assert.deepEqual(manager.menu(), []);
  await assert.rejects(manager.open(id), { message: 'native_plugin_disabled' });
});

test('an update replaces a running plugin only when it has nothing in progress', async t => {
  const fixture = app(), { manager, file } = await plugins(t, fixture);
  await manager.install(fixture.window, await file('a', bundle()));
  await manager.open(id);
  const next = await file('b', bundle({ version: '1.1.0' }));
  globalThis.__nativePluginBusy = true;
  await assert.rejects(manager.install(fixture.window, next), { message: 'native_plugin_busy' });
  await assert.rejects(manager.remove(fixture.window, id), { message: 'native_plugin_busy' });
  await assert.rejects(manager.setEnabled(id, false), { message: 'native_plugin_busy' });
  assert.equal(manager.snapshot().plugins[0].version, '1.0.0');
  globalThis.__nativePluginBusy = false;
  await manager.install(fixture.window, next);
  assert.match(fixture.dialogs.at(-1).message, /从 1\.0\.0 更新到 1\.1\.0/);
  await manager.open(id);
  assert.deepEqual(calls.filter(([name]) => name !== 'create'), [['open', '1.0.0'], ['dispose', '1.0.0'], ['open', '1.1.0']]);
  assert.deepEqual(await manager.remove(fixture.window, id), { removed: true });
  assert.deepEqual(manager.snapshot().plugins, []);
});

test('a changed file stops the plugin, shows as damaged and is repaired by reinstalling', async t => {
  const fixture = app(), { manager, file, root } = await plugins(t, fixture), first = await file('a', bundle());
  await manager.install(fixture.window, first);
  const releases = path.join(root, 'plugins', id, 'releases'), [release] = await readdir(releases);
  await writeFile(path.join(releases, release, 'files/main.cjs'), 'throw new Error("must not run")');
  await manager.openFromMenu(id);
  assert.match(fixture.dialogs.at(-1).detail, /损坏或被修改/);
  assert.deepEqual(calls, []);
  assert.equal(manager.snapshot().plugins[0].problem, 'native_plugin_modified');
  await manager.install(fixture.window, first);
  assert.equal(manager.snapshot().plugins[0].problem, undefined);
  await manager.open(id);
  assert.equal(calls.at(-1)[0], 'open');
});

test('unsaved plugin work keeps the App open and a cancelled quit lets the plugin continue', async t => {
  const fixture = app(), { manager, file } = await plugins(t, fixture);
  await manager.install(fixture.window, await file('a', bundle()));
  assert.equal(await manager.prepareQuit(), true); manager.cancelQuit();
  await manager.open(id);
  globalThis.__nativePluginUnsaved = true;
  assert.equal(await manager.prepareQuit(), false);
  assert.equal(calls.at(-1)[0], 'cancelQuit');
  globalThis.__nativePluginUnsaved = false;
  assert.equal(await manager.prepareQuit(), true);
  await assert.rejects(manager.open(id), { message: 'native_plugin_quitting' });
  manager.cancelQuit();
  await manager.open(id);
});

test('a build without the public key installs and loads nothing', async t => {
  const fixture = app(), { manager, file } = await plugins(t, fixture, { publicKey: undefined });
  assert.deepEqual(manager.snapshot(), { supported: false, plugins: [] });
  await assert.rejects(manager.install(fixture.window, await file('a', bundle())), { message: 'native_plugin_verifier_unavailable' });
});

test('chat requests go to the ready App page and only its answer counts', async t => {
  const fixture = app(), { manager } = await plugins(t, fixture), { electron, contents, event, sent } = fixture;
  const plugin = { id, name: '测试插件' };
  assert.deepEqual(await manager.conversations.request(plugin, 'inspect'), { ok: false, code: 'host_unavailable' });
  electron.ipcMain.emit(PLUGIN_HOST_READY, { ...event, senderFrame: { ...event.senderFrame, url: 'https://example.com/' } }, true);
  assert.deepEqual(await manager.conversations.request(plugin, 'inspect'), { ok: false, code: 'host_unavailable' });
  electron.ipcMain.emit(PLUGIN_HOST_READY, event, true);
  assert.deepEqual(await manager.conversations.request(plugin, 'execute'), { ok: false, code: 'invalid_operation' });
  const answered = manager.conversations.request(plugin, 'inspect', { id: 'forged', kind: 'open', plugin: 'forged', binding: 1 });
  const [channel, request] = sent.at(-1);
  assert.equal(channel, PLUGIN_HOST_REQUEST);
  assert.notEqual(request.id, 'forged'); assert.equal(request.kind, 'inspect'); assert.deepEqual(request.plugin, plugin);
  electron.ipcMain.emit(PLUGIN_HOST_REPLY, { sender: contents, senderFrame: {} }, request.id, { ok: true, result: 'forged' });
  electron.ipcMain.emit(PLUGIN_HOST_REPLY, event, request.id, { ok: true, result: 'real' });
  assert.deepEqual(await answered, { ok: true, result: 'real' });
  const uncertain = manager.conversations.request(plugin, 'dispatch'); contents.emit('did-navigate');
  assert.deepEqual(await uncertain, { ok: false, code: 'unknown' }, 'a message that may have been sent is not reported as unsent');
  assert.equal(contents.listenerCount('render-process-gone'), 0);
});

test('only known theme values reach a plugin', () => {
  assert.equal(pluginAppearance({ theme: 'system', palette: 'mono', tokens: { bg: '#fff' } }), undefined);
  assert.equal(pluginAppearance({ theme: 'light', palette: '../x', tokens: { bg: '#fff' } }), undefined);
  assert.deepEqual(pluginAppearance({ theme: 'light', palette: 'mono', tokens: { bg: '#fff', text: 1, other: 'x' } }), { theme: 'light', palette: 'mono', tokens: { bg: '#fff' } });
});

test('native plugin commands belong to the App page only', () => {
  for (const command of ['native_plugin_install', 'native_plugins_read', 'native_plugin_open', 'native_plugin_enable', 'native_plugin_remove']) {
    assert.throws(() => validateViewRequest({ command, args: {} }), /native_controller_required/);
  }
});

test('the pack script output installs, and refuses a directory changed after signing', async t => {
  const root = await temporary(t), source = path.join(root, 'plugin'), script = fileURLToPath(new URL('../../../scripts/pack-native-plugin.mjs', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, ['--import', 'tsx', script, ...args], { cwd: fileURLToPath(new URL('../../..', import.meta.url)) });
  await mkdir(path.join(source, 'ui'), { recursive: true });
  await writeFile(path.join(source, 'main.cjs'), program); await writeFile(path.join(source, 'ui/index.html'), 'page'); await writeFile(path.join(source, 'helper'), 'x');
  await chmod(path.join(source, 'helper'), 0o755);
  const { format: _format, files: _files, ...info } = JSON.parse(parseNativePackage(bundle(), key.publicKey).manifestJson);
  const at = name => path.join(root, name);
  await writeFile(at('info.json'), JSON.stringify({ ...info, executables: ['helper'] })); await writeFile(at('key.pub'), key.publicKey);
  await run('manifest', '--source', source, '--info', at('info.json'), '--out', at('manifest.json'));
  await writeFile(at('manifest.sig'), key.sign(await readFile(at('manifest.json')), `purpose:${NATIVE_PLUGIN_PURPOSE}`));
  const pack = out => run('pack', '--source', source, '--manifest', at('manifest.json'), '--signature', at('manifest.sig'), '--pubkey-file', at('key.pub'), '--out', at(out));
  await pack('ok.tarobird-plugin');
  const packed = await readFile(at('ok.tarobird-plugin'), 'utf8');
  assert.ok(packed.startsWith('{"format":"tarobird-native-plugin"'), 'the page recognizes a native package by its first field');
  const { manifest } = await readNativePackage(at('ok.tarobird-plugin'), key.publicKey);
  assert.deepEqual(manifest.files.filter(file => file.executable).map(file => file.path), ['helper']);
  await writeFile(path.join(source, 'main.cjs'), program + ' ');
  await assert.rejects(pack('changed.tarobird-plugin'), /native_plugin_modified/);
});
