import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";
import { isCredentialStylePath } from "../../runtime/credential-files.js";

/** The one folder a linked WeChat chat may use. Only text files directly in it
 * are readable, and results are only ever added as new files in one subfolder.
 * The model never supplies a path: it sees names and picks listed numbers. */
export const WEIXIN_RESULTS_DIR = "TaroBird 结果";
export const MATERIAL_FILE_BYTES = 200 * 1024;
export const MATERIAL_LIST_LIMIT = 200;
const SCAN_LIMIT = 5_000;
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".srt", ".vtt", ".yaml", ".yml"]);

export type FolderGrant = { path: string; dev: string; ino: string };
export type MaterialFile = { id: string; name: string; bytes: number };
export type MaterialErrorCode = "folder_not_allowed" | "folder_unavailable" | "folder_changed" | "too_large" | "not_text" | "unavailable" | "save_failed";
/** Never carries a path. */
export class MaterialError extends Error {
  constructor(readonly code: MaterialErrorCode) { super(code); this.name = "MaterialError"; }
}

const contains = (parent: string, child: string) => { const rel = path.relative(parent, child); return rel === "" || rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
/** Some file systems hand back another Unicode form of the same name. */
const isAt = async (target: string) => (await realpath(target).catch(() => "")).normalize() === target.normalize();
const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

function systemFolders(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") return [env.SystemRoot, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramData].filter((value): value is string => !!value);
  return ["/bin", "/sbin", "/usr", "/etc", "/private/etc", "/var/db", "/private/var/db", "/System", "/Library", "/Applications", "/boot", "/dev", "/proc", "/sys", "/root"];
}

/** Checks a folder chosen on this computer. Broad and private places are
 * refused whole, because everything in the folder can reach the model. */
export async function grantFolder(folder: string, options: { hostDir: string; home?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): Promise<FolderGrant> {
  if (!path.isAbsolute(folder) || folder.includes("\0")) throw new MaterialError("folder_not_allowed");
  let target: string, host: string, home: string;
  try {
    target = await realpath(folder);
    host = await realpath(options.hostDir);
    home = await realpath(options.home ?? os.homedir());
  } catch { throw new MaterialError("folder_unavailable"); }
  // Network shares and device paths have no stable identity to check later.
  if (path.parse(target).root === target || /^\\\\/.test(target)) throw new MaterialError("folder_not_allowed");
  if (contains(target, home) || contains(target, host) || contains(host, target)) throw new MaterialError("folder_not_allowed");
  if (systemFolders(options.platform ?? process.platform, options.env ?? process.env).some((item) => contains(item, target))) throw new MaterialError("folder_not_allowed");
  const names = path.relative(contains(home, target) ? home : path.parse(target).root, target).split(path.sep);
  // Application data under the home folder, apart from macOS cloud drives.
  const appData = contains(home, target) && ["library", "appdata"].includes(names[0]!.toLowerCase()) && !["Mobile Documents", "CloudStorage"].includes(names[1] ?? "");
  if (appData || names.some((name) => name.startsWith("."))) throw new MaterialError("folder_not_allowed");
  if (path.basename(target) === WEIXIN_RESULTS_DIR) throw new MaterialError("folder_not_allowed");
  return identify(target);
}

async function identify(target: string): Promise<FolderGrant> {
  const info = await lstat(target, { bigint: true }).catch(() => { throw new MaterialError("folder_unavailable"); });
  if (!info.isDirectory()) throw new MaterialError("folder_unavailable");
  return { path: target, dev: String(info.dev), ino: String(info.ino) };
}

/** The same folder as when it was authorized: not replaced, and not reached
 * through a link or a Windows junction added since. */
export async function verifyFolder(grant: FolderGrant): Promise<void> {
  const now = await identify(grant.path);
  if (now.dev !== grant.dev || now.ino !== grant.ino || !await isAt(grant.path)) throw new MaterialError("folder_changed");
}

/** Text files that by their whole name hold sign-ins, beside the shared list. */
const SECRET_NAME = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|client_secret.*|(?:service[-_ ]?account|credential|secret|token|password|passwd|recovery[-_ ]?code)s?|账号密码|密码|口令|密钥)$/iu;
function readableName(name: string): boolean {
  const extension = path.extname(name);
  return !name.startsWith(".") && name.length <= 255 && !/[\p{Cc}\p{Cf}]/u.test(name) && TEXT_EXTENSIONS.has(extension.toLowerCase())
    && !isCredentialStylePath(name) && !SECRET_NAME.test(path.basename(name, extension));
}

export async function listMaterials(grant: FolderGrant): Promise<MaterialFile[]> {
  await verifyFolder(grant);
  const entries = await readdir(grant.path, { withFileTypes: true }).catch(() => { throw new MaterialError("folder_unavailable"); });
  const names = entries.slice(0, SCAN_LIMIT).filter((entry) => entry.isFile() && readableName(entry.name)).map((entry) => entry.name);
  const files: Array<{ name: string; bytes: number; modified: number }> = [];
  for (const name of names) {
    const info = await lstat(path.join(grant.path, name)).catch(() => undefined);
    if (info?.isFile() && info.nlink <= 1) files.push({ name, bytes: info.size, modified: info.mtimeMs });
  }
  // The newest ones, when there are too many to list.
  return files.sort((a, b) => b.modified - a.modified).slice(0, MATERIAL_LIST_LIMIT).map(({ name, bytes }, index) => ({ id: `f${index + 1}`, name, bytes }));
}

function decodeText(bytes: Buffer): string {
  if (bytes.includes(0)) throw new MaterialError("not_text");
  // Older Chinese Windows text files are not UTF-8.
  for (const encoding of ["utf-8", "gb18030"]) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { /* try the next one */ }
  }
  throw new MaterialError("not_text");
}

