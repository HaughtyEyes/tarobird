import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { blake2b } from '@noble/hashes/blake2.js';
import { verifyMinisignSignature } from '../../src/hub/minisign.ts';
import { NATIVE_PLUGIN_FORMAT } from './contract.mjs';

/** Signed native plugins: a package is code that runs as this App, so the
 * publisher's signature is required at install and again before every load.
 * This file has no Electron import; the pack script and tests share it. */
export const NATIVE_PLUGIN_PURPOSE = 'tarobird-native-plugin-v1';
export const NATIVE_PLUGIN_API = 1;
export const NATIVE_PLUGIN_PERMISSIONS = Object.freeze(['microphone', 'system-audio', 'conversations', 'network', 'local-programs']);
export const MAX_NATIVE_PACKAGE_BYTES = 96 * 1024 * 1024;
const MAX_CONTENT_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;

const semver = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const words = limit => z.string().trim().min(1).max(limit).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u);
const localized = limit => z.object({ zh: words(limit), en: words(limit), ja: words(limit).optional() }).strict();
const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const relativeFile = z.string().max(200).refine(value => value.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part)
  && !part.endsWith('.') && !reserved.test(part)), 'invalid_path');
export const nativePluginId = z.string().max(80).regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/);
export const nativePluginManifest = z.object({
  format: z.literal(1), id: nativePluginId, version: z.string().regex(semver),
  apiVersion: z.number().int().positive(), minAppVersion: z.string().regex(semver),
  platform: z.enum(['darwin', 'win32', 'linux']), arch: z.enum(['arm64', 'x64']),
  name: localized(60), description: localized(300),
  permissions: z.array(z.enum(NATIVE_PLUGIN_PERMISSIONS)).max(NATIVE_PLUGIN_PERMISSIONS.length)
    .refine(values => new Set(values).size === values.length, 'duplicate_permission'),
  entry: relativeFile.refine(value => value.endsWith('.cjs'), 'entry_must_be_cjs'),
  files: z.array(z.object({ path: relativeFile, sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().nonnegative().max(MAX_CONTENT_BYTES),
    executable: z.literal(true).optional() }).strict()).min(1).max(500),
}).strict().superRefine((value, context) => {
  // Case-insensitive file systems must not merge two signed entries.
  const names = value.files.map(file => file.path.toLowerCase());
  const directories = new Set(names.flatMap(name => name.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))));
  if (new Set(names).size !== names.length || names.some(name => directories.has(name))) context.addIssue({ code: 'custom', message: 'conflicting_files' });
  if (!value.files.some(file => file.path === value.entry)) context.addIssue({ code: 'custom', message: 'entry_missing' });
  if (value.files.reduce((total, file) => total + file.size, 0) > MAX_CONTENT_BYTES) context.addIssue({ code: 'custom', message: 'content_too_large' });
});
const envelope = z.object({
  format: z.literal(NATIVE_PLUGIN_FORMAT), schemaVersion: z.literal(1),
  manifestJson: z.string().max(MAX_MANIFEST_BYTES), signature: z.string().max(8192), files: z.record(z.string(), z.string()),
}).strict();
const stateSchema = z.object({ release: z.string().regex(/^\d+\.\d+\.\d+-[a-f0-9]{16}$/), enabled: z.boolean() }).strict();

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function compareVersions(a, b) {
  const left = semver.exec(a), right = semver.exec(b);
  if (!left || !right) throw new Error('native_plugin_invalid');
  for (let index = 1; index <= 3; index++) if (left[index] !== right[index]) return Number(left[index]) - Number(right[index]);
  return 0;
}

/** The signature covers the exact manifest bytes; the manifest pins each file. */
export function verifyNativeManifest(manifestJson, signature, publicKey) {
  if (!publicKey) throw new Error('native_plugin_verifier_unavailable');
  try {
    verifyMinisignSignature({ data: Buffer.from(manifestJson, 'utf8'), encodedSignature: signature, encodedPublicKey: publicKey,
      requiredTrustedFields: { purpose: NATIVE_PLUGIN_PURPOSE }, blake2b512: data => blake2b(data) });
  } catch { throw new Error('native_plugin_untrusted'); }
  let value;
  try { value = JSON.parse(manifestJson); } catch { throw new Error('native_plugin_invalid'); }
  // A newer signed format is genuine but unknown here; ask for an App update.
  if (Number.isInteger(value?.format) && value.format > 1 || Number.isInteger(value?.apiVersion) && value.apiVersion > NATIVE_PLUGIN_API) throw new Error('native_plugin_app_outdated');
  const parsed = nativePluginManifest.safeParse(value);
  if (!parsed.success) throw new Error('native_plugin_invalid');
  return parsed.data;
}

