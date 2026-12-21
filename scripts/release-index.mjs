import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { desktopUpdatePlatform } from '../client/scripts/desktop-update-platform.mjs';
import { releaseArtifactNames } from './release-artifact-names.mjs';

const repository = 'cloveric/tarobird';
const api = 'repos/' + repository + '/releases/';
const web = 'https://github.com/' + repository;
const digest = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
const run = promisify(execFile);
async function github(endpoint, binary = false) {
  const extra = binary ? ['-H', 'Accept: application/octet-stream'] : [];
  const { stdout } = await run('gh', ['api', api + endpoint, '--method', 'GET', ...extra],
    { encoding: 'buffer', maxBuffer: 1024 * 1024 });
  return binary ? stdout : JSON.parse(stdout);
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}

// Read by numeric receipt ID. Draft tags are not unique. Never send a URL
// supplied by a release body or a downloaded manifest to the GitHub CLI.
async function inventory(read, id, tag, commit, names) {
  check(/^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id)), 'Expected a numeric release ID for ' + tag);
  const release = await read(String(id));
  check(release.id === Number(id) && release.tag_name === tag &&
    release.url === 'https://api.github.com/' + api + id &&
    (commit ? release.target_commitish === commit : !release.draft && !release.prerelease) &&
    typeof release.draft === 'boolean' && typeof release.prerelease === 'boolean', 'Wrong release or source for ' + tag);
  const files = new Map(release.assets.map(a => [a.name, a]));
  check(release.assets.length === names.length && files.size === names.length &&
    new Set(release.assets.map(a => a.id)).size === names.length, 'Unexpected upload inventory for ' + tag);
  for (const name of names) {
    const a = files.get(name);
    check(a?.state === 'uploaded' && Number.isSafeInteger(a.id) && a.id > 0 &&
      Number.isSafeInteger(a.size) && a.size > 0 && /^sha256:[a-f0-9]{64}$/.test(a.digest) &&
      a.url === 'https://api.github.com/' + api + 'assets/' + a.id &&
      (release.draft || a.browser_download_url === web + '/releases/download/' + tag + '/' + name), 'Missing or invalid asset ' + name);
  }
  const small = async name => {
    const a = files.get(name);
    check(a.size <= 256 * 1024, 'Oversized metadata ' + name);
    const data = await read('assets/' + a.id, true);
    check(data.length === a.size && digest(data) === a.digest, 'Metadata mismatch for ' + name);
    return data.toString('utf8');
  };
  return { release, files, small };
}

function sumLine(a) { return a.digest.slice(7) + '  ' + a.name; }

async function platform(read, id, key, version, commit) {
  const names = releaseArtifactNames(version);
  const desktop = key !== 'android' && desktopUpdatePlatform(key);
  const tag = (desktop ? desktop.prefix : 'android-tarobot-v') + version;
  const expected = [names[key]];
  const update = key === 'macos' ? names.macosUpdate : names.windows;
  if (desktop) {
    if (key === 'macos') expected.push(update);
    expected.push(update + '.sig', desktop.manifest);
  }
  const { files, release, small } = await inventory(read, id, tag, commit, [...expected, 'SHA256SUMS']);
  const entries = expected.map(name => files.get(name));
  const sums = (await small('SHA256SUMS')).trimEnd().split(/\r?\n/);
  check(sums.length === entries.length && entries.every(a => sums.includes(sumLine(a))), 'Bad platform checksums for ' + tag);
  if (desktop) {
    const [json, sig] = await Promise.all([small(desktop.manifest), small(update + '.sig')]);
    const manifest = JSON.parse(json);
    const entry = manifest.platforms?.[desktop.target];
    check(manifest.version === version && entry?.url === files.get(update).url &&
      sig.trim() && entry.signature === sig, 'Wrong update target or signature for ' + tag);
  }
  return { release, entries, link: web + '/releases/download/' + tag + '/' + names[key] };
}

// Build the canonical upload set from already verified platform receipts.
// This helper cannot publish, edit or delete a release.
export async function releaseIndex(options, read = github) {
  const { version, commit, cli, output, verify, 'android-version': androidVersion = version } = options;
  const names = releaseArtifactNames(version);
  releaseArtifactNames(androidVersion);
  check(/^[a-f0-9]{40}$/.test(commit) && typeof version === 'string', 'Expected the frozen commit and version');
  check(version.localeCompare(androidVersion, 'en', { numeric: true }) >= 0, 'Unexpected future Android version');
  check(Boolean(output) !== Boolean(verify), 'Choose --output DIR or --verify CANONICAL_ID');
  check(path.basename(cli) === names.cli && (await lstat(cli)).isFile(), 'Expected the verified CLI archive ' + names.cli);
  const bytes = await readFile(cli);
  check(bytes.length, 'Empty CLI archive');
  const archive = { name: names.cli, size: bytes.length, digest: digest(bytes) };
  const [mac, win, android] = await Promise.all([
    platform(read, options.macos, 'macos', version, commit),
    platform(read, options.windows, 'windows', version, commit),
    platform(read, options.android, 'android', androidVersion, androidVersion === version ? commit : undefined),
  ]);
  const current = [mac, win, ...(androidVersion === version ? [android] : [])];
  check(current.every(item => item.release.draft === mac.release.draft &&
    (mac.release.draft || item.release.prerelease === mac.release.prerelease)), 'Mixed platform visibility');
  const tag = 'v' + version;
  const base = web + '/releases/download/' + tag + '/';
  const sums = [archive, ...mac.entries, ...win.entries, ...android.entries].map(sumLine).join('\n') + '\n';
  const notes = [
    '## Installation', '', '| Platform | Download |', '| --- | --- |',
    '| macOS ' + version + ', Apple silicon | [Disk image](' + mac.link + ') |',
    '| Windows ' + version + ', x64 | [Installer](' + win.link + ') |',
    '| Host and CLI ' + version + ' | [Standalone package](' + base + names.cli + ') |',
    '| Android ' + androidVersion + ' | [GitHub APK](' + android.link + ') |',
    '| Android on Google Play | [Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) |',
    '| iOS App Store (stable) | [App Store](https://apps.apple.com/app/tarobird/id6828071641) |',
    '| iOS TestFlight public beta | [TestFlight](https://testflight.apple.com/join/ByFWEfFW) |',
    '', '[Verify the downloads](' + base + 'SHA256SUMS) · [View the source](' + web + '/commit/' + commit + ')',
  ].join('\n');

  if (verify) {
    const { release, files, small } = await inventory(read, verify, tag, commit, [names.cli, 'SHA256SUMS']);
    check(mac.release.draft === release.draft &&
      (release.draft || mac.release.prerelease === release.prerelease), 'Mixed channel visibility');
    check(files.get(names.cli).digest === archive.digest && files.get(names.cli).size === bytes.length &&
      await small('SHA256SUMS') === sums, 'Canonical checksums or CLI differ');
    check(release.body.replaceAll('\r\n', '\n').includes(notes), 'Missing or stale installation index');
    if (!release.draft && !release.prerelease) check((await read('latest')).id === release.id, 'Wrong latest release');
  } else {
    await mkdir(output);
    await writeFile(path.join(output, names.cli), bytes, { flag: 'wx' });
    check(digest(await readFile(path.join(output, names.cli))) === archive.digest, 'CLI changed during staging');
    await writeFile(path.join(output, 'SHA256SUMS'), sums, { flag: 'wx' });
  }
  return notes;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const keys = ['macos', 'windows', 'android', 'android-version', 'version', 'commit', 'cli', 'output', 'verify'];
  const { values } = parseArgs({ options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) });
  console.log(await releaseIndex(values));
}
