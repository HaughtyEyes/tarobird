import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, symlink, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DesktopFiles } from '../files.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'tarobot-save-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, '用户 选择.md'), calls = [];
  const port = new DesktopFiles({}, { dialog: { showSaveDialog: async () => ({ filePath: file, canceled: false }) }, shell: { openPath: async value => { calls.push(value); return ''; }, showItemInFolder: value => calls.push(value) } }, { mark: async () => {} });
  return { root, file, port, calls, call: (name, args) => port.request(name, args, () => true) };
}
test('an incomplete save preserves the existing destination and rejects a false receipt', async t => {
  const f = await fixture(t); await writeFile(f.file, 'old');
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: 5 });
  await f.call('desktop_save_write', { token, data: Buffer.from('abc').toString('base64') });
  await assert.rejects(f.call('desktop_save_commit', { token }), /incomplete/);
  assert.equal(await readFile(f.file, 'utf8'), 'old'); assert.deepEqual(await readdir(f.root), ['用户 选择.md']);
});
test('only a completed user-selected file can be opened or revealed; edits keep it, links and non-files revoke it', async t => {
  const f = await fixture(t), bytes = '真实保存的内容';
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: Buffer.byteLength(bytes) });
  await f.call('desktop_save_write', { token, data: Buffer.from(bytes).toString('base64') });
  const receipt = await f.call('desktop_save_commit', { token });
  assert.equal(receipt.path, f.file); assert.equal(await readFile(f.file, 'utf8'), bytes);
  await f.call('open_saved_file', { path: f.file }); assert.deepEqual(f.calls, [f.file]);
  await assert.rejects(f.call('open_saved_file', { path: path.join(f.root, 'unknown') }), /not_granted/);
  // Edited in another App (Tauri's path-based scope allowed this too).
  await writeFile(f.file, 'edited afterwards');
  await f.call('reveal_saved_file', { path: f.file }); assert.deepEqual(f.calls, [f.file, f.file]);
  await rm(f.file); await writeFile(path.join(f.root, 'elsewhere'), 'x'); await symlink(path.join(f.root, 'elsewhere'), f.file);
  await assert.rejects(f.call('reveal_saved_file', { path: f.file }), /not_granted/);
  await assert.rejects(f.call('open_saved_file', { path: f.file }), /not_granted/);
  await rm(f.file); await mkdir(f.file);
  await assert.rejects(f.call('open_saved_file', { path: f.file }), /not_granted/);
  assert.deepEqual(f.calls, [f.file, f.file]);
});
test('destination replacement and symlinks cannot widen the save grant', async t => {
  const f = await fixture(t); await writeFile(f.file, 'old');
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: 0 });
  await writeFile(f.file, 'concurrent edit');
  await assert.rejects(f.call('desktop_save_commit', { token }), /destination_changed/);
  assert.equal(await readFile(f.file, 'utf8'), 'concurrent edit');
  await rm(f.file); await symlink(path.join(f.root, 'not-granted'), f.file);
  await assert.rejects(f.call('desktop_save_begin', { name: 'test.md', size: 0 }), /not_granted/);
});

test('workspace selection uses one system directory chooser without granting access to saved files', async t => {
  const f = await fixture(t);
  const folder = path.join(f.root, '项目 A');
  await mkdir(folder);
  const options = [];
  f.port.dialog.showOpenDialog = async (parent, args) => {
    assert.equal(parent, f.port.window);
    options.push(args);
    return { canceled: false, filePaths: [folder] };
  };
  await assert.rejects(f.call('desktop_pick_workspace', { defaultPath: folder }), /invalid_desktop_file_args/);
  assert.equal(await f.call('desktop_pick_workspace', {}), folder);
  assert.deepEqual(options, [{ properties: process.platform === 'darwin' ? ['openDirectory', 'createDirectory'] : ['openDirectory'] }]);
  await assert.rejects(f.call('open_saved_file', { path: folder }), /not_granted/);
  f.port.dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [folder] });
  assert.equal(await f.call('desktop_pick_workspace', {}), null);
  f.port.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['relative'] });
  await assert.rejects(f.call('desktop_pick_workspace', {}), /invalid_workspace_folder/);
});

test('workspace chooser discards a retired result and always releases the shared dialog lock', async t => {
  const f = await fixture(t);
  let active = true, finish;
  f.port.dialog.showOpenDialog = () => new Promise(resolve => { finish = resolve; });
  const pending = f.port.request('desktop_pick_workspace', {}, () => active);
  await assert.rejects(f.call('desktop_pick_workspace', {}), /busy/);
  await assert.rejects(f.call('desktop_save_begin', { name: 'draft.md', size: 0 }), /busy/);
  active = false;
  finish({ canceled: false, filePaths: [f.root] });
  await assert.rejects(pending, /native_document_retired/);
  f.port.dialog.showOpenDialog = async () => { throw new Error('dialog_failed'); };
  await assert.rejects(f.call('desktop_pick_workspace', {}), /dialog_failed/);
  f.port.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f.root] });
  assert.equal(await f.call('desktop_pick_workspace', {}), f.root);
});