export function assertNativeCompatible(manifest, { platform, arch, appVersion }) {
  if (manifest.platform !== platform || manifest.arch !== arch) throw new Error('native_plugin_wrong_platform');
  if (compareVersions(/^\d+\.\d+\.\d+/.exec(appVersion)?.[0] ?? '0.0.0', manifest.minAppVersion) < 0) throw new Error('native_plugin_app_outdated');
}

export async function readNativePackage(file, publicKey) {
  let bytes;
  try {
    const handle = await open(file, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('native_plugin_invalid');
      if (info.size > MAX_NATIVE_PACKAGE_BYTES) throw new Error('native_plugin_too_large');
      bytes = await handle.readFile();
    } finally { await handle.close(); }
  } catch (error) { throw error.message?.startsWith('native_plugin_') ? error : new Error('native_plugin_unreadable'); }
  return parseNativePackage(bytes, publicKey);
}

export function parseNativePackage(bytes, publicKey) {
  let parsed;
  try { parsed = envelope.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
  catch { throw new Error('native_plugin_invalid'); }
  const manifest = verifyNativeManifest(parsed.manifestJson, parsed.signature, publicKey);
  if (Object.keys(parsed.files).length !== manifest.files.length) throw new Error('native_plugin_invalid');
  const files = new Map(manifest.files.map(entry => {
    const content = Buffer.from(Object.hasOwn(parsed.files, entry.path) ? parsed.files[entry.path] : '', 'base64');
    if (content.length !== entry.size || sha256(content) !== entry.sha256) throw new Error('native_plugin_modified');
    return [entry.path, content];
  }));
  return { manifest, manifestJson: parsed.manifestJson, signature: parsed.signature, files };
}

const exists = async target => lstat(target).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
async function listFiles(root, prefix = '') {
  const found = [];
  for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await listFiles(root, name));
    else if (entry.isFile()) found.push(name);
    else throw new Error('native_plugin_modified');
  }
  return found;
}

/** On disk: `<root>/<id>/state.json`, `<id>/releases/<version>-<hash>/{manifest.json,signature.txt,files/}`
 * and `<id>/data`, which belongs to the plugin and survives update and removal. */
export class NativePluginStore {
  constructor(root, { publicKey, platform = process.platform, arch = process.arch, appVersion }) {
    this.root = root; this.publicKey = publicKey; this.target = { platform, arch, appVersion };
  }
  directory(id) { return path.join(this.root, nativePluginId.parse(id)); }
  dataDirectory(id) { return path.join(this.directory(id), 'data'); }

