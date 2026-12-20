import { createHash } from "node:crypto";
import { decodeDeepSeekModel } from "../codex/deepseek-models.js";
import { defaultDispatcherSettings } from "../client-protocol/dispatch.js";
import { antigravityPreset } from "../client-protocol/antigravity-presets.js";
import { isQuotaScopeExhausted, isQuotaScopeLoginRequired, hostBalancePreferencesUpdateSchema } from "../client-protocol/host-balancer.js";
import type { QuotaDirectory } from "../client-protocol/engine-quota.js";
import { modelResultSchema, type ModelSettings } from "../client-protocol/model.js";
import { clientFrameSchema } from "../client-protocol/index.js";
import {
  matchTemporaryTasks, temporaryDirectorySchema, temporaryOptInSchema, temporaryReceiptSchema, temporaryRequestSchema,
  type TemporaryDirectory, type TemporaryReceipt,
} from "../client-protocol/temporary-tasks.js";
import { HOST_BALANCE_PREFERENCES_META_KEY, messageHostId } from "./bot-messages.js";
import { readHostBalanceResources } from "./host-balance-resources.js";
import { resolveExistingWorkspaceDirectory } from "./saved-workspaces.js";
import { HubError, type Bot, type HubStore } from "./store.js";

type Context = {
  store: HubStore; owner: string; publicKey: string;
  guard: () => Promise<void>;
  networkInTransaction: () => Promise<string | undefined>;
  worker: (id: string) => object | undefined;
  model: (id: string) => Promise<unknown>;
  quota: () => Promise<QuotaDirectory | undefined>;
  workspace: (id: string) => Promise<string | undefined>;
};
const optKey = (id: string) => "temporary-task-opt-in:" + id;
const optVersion = (id: string) => "temporary-task-opt-version:" + id;
const taskKey = (owner: string, id: string) => "temporary-task:" + owner + ":" + id;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type RecordValue = { receipt: TemporaryReceipt; fingerprint: string; committed?: string };
const capacity = defaultDispatcherSettings().maxConcurrent;

