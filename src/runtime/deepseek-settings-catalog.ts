import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ConfigFileSchema } from "../state/config-file-schema.js";
import type { DeepSeekConfigSource } from "../state/deepseek-config-source.js";
import { normalizeModelCommandInput } from "../state/instance-config.js";
import { DEEPSEEK_CATALOG_PASSIVE_DEADLINE_MS, DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS } from "./deepseek-model-discovery.js";
import { readModelCatalog } from "./model-catalog.js";

export type PreparedDeepSeekCatalog = {
  catalog: Awaited<ReturnType<typeof readModelCatalog>>;
  current(workspace: string, source?: DeepSeekConfigSource): Promise<boolean>;
};

const READ_TTL_MS = 30_000;
const prepareSchema = z.object({
  refresh: z.boolean(),
  short: z.literal(true).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
}).strict();

/** Only the Gateway knows this Bot's executable, environment and profile. Hold a
 * short-lived reference to a discovery result, never trust a client-supplied list.
 * A global change may use the same reference for its get, set and recovery probe. */
export class DeepSeekSettingsCatalog {
  private readonly reads = new Map<string, PreparedDeepSeekCatalog>();
  constructor(private readonly stateDir: string) {}

  async prepare(raw: unknown) {
    const input = prepareSchema.parse(raw);
    const config = ConfigFileSchema.parse(JSON.parse(await readFile(path.join(this.stateDir, "config.json"), "utf8")));
    const workspace = config.workspacePath ?? config.resume?.workspacePath ?? path.join(this.stateDir, "workspace");
    const source = config.deepseekConfigSource ?? "web";
    const fresh = input.refresh
      || (input.model !== undefined && normalizeModelCommandInput("deepseek", input.model) !== (config.model?.trim() ?? ""))
      || (input.effort !== undefined && input.effort !== (config.effort ?? ""));
    let current: (() => Promise<boolean>) | undefined;
    const reading = readModelCatalog("deepseek", process.env, workspace, fresh, {
      interactiveDeepSeek: !input.short, deepseekConfigSource: source, onDeepSeekRead: check => { current = check; },
    });
    // A short read may join another caller's cold interactive probe. Bound
    // only this waiter, leaving shared discovery and its cache intact.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const catalog = input.short ? await Promise.race([reading, new Promise<Awaited<typeof reading>>(resolve => {
      timer = setTimeout(() => resolve({ status: "unavailable", failureReason: "timeout", choices: [{ id: "", efforts: [""] }] }),
        fresh ? DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS : DEEPSEEK_CATALOG_PASSIVE_DEADLINE_MS);
    })]).finally(() => clearTimeout(timer)) : await reading;
    const id = randomUUID();
    const expires = Date.now() + READ_TTL_MS;
    if (this.reads.size >= 16) this.reads.delete(this.reads.keys().next().value!);
    this.reads.set(id, {
      catalog,
      current: async (cwd, profile) => cwd === workspace && (profile ?? "web") === source && Date.now() < expires
        && (catalog.status === "unavailable" || (!!current && await current().catch(() => false))),
    });
    setTimeout(() => this.reads.delete(id), READ_TTL_MS).unref();
    return id;
  }

  get(id: string) { return this.reads.get(id); }
}
