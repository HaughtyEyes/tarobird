import { TEMPORARY_TASKS_CAPABILITY } from "../../src/client-protocol/index.js";
import { effortValueSchema, type EffortValue } from "../../src/client-protocol/effort.js";
import {
  TEMPORARY_TASKS_PATH, temporaryCandidate, temporaryDirectorySchema, temporaryReceiptSchema, temporaryRequestSchema,
  type TemporaryCombination, type TemporaryDirectory, type TemporaryReceipt, type TemporaryRequest,
} from "../../src/client-protocol/temporary-tasks.js";
import { timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { t } from "./i18n.js";

export type TemporaryHost = { id: string; name: string; connection: HubConnection };
export type TemporaryHostDirectory = { host: TemporaryHost; directory: TemporaryDirectory; ownerId: string };
export type TemporaryTaskSource = { conversationId: string; botId?: string };
export const TEMPORARY_MENTION = "@自动";
export const temporaryMentionQuery = /^[@＠](?:自|自动)?$/u;
export const temporaryMentionSelected = (text: string) => /^@自动(?:\s|$)/u.test(text);

export function temporaryTaskPrompt(text: string) {
  const prompt = text.replace(/^@自动\s*/u, "").trim();
  const parsed = effortValueSchema.safeParse(/\beffort\s*(?:(?:[:=：]|选|用)\s*)?([a-z]+)\b/i.exec(prompt)?.[1]?.toLowerCase());
  return { text: prompt, effort: parsed.success ? parsed.data : undefined };
}

export function combinationModelKey(choice: Pick<TemporaryCombination, "engine" | "provider" | "model">): string {
  return JSON.stringify([choice.engine, choice.provider, choice.model]);
}

export function temporaryTaskModels(directories: readonly TemporaryHostDirectory[], now = Date.now()) {
  const choices = new Map<string, { choice: TemporaryCombination; efforts: Set<EffortValue>; eligible: Set<string>; idle: Set<string> }>();
  for (const { directory } of directories) for (const bot of directory.bots) for (const choice of bot.choices) {
    const key = combinationModelKey(choice);
    const model = choices.get(key) ?? { choice, efforts: new Set<EffortValue>(), eligible: new Set<string>(), idle: new Set<string>() };
    model.efforts.add(choice.effort);
    if (bot.enabled) {
      const id = JSON.stringify([directory.hostId, bot.botId]);
      model.eligible.add(id);
      if (!model.idle.has(id) && !temporaryCandidate(directory, bot, choice, now).reason) model.idle.add(id);
    }
    choices.set(key, model);
  }
  return choices;
}

export function inferTemporaryTaskModel(models: ReturnType<typeof temporaryTaskModels>, prompt: string): string {
  const tokens = new Set((prompt.toLowerCase().match(/[a-z\d][a-z\d._:/+-]*/g) ?? []).map(value => value.replace(/[.:]+$/, "")));
  const exact = [...models].filter(([, { choice }]) => tokens.has(choice.model.toLowerCase()));
  return exact.length === 1 ? exact[0]![0] : "";
}

export function temporaryOwner(connection: HubConnection, ready = true): boolean {
  if (connection.isReadOnly || connection.isClosed || connection.identity.pendingPairing) return false;
  const { status, user, network, networkChange, hostCapabilities } = connection.state;
  return (!ready || status === "online") && user?.role === "owner" && !!hostCapabilities?.includes(TEMPORARY_TASKS_CAPABILITY)
    && network?.sync !== "removed" && network?.sync !== "waiting" && !networkChange;
}

export function temporaryNetwork(connection: HubConnection): string | undefined {
  const view = connection.state.network;
  return view?.sync === "current" ? view.membership?.manifest.id : undefined;
}

export function temporaryNetworkHosts(source: TemporaryHost, hosts: readonly TemporaryHost[], ready = true): TemporaryHost[] {
  // A separately paired computer is not part of this search. Only the verified
  // membership installed by HubConnection permits a second Host to take part.
  const network = temporaryNetwork(source.connection);
  const unique = new Map<string, TemporaryHost>();
  for (const host of [source, ...hosts]) {
    if (!temporaryOwner(host.connection, ready) || (host.connection !== source.connection && (!network || temporaryNetwork(host.connection) !== network))) continue;
    unique.set(host.connection.identity.hubPublicKey ?? host.id, host);
  }
  return [...unique.values()];
}

/** Connections can be recreated. Match the original paired identity, never its display name. */
export function temporaryRecoveryHost(source: TemporaryHost, hosts: readonly TemporaryHost[],
  record: Pick<TemporaryTaskRecord, "destinationKey" | "destinationOwner" | "networkId">) {
  return temporaryNetworkHosts(source, hosts, false).find(host =>
    !!record.destinationKey && host.connection.identity.hubPublicKey === record.destinationKey
    && host.connection.state.user?.id === record.destinationOwner
    // This Host stays the same one when it joins or leaves a network.
    && (host.connection === source.connection || temporaryNetwork(host.connection) === record.networkId));
}

/** Only the verified member list tells a Host that has left from one that is just offline. */
export function temporaryHostLeft(origin: HubConnection, record: Pick<TemporaryTaskRecord, "destinationKey" | "networkId">): boolean {
  const view = origin.state.network;
  if (!view || record.destinationKey === origin.identity.hubPublicKey) return false;
  if (view.sync === "standalone") return true;
  if (view.sync !== "current" || !view.membership) return false;
  const { id, hosts } = view.membership.manifest;
  return id !== record.networkId || !hosts.some(host => host.publicKey === record.destinationKey && host.state === "active" && !host.revoked);
}

export async function readTemporaryDirectory(host: TemporaryHost, signal?: AbortSignal) {
  const ownerId = host.connection.state.user?.id;
  const started = performance.now();
  const directory = temporaryDirectorySchema.parse(await host.connection.http(TEMPORARY_TASKS_PATH, { signal }));
  if (!ownerId || !temporaryOwner(host.connection) || host.connection.state.user?.id !== ownerId) throw new Error("temporary_task_access_changed");
  // Normalize the Host sample into local time without making an old sample
  // fresh. Older Hosts supply their clock offset in the handshake only.
  const now = Date.now();
  const offset = directory.serverTime === undefined ? host.connection.state.serverTimeOffset ?? 0
    : directory.serverTime - now + Math.ceil(performance.now() - started);
  directory.resources.capturedAt -= offset;
  return { host, directory, ownerId };
}

export function verifyTemporaryDestination(target: TemporaryHostDirectory, source: TemporaryHost): void {
  const { host, directory, ownerId } = target;
  if (!temporaryOwner(source.connection) || host.connection.state.user?.id !== ownerId
    || !temporaryNetworkHosts(source, [host]).some(item => item.connection === host.connection)
    || (temporaryNetwork(host.connection) ?? directory.networkId) !== directory.networkId) {
    throw new Error("temporary_task_access_changed");
  }
}

export async function submitTemporaryTask(target: HubConnection, request: TemporaryRequest, signal?: AbortSignal): Promise<TemporaryReceipt> {
  const body = temporaryRequestSchema.parse(request);
  const receipt = temporaryReceiptSchema.parse(await target.http(TEMPORARY_TASKS_PATH, {
    method: "POST", body: JSON.stringify(body), signal: signal ?? timeoutSignal(30_000),
  }));
  assertTemporaryReceipt(receipt, body);
  return receipt;
}

export async function readTemporaryReceipt(target: HubConnection, requestId: string, signal?: AbortSignal): Promise<TemporaryReceipt | undefined> {
  try {
    const receipt = temporaryReceiptSchema.parse(await target.http(`${TEMPORARY_TASKS_PATH}/${encodeURIComponent(requestId)}`, { signal }));
    if (receipt.requestId !== requestId) throw new Error("temporary_task_receipt_mismatch");
    return receipt;
  } catch (error) {
    if (error instanceof HubHttpError && error.status === 404) return undefined;
    throw error;
  }
}

export async function abandonTemporaryTask(target: HubConnection, requestId: string, signal: AbortSignal) {
  const result = await target.http<{ abandoned: boolean; requestId?: string; receipt?: unknown }>(
    `${TEMPORARY_TASKS_PATH}/${encodeURIComponent(requestId)}/abandon`, { method: "POST", signal });
  if (result.abandoned === true && result.requestId === requestId) return undefined;
  const receipt = temporaryReceiptSchema.parse(result.receipt);
  if (result.abandoned !== false || receipt.requestId !== requestId || !receipt.messageId) throw new Error("temporary_task_receipt_mismatch");
  return receipt;
}

export function assertTemporaryReceipt(receipt: TemporaryReceipt, request: TemporaryRequest): void {
  if (receipt.requestId !== request.requestId || receipt.hostId !== request.hostId || receipt.botId !== request.botId
    || receipt.engine !== request.engine || receipt.provider !== request.provider || receipt.model !== request.model || receipt.effort !== request.effort) {
    throw new Error("temporary_task_receipt_mismatch");
  }
}

export function temporaryReason(reason: string): string {
  switch (reason) {
    case "busy": return t("正在工作或没有空闲名额");
    case "offline": return t("离线或状态已过期");
    case "manual_only": return t("仅允许手动指派");
    case "disabled": return t("尚未开启自动接单");
    case "login_required": return t("需要登录引擎");
    case "quota_exhausted": return t("额度已用尽");
    case "overloaded": return t("主机负载过高");
    case "resources_unavailable": return t("暂时无法读取主机负载");
    default: return t("暂不可用");
  }
}

export type TemporaryTaskRecord = {
  requestId: string; destinationKey: string; destinationOwner: string; botId: string;
  networkId: string; conversationId?: string; confirmed?: boolean; createdAt: number;
};
const RECORD_EVENT = "tarobird:temporary-task-receipt";
const recordKey = (origin: HubConnection, conversationId: string) =>
  `tarobird.temporaryTasks.v1:${origin.identity.hubPublicKey ?? origin.identity.deviceId}:${origin.state.user?.id ?? ""}:${conversationId}`;

export function temporaryTaskRecords(origin: HubConnection, conversationId: string): TemporaryTaskRecord[] {
  if (!origin.state.user?.id) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recordKey(origin, conversationId)) ?? "[]");
    return Array.isArray(value) ? value.filter(item => item && typeof item.requestId === "string"
      && typeof item.destinationKey === "string" && typeof item.destinationOwner === "string" && typeof item.botId === "string"
      && typeof item.networkId === "string" && typeof item.createdAt === "number").slice(0, 20) : [];
  } catch { return []; }
}