// These are owner actions on an already paired device. No Bot grants, tickets,
// engine defaults or credentials are created or modified by this path.
export class TemporaryTasks {
  private readonly hostId: string;
  constructor(private readonly context: Context) {
    this.hostId = messageHostId(context.publicKey);
  }
  private async meta(key: string) {
    return (await this.context.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))?.value;
  }
  private async set(key: string, value: unknown) {
    await this.context.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
  }
  private async ordinary(id: string) {
    if (!await this.context.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL AND role=''", [id])) {
      throw new HubError("bot_forbidden", 403);
    }
  }
  async readOptIn(botId: string) {
    return this.context.store.db.serial(async () => {
      await this.context.guard();
      await this.ordinary(botId);
      return { botId, enabled: await this.meta(optKey(botId)) === "true", revision: Number(await this.meta(optVersion(botId)) ?? 0) };
    });
  }
  async optIn(raw: unknown) {
    const input = temporaryOptInSchema.parse(raw);
    return this.context.store.db.transaction(async () => {
      await this.context.guard();
      await this.ordinary(input.botId);
      const revision = Number(await this.meta(optVersion(input.botId)) ?? 0);
      if (input.revision !== undefined && input.revision !== revision) throw new HubError("temporary_task_setting_changed", 409);
      await this.set(optKey(input.botId), input.enabled);
      await this.set(optVersion(input.botId), revision + 1);
      return input.revision === undefined ? { ok: true } : { ok: true, revision: revision + 1 };
    });
  }
  private async policy() {
    const networkId = (await this.context.networkInTransaction()) ?? this.hostId;
    const raw = await this.meta(HOST_BALANCE_PREFERENCES_META_KEY);
    const prefs = hostBalancePreferencesUpdateSchema.parse(raw ? JSON.parse(raw) : {}).hostPreferences;
    const preference = prefs[this.context.publicKey] ?? prefs[this.hostId] ?? "normal";
    return { networkId, preference };
  }
  private async load() {
    const { db } = this.context.store;
    // Collapse only the same input and its streaming reply. An unrelated
    // delivery for the same Bot occupies a separate slot on the Host.
    const work = await db.all<{ bot_id: string; n: number }>(`
      SELECT bot_id, COUNT(*) AS n FROM (
        SELECT bot_id, message_id FROM deliveries WHERE status IN ('pending','steering')
        UNION
        SELECT author_id, COALESCE(reply_to, id) FROM messages
          WHERE author_type='bot' AND status IN ('pending','streaming')
      ) GROUP BY bot_id`);
    const tickets = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM dispatch_tickets WHERE status='working' AND paused=0");
    const counts = new Map(work.map(row => [row.bot_id, row.n]));
    const occupied = [...counts.values()].reduce((sum, n) => sum + n, 0);
    return { counts, occupied, availableSlots: Math.max(0, capacity - occupied - (tickets?.n ?? 0)) };
  }
  private async inspect(bot: Bot): Promise<ModelSettings | undefined> {
    const worker = this.context.worker(bot.id);
    // Pi manages per-session settings natively and ignores conversation overrides.
    if (!worker || bot.engine === "pi" || bot.engine === "custom-acp") return;
    try {
      const result = modelResultSchema.parse(await this.context.model(bot.id));
      if (result.ok && result.settings.engine === bot.engine && this.context.worker(bot.id) === worker
        && (bot.engine !== "deepseek" || result.settings.catalogStatus === "ready")
        && result.settings.catalogStatus !== "unavailable" && result.settings.catalogStatus !== "no-models") return result.settings;
    } catch { /* An unavailable engine remains visible but cannot be selected. */ }
  }
  async directory(only?: string): Promise<TemporaryDirectory> {
    const c = this.context;
    const bots = (await c.store.bots(c.owner)).filter(bot => !bot.role && (!only || bot.id === only));
    const enabled = await c.store.db.serial(async () => {
      await c.guard();
      const result = new Set<string>();
      for (const bot of bots) if (await this.meta(optKey(bot.id)) === "true") result.add(bot.id);
      return result;
    });
    const settings = new Map<string, ModelSettings>();
    const candidates = bots.filter(bot => enabled.has(bot.id) && c.worker(bot.id));
    const inspect = async () => {
      while (candidates.length) {
        const bot = candidates.shift()!;
        const result = await this.inspect(bot);
        if (result) settings.set(bot.id, result);
      }
    };
    const [quota] = await Promise.all([enabled.size ? c.quota() : undefined, ...Array.from({ length: Math.min(candidates.length, 4) }, inspect)]);
    const resources = await readHostBalanceResources(c.store);
    return c.store.db.serial(async () => {
      await c.guard();
      const policy = await this.policy();
      const load = await this.load();
      resources.activeTurns = Math.max(resources.activeTurns, load.occupied);
      const entries: TemporaryDirectory["bots"] = [];
      for (const bot of bots) {
        const allowed = await this.meta(optKey(bot.id)) === "true";
        const model = settings.get(bot.id);
        const scope = quota?.scopes.find(s => s.id === bot.id && s.engine === bot.engine);
        const choices: TemporaryDirectory["bots"][number]["choices"] = model?.choices.flatMap(choice => {
          if (!choice.id) return [];
          const preset = model.engine === "antigravity" ? antigravityPreset(choice.id) : undefined;
          if (model.engine === "antigravity" && (preset ? !choice.efforts.includes(preset.effort) : choice.efforts.some(Boolean))) return [];
          if (model.engine === "deepseek") {
            const pair = decodeDeepSeekModel(choice.id);
            if (!pair || pair.provider !== choice.provider || pair.modelId !== choice.modelId) return [];
          }
          const efforts = preset ? [preset.effort] : choice.efforts.length ? choice.efforts : model.effort ? [] : ["" as const];
          return efforts.filter(effort => effort || !model.effort).map(effort => ({
            engine: model.engine, provider: choice.provider ?? "", model: choice.id, effort,
            isDefault: model.model === choice.id && (preset?.effort ?? model.effort) === effort,
            exhausted: !!scope && isQuotaScopeExhausted(scope, { model: choice.id }),
          }));
        }) ?? [];
        // Disabled and offline Bots are useful for discovery, never admission.
        if (!choices.length && bot.model && !model) {
          const fallback = temporaryDirectorySchema.shape.bots.element.shape.choices.element.safeParse({
            engine: bot.engine, provider: "", model: bot.model, effort: bot.effort, isDefault: true, exhausted: false,
          });
          if (fallback.success) choices.push(fallback.data);
        }
        entries.push({ botId: bot.id, name: bot.name, enabled: allowed, choices,
          busy: !!(load.counts.get(bot.id) || model?.activeTurns),
          reason: !allowed ? "disabled" : !c.worker(bot.id) ? "offline" : !model || !choices.length ? "unavailable"
            : scope && isQuotaScopeLoginRequired(scope) ? "login_required" : undefined });
      }
      return temporaryDirectorySchema.parse({ ...policy, serverTime: Date.now(), hostId: this.hostId, resources, availableSlots: load.availableSlots, bots: entries });
    });
  }

  private async prior(id: string): Promise<RecordValue | undefined> {
    const value = await this.meta(taskKey(this.context.owner, id));
    if (!value) return;
    if (value === "null") throw new HubError("temporary_task_abandoned", 410);
    const record: RecordValue = JSON.parse(value);
    const receipt = temporaryReceiptSchema.parse(record.receipt);
    await this.context.store.requireMember(this.context.owner, receipt.conversationId);
    return { ...record, receipt };
  }
  async receipt(id: string) {
    return this.context.store.db.serial(async () => {
      await this.context.guard();
      const stored = await this.prior(id);
      if (!stored) throw new HubError("temporary_task_not_found", 404);
      return stored.receipt;
    });
  }

  // The owner can abandon only an uncommitted request. Record this even if
  // its first POST has not arrived yet. Both replay checks consult this key.
  async abandon(requestId: string) {
    const { store, owner, guard } = this.context;
    const key = taskKey(owner, requestId);
    return store.db.transaction(async () => {
      await guard();
      if (await this.meta(key) === "null") return { abandoned: true as const, requestId };
      const previous = await this.prior(requestId);
      if (previous?.committed) return { abandoned: false as const, receipt: previous.receipt };
      // A prepared conversation has already been announced to paired
      // devices. Even an empty one can hold local drafts or be pinned.
      await this.set(key, null);
      return { abandoned: true as const, requestId };
    });
  }

  async submit(raw: unknown) {
    const task = temporaryRequestSchema.parse(raw);
    const { requestId, botId, hostId, networkId, title, model, effort, engine, provider, sourceConversationId } = task;
    const c = this.context;
    if (hostId !== this.hostId || (task.prepare && task.attachments?.length)) throw new HubError("temporary_task_invalid", 409);
    const fingerprint = hash([hostId, networkId, botId, engine, provider, model, effort, title, task.text, sourceConversationId]);
    const committed = hash(task.attachments ?? []);
    const replay = async () => {
      await c.guard();
      const previous = await this.prior(requestId);
      if (previous && (previous.fingerprint !== fingerprint || (!task.prepare && previous.committed && previous.committed !== committed))) {
        throw new HubError("idempotency_conflict", 409);
      }
      return previous;
    };
    const previous = await c.store.db.serial(replay);
    if (previous && (previous.committed || task.prepare)) return { receipt: previous.receipt };
    const worker = c.worker(botId);
    if (!worker) throw new HubError("bot_offline", 409);
    const directory = await this.directory(botId);
    if (directory.networkId !== networkId) throw new HubError("temporary_task_network_changed", 409);
    const match = matchTemporaryTasks([directory], task)[0];
    if (!match || match.reason) throw new HubError("temporary_task_" + (match?.reason ?? "unavailable"), 409);
    const project = sourceConversationId ? await c.store.conversation(c.owner, sourceConversationId) : undefined;
    if (project && (project.archived || project.type !== "direct" || project.botIds.length !== 1 || project.botIds[0] !== botId || !project.workspacePath)) {
      throw new HubError("temporary_task_project_unavailable", 409);
    }
    const workspacePath = project?.workspacePath ? await resolveExistingWorkspaceDirectory(project.workspacePath) : await c.workspace(botId);

    return c.store.db.transaction(async () => {
      const record = await replay();
      if (record && (record.committed || task.prepare)) return { receipt: record.receipt };
      await this.ordinary(botId);
      const policy = await this.policy();
      if (policy.networkId !== networkId || policy.preference === "manual_only" || await this.meta(optKey(botId)) !== "true") {
        throw new HubError("temporary_task_disabled", 409);
      }
      if (worker !== c.worker(botId)) throw new HubError("bot_offline", 409);
      if (sourceConversationId) {
        await c.store.requireMember(c.owner, sourceConversationId);
        await c.store.requireBot(botId, sourceConversationId);
        if (!await c.store.db.get("SELECT 1 FROM conversations WHERE id=? AND archived=0 AND workspace_path=?", [sourceConversationId, project?.workspacePath ?? null])) {
          throw new HubError("temporary_task_project_unavailable", 409);
        }
      }
      const load = await this.load();
      if (!load.availableSlots || load.counts.has(botId)) throw new HubError("temporary_task_busy", 409);
      const id = hash([c.owner, requestId]);
      if (!record && await c.store.db.get("SELECT 1 FROM conversations WHERE owner_id=? AND client_action_id=?", [c.owner, "tmp_" + id])) {
        throw new HubError("idempotency_conflict", 409);
      }
      const conversation = await c.store.createConversationInTransaction(c.owner, [botId], title, "tmp_" + id, { type: "direct", workspacePath });
      if (record && (record.receipt.conversationId !== conversation.id || conversation.archived ||
        conversation.workspacePath !== workspacePath || conversation.botIds.length !== 1 || conversation.botIds[0] !== botId ||
        conversation.modelOverrides?.[botId] !== model || (conversation.effortOverrides?.[botId] ?? "") !== effort ||
        await c.store.db.get("SELECT 1 FROM messages WHERE conversation_id=? LIMIT 1", [conversation.id]))) {
        throw new HubError("temporary_task_conversation_changed", 409);
      }
      if (!record) await c.store.db.run("UPDATE conversations SET model_overrides_json=?, effort_overrides_json=? WHERE id=?",
        [JSON.stringify({ [botId]: model }), effort ? JSON.stringify({ [botId]: effort }) : null, conversation.id]);
      const receipt: TemporaryReceipt = { requestId, botId, hostId, engine, provider, model, effort, title,
        conversationId: conversation.id, createdAt: record?.receipt.createdAt ?? Date.now() };
      const key = taskKey(c.owner, requestId);
      if (task.prepare) {
        await this.set(key, { receipt, fingerprint });
        return { receipt };
      }
      const frame = clientFrameSchema.parse({ v: 1, type: "message.send", conversationId: conversation.id,
        clientMsgId: "tmp_" + id, text: task.text, attachments: task.attachments ?? [] });
      if (frame.type !== "message.send") throw new HubError("invalid_message", 400);
      const sent = await c.store.sendMessageInTransaction(c.owner, frame);
      if (sent.duplicate) throw new HubError("idempotency_conflict", 409);
      receipt.messageId = sent.message.id;
      await this.set(key, { receipt, fingerprint, committed });
      return { receipt, event: sent.event };
    });
  }
}