  async #state(id) {
    try { return stateSchema.parse(JSON.parse(await readFile(path.join(this.directory(id), 'state.json'), 'utf8'))); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw new Error('native_plugin_modified'); }
  }
  async #writeState(id, value) {
    const target = path.join(this.directory(id), 'state.json'), staged = `${target}.${process.pid}.tmp`;
    await writeFile(staged, JSON.stringify(stateSchema.parse(value)), { mode: 0o600 });
    await rename(staged, target);
  }

  /** The signed manifest without hashing its files, for lists and menus. */
  async inspect(id) {
    const state = await this.#state(id);
    if (!state) return undefined;
    const release = path.join(this.directory(id), 'releases', state.release);
    const [manifestJson, signature] = await Promise.all(['manifest.json', 'signature.txt'].map(name => readFile(path.join(release, name), 'utf8')))
      .catch(() => { throw new Error('native_plugin_modified'); });
    const manifest = verifyNativeManifest(manifestJson, signature, this.publicKey);
    if (manifest.id !== id || `${manifest.version}-${sha256(manifestJson).slice(0, 16)}` !== state.release) throw new Error('native_plugin_modified');
    return { manifest, enabled: state.enabled, root: path.join(release, 'files'), digest: sha256(manifestJson) };
  }

  async list() {
    let names;
    try { names = await readdir(this.root); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const items = await Promise.all(names.filter(name => nativePluginId.safeParse(name).success).sort().map(async id => {
      try {
        const item = await this.inspect(id);
        if (!item) return undefined;
        try { assertNativeCompatible(item.manifest, this.target); } catch (error) { return { id, ...item, problem: error.message }; }
        return { id, ...item };
      } catch (error) { return { id, enabled: false, problem: error.message.startsWith('native_plugin_') ? error.message : 'native_plugin_modified' }; }
    }));
    return items.filter(Boolean);
  }

  /** Refuse downgrades and a different build under an installed version. */
  async plan({ manifest, manifestJson }) {
    assertNativeCompatible(manifest, this.target);
    const current = await this.inspect(manifest.id).catch(() => undefined);
    if (!current) return { action: 'install' };
    const order = compareVersions(manifest.version, current.manifest.version);
    if (order < 0) throw new Error('native_plugin_older_version');
    if (order === 0 && current.digest !== sha256(manifestJson)) throw new Error('native_plugin_version_conflict');
    return { action: order === 0 ? 'repair' : 'update', from: current.manifest.version, enabled: current.enabled };
  }

  async install(bundle) {
    const { manifest, manifestJson, signature, files } = bundle;
    const plan = await this.plan(bundle);
    const releases = path.join(this.directory(manifest.id), 'releases');
    const release = `${manifest.version}-${sha256(manifestJson).slice(0, 16)}`;
    await mkdir(releases, { recursive: true, mode: 0o700 });
    const staged = await mkdtemp(path.join(releases, '.staged-'));
    try {
      for (const entry of manifest.files) {
        const target = path.join(staged, 'files', ...entry.path.split('/'));
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, files.get(entry.path), { flag: 'wx', mode: 0o600 });
        if (entry.executable) await chmod(target, 0o700);
      }
      await writeFile(path.join(staged, 'manifest.json'), manifestJson, { mode: 0o600 });
      await writeFile(path.join(staged, 'signature.txt'), signature, { mode: 0o600 });
      const target = path.join(releases, release);
      // Repair keeps the damaged copy until the verified one is in place.
      const old = await exists(target) ? `${staged}.old` : undefined;
      if (old) await rename(target, old);
      try { await rename(staged, target); }
      catch (error) { if (old) await rename(old, target).catch(() => {}); throw error; }
      await this.#writeState(manifest.id, { release, enabled: plan.enabled ?? true });
    } catch (error) { await rm(staged, { recursive: true, force: true }).catch(() => {}); throw error; }
    // A leftover release is harmless: only state.json selects what runs.
    for (const name of await readdir(releases).catch(() => [])) {
      if (name !== release) await rm(path.join(releases, name), { recursive: true, force: true }).catch(() => {});
    }
    return { manifest, ...plan };
  }

  async setEnabled(id, enabled) {
    const state = await this.#state(id);
    if (!state) throw new Error('native_plugin_missing');
    if (state.enabled !== enabled) await this.#writeState(id, { ...state, enabled });
  }

  /** Removes the program. The plugin's own data stays for a later install. */
  async remove(id) {
    const directory = this.directory(id);
    await rm(path.join(directory, 'state.json'), { force: true });
    await rm(path.join(directory, 'releases'), { recursive: true, force: true });
    if (!(await readdir(directory).catch(() => ['?'])).length) await rm(directory, { recursive: true, force: true });
  }

  /** Every signed file must be present and unchanged, with nothing added. */
  async verify(id) {
    const item = await this.inspect(id);
    if (!item) throw new Error('native_plugin_missing');
    assertNativeCompatible(item.manifest, this.target);
    const present = await listFiles(item.root).catch(() => { throw new Error('native_plugin_modified'); });
    if (present.length !== item.manifest.files.length) throw new Error('native_plugin_modified');
    await Promise.all(item.manifest.files.map(async entry => {
      const content = await readFile(path.join(item.root, ...entry.path.split('/'))).catch(() => undefined);
      if (!content || content.length !== entry.size || sha256(content) !== entry.sha256) throw new Error('native_plugin_modified');
    }));
    return item;
  }

  async load(id) {
    const item = await this.verify(id);
    const entry = path.join(item.root, ...item.manifest.entry.split('/'));
    const { createPlugin } = createRequire(entry)(entry);
    if (typeof createPlugin !== 'function') throw new Error('native_plugin_invalid');
    return { ...item, createPlugin };
  }
}
