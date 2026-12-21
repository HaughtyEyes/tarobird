import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseIndex } from './release-index.mjs';

const repo = 'cloveric/tarobird';
const root = 'https://api.github.com/repos/' + repo + '/releases/';
const commit = 'a'.repeat(40);
const hash = data => createHash('sha256').update(data).digest('hex');
async function fixture(t, { android = '2.0.0', draft = false, badTarget = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'index-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'tarobird-2.0.0.tgz');
  await writeFile(cli, 'host');
  const store = new Map();
  let next = 100;
  function release(id, tag_name) {
    const r = { id, url: root + id, tag_name, target_commitish: commit, draft, prerelease: false, assets: [] };
    store.set(String(id), r);
    return r;
  }
  function asset(r, name, text) {
    const data = Buffer.from(text);
    const id = next++;
    const a = { id, name, url: root + 'assets/' + id, digest: 'sha256:' + hash(data), size: data.length, state: 'uploaded',
      browser_download_url: 'https://github.com/' + repo + '/releases/download/' + r.tag_name + '/' + name };
    r.assets.push(a);
    store.set('assets/' + id, data);
    return a;
  }
  function close(r) { asset(r, 'SHA256SUMS', r.assets.map(a => a.digest.slice(7) + '  ' + a.name + '\n').join('')); }
  for (const [id, key, file, target] of [[1, 'macos', 'TaroBird.app.tar.gz', 'darwin-aarch64'],
    [2, 'windows', 'TaroBird_2.0.0_x64-setup.exe', 'windows-x86_64']]) {
    const r = release(id, key + '-tarobot-v2.0.0');
    if (key === 'macos') asset(r, 'TaroBird_2.0.0_aarch64.dmg', 'manual');
    const url = asset(r, file, 'binary').url;
    asset(r, file + '.sig', 'signed');
    asset(r, key + '-tarobot-latest.json', JSON.stringify({ version: '2.0.0', platforms: {
      [target]: { url: badTarget ? root + 'assets/12345' : url, signature: 'signed' },
    } }));
    close(r);
  }
  const phone = release(3, 'android-tarobot-v' + android);
  if (android !== '2.0.0') Object.assign(phone, { draft: false, target_commitish: 'b'.repeat(40) });
  asset(phone, 'TaroBird_' + android + '_android.apk', 'apk');
  close(phone);
  const options = { cli, version: '2.0.0', commit, macos: 1, windows: 2, android: 3, 'android-version': android };
  const output = path.join(dir, 'canonical');
  const read = async key => store.get(key);
  const stage = () => releaseIndex({ ...options, output }, read);
  const verify = () => releaseIndex({ ...options, verify: 4 }, read);
  async function publish() {
    const body = await stage();
    assert.deepEqual((await readdir(output)).sort(), ['SHA256SUMS', path.basename(cli)]);
    const r = release(4, 'v2.0.0');
    r.body = body;
    for (const file of await readdir(output)) asset(r, file, await readFile(path.join(output, file)));
    store.set('latest', r);
    return r;
  }
  return { stage, verify, publish, store, output };
}

test('renders direct platform links and verifies a two-asset canonical index', async t => {
  const f = await fixture(t);
  const r = await f.publish();
  assert.equal(await f.verify(), r.body);
  for (const channel of ['macos', 'windows', 'android']) assert.ok(r.body.includes('/download/' + channel + '-tarobot-v2.0.0/'));
  assert.ok(r.body.includes('/download/v2.0.0/tarobird-2.0.0.tgz'));
  assert.equal((await readFile(path.join(f.output, 'SHA256SUMS'), 'utf8')).trim().split('\n').length, 9);
  f.store.set('latest', { id: 1 });
  await assert.rejects(f.verify(), /latest/);
  r.assets.push(f.store.get('1').assets[0]);
  await assert.rejects(f.verify(), /inventory/);
});

test('keeps the previous stable APK and its actual version during a desktop-only draft', async t => {
  const f = await fixture(t, { android: '1.9.9', draft: true });
  const r = await f.publish();
  assert.ok((await f.verify()).includes('/android-tarobot-v1.9.9/TaroBird_1.9.9_android.apk'));
  r.body = r.body.replace('android-tarobot-v1.9.9', 'v2.0.0');
  await assert.rejects(f.verify(), /stale/);
  f.store.get('3').prerelease = true;
  await assert.rejects(f.stage(), /Wrong release/);
});

test('rejects copied updater metadata pointing to a different asset even if checksums agree', async t => {
  await assert.rejects((await fixture(t, { badTarget: true })).stage(), /update target/);
});
test('rejects wrong sources, mixed stages, missing files and stale digests', async t => {
  const { stage, store } = await fixture(t);
  const win = store.get('2');
  win.target_commitish = 'c'.repeat(40);
  await assert.rejects(stage(), /source/);
  win.target_commitish = commit;
  win.prerelease = true;
  await assert.rejects(stage(), /visibility/);
  win.prerelease = false;
  const apk = store.get('3').assets;
  const file = apk.shift();
  await assert.rejects(stage(), /inventory/);
  apk.push(file);
  file.digest = 'sha256:' + hash('stale');
  await assert.rejects(stage(), /checksums/);
});