/** Reads one listed file whole or not at all. The open handle must be the very
 * file that was checked: a symlink, junction, hard link or swapped file is refused. */
export async function readMaterial(grant: FolderGrant, name: string): Promise<string> {
  await verifyFolder(grant);
  if (path.basename(name) !== name || !readableName(name)) throw new MaterialError("unavailable");
  const file = path.join(grant.path, name);
  try {
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink > 1n) throw new MaterialError("unavailable");
    if (before.size > BigInt(MATERIAL_FILE_BYTES)) throw new MaterialError("too_large");
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink > 1n || opened.dev !== before.dev || opened.ino !== before.ino) throw new MaterialError("unavailable");
      if (!await isAt(file)) throw new MaterialError("unavailable");
      const buffer = Buffer.alloc(MATERIAL_FILE_BYTES + 1); let size = 0;
      while (size < buffer.length) { const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size); if (!bytesRead) break; size += bytesRead; }
      if (size > MATERIAL_FILE_BYTES) throw new MaterialError("too_large");
      return decodeText(buffer.subarray(0, size));
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof MaterialError) throw error;
    throw new MaterialError("unavailable");
  }
}

/** A plain file name. The title only contributes letters and digits. */
export function resultFileName(title: string, now: Date): string {
  const stem = title.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${[...stem].slice(0, 40).join("").replace(/-+$/, "") || "TaroBird"}-${stamp}`;
}

/** Takes back a file that could not be finished. A path alone may by now lead
 * elsewhere, so only the very file this call created, still in the checked
 * folder, is removed; otherwise an empty or partial new file stays behind. */
async function removeCreated(handle: FileHandle | undefined, file: string, directory: string, place: FolderGrant): Promise<void> {
  try {
    const created = await handle?.stat({ bigint: true });
    if (!created) return;
    const [named, current] = [await lstat(file, { bigint: true }), await identify(directory)];
    if (named.isFile() && named.ino === created.ino && named.dev === created.dev && current.ino === place.ino && current.dev === place.dev && await isAt(file)) await unlink(file);
  } catch { /* leaving it is safer than guessing */ }
  finally { await handle?.close().catch(() => undefined); }
}

/** Adds one new Markdown file and returns its name. An existing file is never
 * opened for writing: the name is created exclusively or another one is tried. */
export async function saveResult(grant: FolderGrant, input: { title: string; content: string; now?: Date; signal?: AbortSignal }): Promise<string> {
  await verifyFolder(grant);
  const directory = path.join(grant.path, WEIXIN_RESULTS_DIR);
  try {
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const place = await identify(directory);
    if (!await isAt(directory)) throw new MaterialError("folder_changed");
    const stem = resultFileName(input.title, input.now ?? new Date());
    for (let attempt = 1; attempt <= 50; attempt++) {
      const name = `${stem}${attempt === 1 ? "" : `-${attempt}`}.md`, file = path.join(directory, name);
      let handle;
      try { handle = await open(file, "wx", 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") continue; throw error; }
      try {
        // The new file must be in the checked folder, not in one put in its place.
        const created = await handle.stat({ bigint: true }), named = await lstat(file, { bigint: true });
        const current = await identify(directory);
        if (created.ino !== named.ino || created.dev !== named.dev || current.ino !== place.ino || current.dev !== place.dev || !await isAt(file)) throw new MaterialError("folder_changed");
        input.signal?.throwIfAborted();
        await handle.writeFile(input.content, "utf8");
        await handle.sync();
        await handle.close();
        return name;
      } catch (error) {
        await removeCreated(handle, file, directory, place);
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof MaterialError) throw error;
    throw new MaterialError(isMissing(error) ? "folder_unavailable" : "save_failed");
  }
  throw new MaterialError("save_failed");
}

/** Whether text for the chat carries the wording of a file instead of a
 * conclusion: a long run copied from it, a whole file, or a very short file
 * that makes up most of the text. A single word or number is an answer. */
const COPIED_RUN_CHARS = 200;
const WHOLE_FILE_CHARS = 30;
const SHORT_FILE_CHARS = 4;
/** A file name is short, so a much shorter run already carries content. */
export const COPIED_NAME_CHARS = 16;
export function copiesMaterial(reply: string, sources: string[], run = COPIED_RUN_CHARS): boolean {
  const plain = (value: string) => value.replace(/[\s\p{P}\p{S}]+/gu, "");
  const text = plain(reply);
  return sources.some((raw) => {
    const source = plain(raw);
    if (text.includes(source) && (source.length >= WHOLE_FILE_CHARS || source.length >= SHORT_FILE_CHARS && source.length * 2 >= text.length)) return true;
    for (let start = 0; start + run <= text.length; start++) if (source.includes(text.slice(start, start + run))) return true;
    return false;
  });
}