test('the Windows workspace dialog keeps drive roots, spaces, non-Latin names and network shares intact', async () => {
  for (const folder of ['D:\\', 'D:\\Projects\\开发 空间', '\\\\server\\share\\工作目录']) {
    const dialog = { showOpenDialog: async (_window, options) => {
      assert.deepEqual(options, { properties: ['openDirectory'] });
      return { canceled: false, filePaths: [folder] };
    } };
    const files = new DesktopFiles({}, { dialog }, { platform: 'win32' });
    assert.equal(await files.request('desktop_pick_workspace', {}, () => true), folder);
  }
});

test('a file appearing after the dialog blocks commit with a name conflict and keeps the new occupant', async t => {
  const f = await fixture(t);
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: 3 });
  await f.call('desktop_save_write', { token, data: Buffer.from('new').toString('base64') });
  await writeFile(f.file, 'other download');
  await assert.rejects(f.call('desktop_save_commit', { token }), { message: 'saved_file_name_conflict' });
  assert.equal(await readFile(f.file, 'utf8'), 'other download');
  assert.deepEqual(await readdir(f.root), [path.basename(f.file)]);
});

test('a directory with the selected name is a conflict and does not create a temporary file', async t => {
  const f = await fixture(t);
  await mkdir(f.file);
  await assert.rejects(f.call('desktop_save_begin', { name: 'test.md', size: 1 }), { message: 'saved_file_name_conflict' });
  assert.deepEqual(await readdir(f.root), [path.basename(f.file)]);
});

test('cancel preserves the old file and an accepted replacement commits only the new bytes', async t => {
  const f = await fixture(t);
  await writeFile(f.file, 'previous, longer content');
  let canceled = true;
  f.port.dialog.showSaveDialog = async (_window, options) => {
    assert.ok(options.properties.includes('showOverwriteConfirmation'));
    return { filePath: f.file, canceled };
  };
  const begin = () => f.call('desktop_save_begin', { name: 'test.md', size: 3 });
  assert.equal(await begin(), null);
  assert.equal(await readFile(f.file, 'utf8'), 'previous, longer content');
  canceled = false;
  const { token } = await begin();
  await f.call('desktop_save_write', { token, data: Buffer.from('new').toString('base64') });
  assert.equal(await readFile(f.file, 'utf8'), 'previous, longer content');
  assert.equal((await f.call('desktop_save_commit', { token })).size, 3);
  assert.equal(await readFile(f.file, 'utf8'), 'new');
});

test('native save failures distinguish disk capacity, open files and permissions without returning local paths', async t => {
  const f = await fixture(t);
  await writeFile(f.file, 'unchanged');
  for (const [code, expected] of [['ENOSPC', 'saved_file_no_space'], ['EDQUOT', 'saved_file_no_space'],
    ['EBUSY', 'saved_file_in_use'], ['EACCES', 'saved_file_permission'], ['EROFS', 'saved_file_permission']]) {
    f.port.mark = async file => { throw Object.assign(new Error(file), { code }); };
    await assert.rejects(f.call('desktop_save_begin', { name: 'test.md', size: 3 }), { message: expected });
    assert.equal(await readFile(f.file, 'utf8'), 'unchanged');
    assert.deepEqual(await readdir(f.root), [path.basename(f.file)]);
  }
});

for (const existing of [false, true]) test(`concurrent saves to the same ${existing ? 'existing' : 'new'} file give a single success across windows`, async t => {
  const f = await fixture(t);
  if (existing) await writeFile(f.file, 'old');
  const other = new DesktopFiles({}, { dialog: f.port.dialog, shell: {} }, { mark: async () => {} });
  const start = async (port, text) => {
    const call = (command, args) => port.request(command, args, () => true);
    const save = await call('desktop_save_begin', { name: 'test.md', size: Buffer.byteLength(text) });
    await call('desktop_save_write', { ...save, data: Buffer.from(text).toString('base64') });
    return () => call('desktop_save_commit', save);
  };
  const commits = [];
  for (let i = 0; i < 8; i++) commits.push(await start(i % 2 ? other : f.port, 'data-' + i));
  const results = await Promise.allSettled(commits.map(commit => commit()));
  const winner = results.findIndex(r => r.status === 'fulfilled');
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results) if (r.status === 'rejected') {
    assert.equal(r.reason.message, existing ? 'saved_file_destination_changed' : 'saved_file_name_conflict');
  }
  assert.equal(await readFile(f.file, 'utf8'), 'data-' + winner);
  assert.deepEqual(await readdir(f.root), [path.basename(f.file)]);
  const next = await start(other, 'confirmed');
  await next();
  assert.equal(await readFile(f.file, 'utf8'), 'confirmed');
});
