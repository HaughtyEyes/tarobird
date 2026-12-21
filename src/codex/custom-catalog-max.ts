import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { resolveDefaultCodexExecutable } from "../config.js";
import { discoverCliModels } from "../runtime/cli-model-discovery.js";
import { parse as parseToml } from "smol-toml";
import { readPlatformEnv, resolvePlatformHome } from "./adapter-account-quota.js";
import { knownCodexModelSupportsEffort } from "./model-capabilities.js";

export function isCustomCodexMax(model: string | undefined, effort: string | undefined): boolean {
  return effort === "max" && typeof model === "string" && !!model && model.length <= 128 && !/[\s\p{Cc}]/u.test(model)
    && knownCodexModelSupportsEffort(model, "max") === undefined;
}

// Only the user's explicit catalog may extend the built-in table. Don't follow
// arbitrary paths in project config, unused profiles or a downloaded cache.
async function boundedFile(file: string, limit: number): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error("invalid_catalog_file");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error("catalog_changed");
    return bytes.toString("utf8", 0, bytesRead);
  } finally { await handle.close(); }
}

export function codexUserConfig(env: NodeJS.ProcessEnv) {
  const home = readPlatformEnv(env, "CODEX_HOME")?.trim() || path.join(resolvePlatformHome(env), ".codex");
  return path.join(home, "config.toml");
}

export async function codexCatalogFile(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const source = codexUserConfig(env);
    const config = parseToml(await boundedFile(source, 1024 * 1024));
    const file = config.model_catalog_json;
    return typeof file === "string" && file.trim() ? path.resolve(path.dirname(source), file) : undefined;
  } catch { return undefined; }
}

export async function declaredCodexMaxModels(env: NodeJS.ProcessEnv): Promise<ReadonlySet<string>> {
  const allowed = new Set<string>();
  const file = await codexCatalogFile(env);
  if (!file) return allowed;
  try {
    const catalog = JSON.parse(await boundedFile(file, 8 * 1024 * 1024));
    if (!Array.isArray(catalog?.models)) return allowed;
    const seen = new Set<string>();
    for (const row of catalog.models) {
      const id = row?.slug;
      if (typeof id !== "string" || !isCustomCodexMax(id, "max")) continue;
      if (seen.has(id)) { allowed.delete(id); continue; }
      seen.add(id);
      if (row.visibility === "list" && Array.isArray(row.supported_reasoning_levels)
        && row.supported_reasoning_levels.some((level: { effort?: unknown }) => level?.effort === "max")) allowed.add(id);
    }
  } catch { return new Set(); }
  return allowed;
}

export async function declaresCodexMax(model: string | undefined, effort: string | undefined, env = process.env) {
  return !!model && isCustomCodexMax(model, effort) && (await declaredCodexMaxModels(env)).has(model);
}

// Before creation the default workspace may not exist yet. Only run a
// probe inside a real absolute directory, never a relative user input.
export async function codexCatalogCwd(cwd?: string) {
  if (!cwd || !path.isAbsolute(cwd)) return undefined;
  return await stat(cwd).then(info => info.isDirectory() ? cwd : undefined, () => undefined);
}

/** Direct writes without a picker receipt require a fresh native answer. */
export async function verifyCustomCodexMax(model: string | undefined, effort: string | undefined, env = process.env, cwd?: string) {
  if (!await declaresCodexMax(model, effort, env)) return false;
  const catalog = await discoverCliModels("codex", { ...env, CODEX_EXECUTABLE: resolveDefaultCodexExecutable(env) }, true, await codexCatalogCwd(cwd));
  return catalog?.models.some(row => row.id === model && row.efforts.includes("max")) === true;
}