function saveTemporaryTaskRecords(origin: HubConnection, conversationId: string, records: TemporaryTaskRecord[]) {
  const key = recordKey(origin, conversationId);
  try { localStorage.setItem(key, JSON.stringify(records)); } catch { /* retain the record in the open view */ }
  window.dispatchEvent(new CustomEvent(RECORD_EVENT, { detail: { key, records } }));
}

export function rememberTemporaryTask(origin: HubConnection, conversationId: string, record: TemporaryTaskRecord) {
  const records = [record, ...temporaryTaskRecords(origin, conversationId).filter(item => item.requestId !== record.requestId)].slice(0, 20);
  saveTemporaryTaskRecords(origin, conversationId, records);
}

export function retireTemporaryTaskRecord(origin: HubConnection, conversationId: string, requestId: string) {
  saveTemporaryTaskRecords(origin, conversationId, temporaryTaskRecords(origin, conversationId).filter(item => item.requestId !== requestId));
}

export function subscribeTemporaryTasks(origin: HubConnection, conversationId: string, change: (records: TemporaryTaskRecord[]) => void) {
  const key = recordKey(origin, conversationId);
  const listen = (event: Event) => {
    const detail = (event as CustomEvent<{ key: string; records: TemporaryTaskRecord[] }>).detail;
    if (detail?.key === key) change(detail.records);
  };
  window.addEventListener(RECORD_EVENT, listen);
  return () => window.removeEventListener(RECORD_EVENT, listen);
}
