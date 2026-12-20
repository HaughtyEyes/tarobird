import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { Paperclip, RefreshCw } from "lucide-react";
import { blocksText, MESSAGE_ATTACHMENT_LIMIT, type Message } from "../../src/client-protocol/index.js";
import { matchTemporaryTasks, type TemporaryReceipt, type TemporaryRequest } from "../../src/client-protocol/temporary-tasks.js";
import { effortValueSchema, type EffortValue } from "../../src/client-protocol/effort.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { CreationDialog } from "./CreationDialog.js";
import type { HubConnection } from "./connection.js";
import { uploadFile } from "./files.js";
import { HubHttpError } from "./http-error.js";
import { localeIntlTag, t, useLocale } from "./i18n.js";
import { messagePreview } from "./message-preview.js";
import {
  abandonTemporaryTask, assertTemporaryReceipt, inferTemporaryTaskModel, readTemporaryDirectory, readTemporaryReceipt, rememberTemporaryTask, retireTemporaryTaskRecord,
  submitTemporaryTask, temporaryNetwork, temporaryNetworkHosts, temporaryOwner, temporaryReason, temporaryRecoveryHost, temporaryTaskModels, temporaryTaskRecords,
  verifyTemporaryDestination, type TemporaryHost, type TemporaryHostDirectory, type TemporaryTaskRecord, type TemporaryTaskSource,
} from "./temporary-tasks.js";
import "./temporary-tasks.css";

export type TemporaryTaskDraft = {
  source?: TemporaryTaskSource; text: string; effort?: EffortValue; files?: readonly File[]; quote?: Message;
};

type Attempt = {
  draft: TemporaryTaskDraft; included: readonly File[]; target: TemporaryHostDirectory; request: TemporaryRequest; files: readonly File[];
  quoteFiles: readonly { id: string; name?: string; mime?: string }[]; uploaded: string[]; prepared?: true;
};

const attemptsByOrigin = new WeakMap<HubConnection, Map<string, Attempt>>();
const definiteRefusals = new Set([
  "temporary_task_disabled", "temporary_task_busy", "temporary_task_offline", "temporary_task_project_unavailable",
  "temporary_task_unavailable", "temporary_task_quota_exhausted", "temporary_task_manual_only", "temporary_task_overloaded", "temporary_task_resources_unavailable",
]);

export function TemporaryTaskDialog({ sourceHost, hosts, initial, phone, close, complete, manual, returnFocus }: {
  sourceHost: TemporaryHost; hosts: readonly TemporaryHost[]; initial: TemporaryTaskDraft; phone: boolean;
  close: () => void; complete: (receipt: TemporaryReceipt, target: TemporaryHost, includedDraftFiles?: readonly File[]) => void;
  manual?: (text: string) => void; returnFocus?: RefObject<HTMLElement | null>;
}) {
  const locale = localeIntlTag(useLocale());
  const [text, setText] = useState(initial.text), [title, setTitle] = useState("");
  const [boundProject, setBoundProject] = useState(false);
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<EffortValue | undefined>(initial.effort);
  const [localFiles, setLocalFiles] = useState<File[]>([]);
  const [draftFiles, setDraftFiles] = useState<File[]>([]);
  const [includeQuote, setIncludeQuote] = useState(false), [includeQuoteFiles, setIncludeQuoteFiles] = useState(false);
  const [directories, setDirectories] = useState<TemporaryHostDirectory[]>();
  const [unavailable, setUnavailable] = useState(0), [refresh, setRefresh] = useState(0), [reading, setReading] = useState(true);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [waiting, setWaiting] = useState<{ network?: string; key: string; effort: EffortValue }>();
  const submitting = useRef(false), filePicker = useRef<HTMLInputElement>(null);
  const currentHosts = useRef(hosts); currentHosts.current = hosts;
  const controller = useRef<AbortController | undefined>(undefined);
  const source = sourceHost.connection;
  const ownerId = useRef(source.state.user?.id).current;
  const originScope = initial.source?.conversationId ?? "standalone";
  const originKey = `${ownerId ?? ""}:${originScope}`;
  const attempts = attemptsByOrigin.get(source) ?? new Map<string, Attempt>();
  attemptsByOrigin.set(source, attempts);
  const attempt = useRef(attempts.get(originKey));
  const [unconfirmed, setUnconfirmed] = useState(() => !attempt.current ? temporaryTaskRecords(source, originScope).find(record => !record.confirmed) : undefined);
  const quote = initial.quote ? messagePreview(initial.quote) : undefined;

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const network = temporaryNetwork(source);
      if (!temporaryOwner(source) || source.state.user?.id !== ownerId) {
        setDirectories([]); setReading(false); return;
      }
      if (attempt.current || unconfirmed || submitting.current) { setReading(false); return; }
      const peers = temporaryNetworkHosts(sourceHost, currentHosts.current);
      setUnavailable(0);
      setDirectories(previous => previous?.filter(item => peers.some(host => host.connection === item.host.connection)));
      await Promise.all(peers.map(async host => {
        const signal = anySignal([stop.signal, timeoutSignal(12_000)]);
        const value = await readTemporaryDirectory(host, signal).catch(() => undefined);
        if (stop.signal.aborted || source.state.user?.id !== ownerId || temporaryNetwork(source) !== network) return;
        const allowed = temporaryNetworkHosts(sourceHost, currentHosts.current);
        const accepted = value && allowed.some(peer => peer.connection === host.connection)
          && (host.connection === source && !network || Boolean(network && value.directory.networkId === network));
        setDirectories(previous => {
          const remaining = (previous ?? []).filter(item => item.host.connection !== host.connection);
          return accepted ? [...remaining, value] : remaining;
        });
        if (!accepted) setUnavailable(count => count + 1);
      }));
      if (stop.signal.aborted) return;
      setReading(false);
      timer = setTimeout(() => void load(), 8_000);
    };
    setReading(true);
    void load();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [source, ownerId, refresh, unconfirmed]);

  const permittedHosts = temporaryNetworkHosts(sourceHost, hosts);
  const visibleDirectories = (directories ?? []).filter(item => permittedHosts.some(host => host.connection === item.host.connection)
    && (!boundProject || item.host.connection === source)).map(item => !boundProject ? item : {
    ...item, directory: { ...item.directory, bots: item.directory.bots.filter(bot => bot.botId === initial.source?.botId) },
  });
  const now = Date.now();
  const models = temporaryTaskModels(visibleDirectories, now);
  const inferredModel = useRef<string | undefined>(undefined);
  if (inferredModel.current === undefined) inferredModel.current = inferTemporaryTaskModel(models, initial.text) || undefined;
  const inferred = models.get(inferredModel.current ?? "");
  const ambiguous = inferred && [...models.values()].filter(item => item.choice.model === inferred.choice.model).length > 1;
  const modelKey = model ?? (ambiguous ? "" : inferredModel.current ?? "");
  const selectedModel = models.get(modelKey);
  const effortChoices = effortValueSchema.options.filter(value => selectedModel?.efforts.has(value));
  const selectedEffort = effort !== undefined && selectedModel?.efforts.has(effort) ? effort : undefined;
  const combination = selectedModel && selectedEffort !== undefined ? {
    engine: selectedModel.choice.engine, provider: selectedModel.choice.provider, model: selectedModel.choice.model, effort: selectedEffort,
  } : undefined;
  const matches = combination ? matchTemporaryTasks(visibleDirectories.map(item => item.directory), combination, now) : [];
  const eligible = matches.filter(item => item.reason !== "disabled");
  const canWait = eligible.some(item => item.reason === "busy");
  const idle = matches.filter(candidate => !candidate.reason);
  const selected = idle[0];
  const selectedHost = visibleDirectories.find(item => item.directory.hostId === selected?.hostId);
  const quotedAttachments = includeQuoteFiles && quote ? quote.attachments : [];
  const totalFiles = localFiles.length + draftFiles.length + quotedAttachments.length;
  const cached = attempt.current;
  const locked = !!cached || !!unconfirmed;
  const destination = cached ? {
    destinationKey: cached.target.host.connection.identity.hubPublicKey ?? "",
    destinationOwner: cached.target.ownerId, networkId: cached.request.networkId,
  } : unconfirmed;
  const original = destination && temporaryRecoveryHost(sourceHost, hosts, destination);
  const originalBotId = cached?.request.botId ?? unconfirmed?.botId;
  const requestId = cached?.request.requestId ?? unconfirmed?.requestId;
  function canRecover(host: TemporaryHost) {
    return source.state.user?.id === ownerId && temporaryOwner(source) && temporaryOwner(host.connection)
      && !!destination && temporaryRecoveryHost(sourceHost, currentHosts.current, destination)?.connection === host.connection;
  }

  function track(value: Attempt, receipt?: TemporaryReceipt) {
    const key = value.target.host.connection.identity.hubPublicKey;
    if (!key || source.state.user?.id !== ownerId) return;
    const record: TemporaryTaskRecord = {
      requestId: value.request.requestId, destinationKey: key, destinationOwner: value.target.ownerId, botId: value.request.botId,
      networkId: value.request.networkId, createdAt: receipt?.createdAt ?? Date.now(),
      ...(receipt ? { conversationId: receipt.conversationId, confirmed: Boolean(receipt.messageId) } : {}),
    };
    rememberTemporaryTask(source, originScope, record);
  }

  // Wait only while this dialog is open. No text or files leave the device
  // before a slot opens for the exact combination the owner confirmed.
  useEffect(() => {
    if (!waiting || busy || locked) return;
    if (waiting.network !== temporaryNetwork(source) || source.state.user?.id !== ownerId || !temporaryOwner(source)) {
      setWaiting(undefined);
      setError(t("当前账号或网络无法访问接单主机。请恢复原连接后核对。"));
    } else if (!reading && selected && selectedHost && modelKey === waiting.key && selectedEffort === waiting.effort) {
      setWaiting(undefined);
      void send();
    }
  });

  // The persisted record deliberately contains no task body or files. After
  // reload we may look up or abandon that exact request, never reconstruct it
  // from a newer composer draft or silently submit to a second Host.
  async function recover(abandon: boolean) {
    if (submitting.current || !requestId) return;
    if (!original || !canRecover(original)) { setError(t("等待原接单主机恢复连接")); return; }
    submitting.current = true; setBusy(true); setError("");
    const stop = new AbortController(); controller.current = stop;
    try {
      const signal = anySignal([stop.signal, timeoutSignal(10_000)]);
      const receipt = abandon ? await abandonTemporaryTask(original.connection, requestId, signal)
        : await readTemporaryReceipt(original.connection, requestId, signal);
      if (stop.signal.aborted || !canRecover(original)) return;
      if (receipt && cached) assertTemporaryReceipt(receipt, cached.request);
      if (receipt && receipt.botId !== originalBotId) throw new Error("temporary_task_receipt_mismatch");
      if (receipt?.messageId) {
        if (cached) track(cached, receipt);
        else if (unconfirmed) rememberTemporaryTask(source, originScope, { ...unconfirmed, conversationId: receipt.conversationId, confirmed: true });
        attempts.delete(originKey);
        complete(receipt, original);
      } else if (abandon && !receipt) {
        retireTemporaryTaskRecord(source, originScope, requestId);
        attempts.delete(originKey); attempt.current = undefined;
        setUnconfirmed(undefined); setRefresh(value => value + 1);
      } else setError(t("任务尚未确认"));
    } catch {
      if (!stop.signal.aborted) setError(abandon ? t("未能确认作废，请恢复原主机连接后重试。") : t("等待原接单主机恢复连接"));
    } finally { submitting.current = false; if (!stop.signal.aborted) setBusy(false); }
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (event && waiting) return;
    if (submitting.current || source.state.user?.id !== ownerId) return;
    if (unconfirmed && !attempt.current) return recover(false);
    let current = attempt.current;
    const retrying = Boolean(current);
    if (!current) {
      if (!selected || !selectedHost || !combination || !text.trim() || totalFiles > MESSAGE_ATTACHMENT_LIMIT) return;
      const quoted = includeQuote && initial.quote ? blocksText(initial.quote.blocks).trim() : "";
      const task = quoted ? `${text.trim()}\n\n${t("引用消息")}\n${quoted}` : text.trim();
      if (task.length > 100000) { setError(t("任务内容过长，请精简后提交。")); return; }
      current = {
        draft: initial, included: draftFiles, target: selectedHost,
        request: {
          ...combination, requestId: `task_${crypto.randomUUID()}`, hostId: selected.hostId, botId: selected.botId,
          networkId: selectedHost.directory.networkId, title: (title.trim() || text.trim().split(/\r?\n/)[0]!).slice(0, 60), text: task,
          ...(boundProject && initial.source ? { sourceConversationId: initial.source.conversationId } : {}),
        },
        files: [...localFiles, ...draftFiles], quoteFiles: quotedAttachments, uploaded: [],
      };
    }
    if (retrying) {
      if (!original || !canRecover(original)) { setError(t("等待原接单主机恢复连接")); return; }
      current = { ...current, target: { ...current.target, host: original } };
    }
    const active = current;
    const stop = new AbortController(); controller.current = stop;
    submitting.current = true; setBusy(true); setError("");
    try {
      const validate = () => {
        if (stop.signal.aborted || source.state.user?.id !== ownerId) throw new Error("temporary_task_access_changed");
        verifyTemporaryDestination(active.target, sourceHost);
        if (active.target.host.connection !== source && !currentHosts.current.some(host => host.connection === active.target.host.connection)) {
          throw new Error("temporary_task_access_changed");
        }
      };
      validate();
      attempt.current = active; attempts.set(originKey, active);
      const connection = active.target.host.connection;
      const signal = () => anySignal([stop.signal, timeoutSignal(30_000)]);
      if (!retrying) track(active);
      let receipt = retrying ? await readTemporaryReceipt(connection, active.request.requestId, signal()) : undefined;
      if (receipt) assertTemporaryReceipt(receipt, active.request);
      if (!receipt?.messageId) {
        if (active.files.length || active.quoteFiles.length) {
          validate();
          receipt ??= await submitTemporaryTask(connection, { ...active.request, prepare: true }, signal());
          active.prepared = true; track(active, receipt);
          for (let index = active.uploaded.length; index < active.files.length + active.quoteFiles.length; index++) {
            validate();
            const quoteFile = active.quoteFiles[index - active.files.length];
            const file = active.files[index] ?? (quoteFile && new File([await source.blob(quoteFile.id, { signal: stop.signal })], quoteFile.name ?? t("引用附件"), { type: quoteFile.mime }));
            validate();
            if (!file) throw new Error("temporary_task_attachment_missing");
            active.uploaded.push(await uploadFile(connection, receipt.conversationId, file, () => undefined, { signal: stop.signal }));
          }
        }
        validate();
        receipt = await submitTemporaryTask(connection, { ...active.request, ...(active.uploaded.length ? { attachments: active.uploaded } : {}) }, signal());
      }
      validate();
      if (!receipt.messageId) throw new Error("temporary_task_receipt_pending");
      track(active, receipt); attempts.delete(originKey);
      complete(receipt, active.target.host, active.draft === initial ? active.included : undefined);
    } catch (failure) {
      if (stop.signal.aborted) return;
      const code = failure instanceof Error ? failure.message : "";
      if (!retrying && !active.prepared && definiteRefusals.has(code)) {
        attempt.current = undefined; attempts.delete(originKey);
        retireTemporaryTaskRecord(source, originScope, active.request.requestId);
        setRefresh(value => value + 1);
      }
      const forbidden = failure instanceof HubHttpError && [401, 403].includes(failure.status);
      setError(forbidden || code === "temporary_task_access_changed" ? t("当前账号或网络无法访问接单主机。请恢复原连接后核对。")
        : code.includes("workspace") || code.includes("project") ? t("接单 Bot 无法访问所选项目，请检查原对话的工作区。")
          : code.includes("busy") || code.includes("capacity") ? t("接单主机暂时没有空闲名额，可稍后在同一主机重试。")
            : code.includes("quota") ? t("接单 Bot 的额度已用尽。")
              : code.includes("disabled") ? t("尚未开启自动接单")
                : code.includes("offline") ? t("离线或状态已过期")
              : attempt.current ? t("结果尚未确认。将核对原主机和原任务后重试。") : t("无法联系接单主机，请刷新匹配情况。"));
    } finally { submitting.current = false; if (!stop.signal.aborted) setBusy(false); }
  }

  return <CreationDialog title={initial.source ? t("自动匹配") : t("临时任务")} closeLabel={t("关闭临时任务")} close={close} busy={busy} mobilePage={phone} showHost={false} returnFocus={returnFocus} className="temporary-task-dialog">
    <form className="temporary-task-form" onSubmit={event => void send(event)}>
      {locked ? <>
        <section className="temporary-task-matches" aria-label={t("上一个任务尚未确认")}>
          <strong>{t("上一个任务尚未确认")}</strong>
          <p>{original ? t("在原接单主机核对：{0}", original.name) : t("等待原接单主机恢复连接")}</p>
          {cached ? <>
            <strong>{cached.request.title}</strong>
            <p>{cached.target.directory.bots.find(bot => bot.botId === originalBotId)?.name ?? originalBotId} · {cached.request.model} · {cached.request.effort || t("默认")}</p>
            <label>{t("任务内容")}<textarea readOnly value={cached.request.text} rows={4}/></label>
            {cached.files.map((file, index) => <small key={index}>{file.name}</small>)}
            {cached.quoteFiles.map(file => <small key={file.id}>{file.name || t("引用附件")}</small>)}
            <small>{t("重试只会提交上面的任务，不会发送新的草稿。")}</small>
          </> : <small>{t("本机未保存原任务内容。核对只查询结果，不会重新发送。")}</small>}
          <small className="muted">{t("仅作废未发送的任务。已发送的任务会恢复原对话。")}</small>
        </section>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" className="secondary" disabled={busy} onClick={() => void recover(true)}>{t("放弃未发送的任务")}</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? t("正在核对任务…") : cached ? t("核对并重试") : t("核对任务")}</button>
        </footer>
      </> : <>
      <div className="temporary-task-network"><span>{temporaryNetwork(source) ? t("当前私有网络 · {0} 台主机", directories?.length ?? 0) : t("仅当前主机 · {0}", sourceHost.name)}</span><button type="button" className="icon-button" aria-label={t("刷新匹配情况")} disabled={reading || busy} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={16}/></button></div>
      {unavailable > 0 && <small className="muted" role="status">{t("{0} 台主机不可用或尚不支持临时任务。", unavailable)}</small>}
      <fieldset disabled={busy || !!waiting}>
        <label>{t("任务内容")}<textarea value={text} onChange={event => setText(event.target.value)} rows={4} maxLength={100000} required/></label>
        <label>{t("任务名称（选填）")}<input value={title} onChange={event => setTitle(event.target.value)} maxLength={60}/></label>
        {initial.source?.botId && <label className="temporary-task-check"><input type="checkbox" checked={boundProject} onChange={event => { setBoundProject(event.target.checked); setModel(undefined); setEffort(initial.effort); }}/>{t("使用当前对话的工作区")}</label>}
        <div className="temporary-task-selectors">
          <label>{t("模型")}<select value={selectedModel ? modelKey : ""} onChange={event => { setModel(event.target.value); setEffort(initial.effort); }} required><option value="">{t("选择模型")}</option>{[...models].sort((a, b) => a[1].choice.model.localeCompare(b[1].choice.model)).map(([key, { choice, idle, eligible }]) => <option key={key} value={key}>{choice.model}{[...models.values()].filter(item => item.choice.model === choice.model).length > 1 ? ` · ${choice.engine}${choice.provider ? ` / ${choice.provider}` : ""}` : ""} · {t("{0} 个匹配 · {1} 个空闲", eligible.size, idle.size)}</option>)}</select></label>
          <label>{t("思考强度")}<select value={selectedEffort === undefined ? "" : `effort:${selectedEffort}`} onChange={event => setEffort(event.target.value.startsWith("effort:") ? effortValueSchema.parse(event.target.value.slice(7)) : undefined)} required><option value="">{t("选择思考强度")}</option>{effortChoices.map(level => <option key={level} value={`effort:${level}`}>{level || t("默认")}</option>)}</select></label>
        </div>
        <input ref={filePicker} type="file" multiple hidden onChange={event => { const files = Array.from(event.currentTarget.files ?? []); setLocalFiles(old => [...old, ...files]); event.currentTarget.value = ""; }}/>
        <button type="button" className="secondary" onClick={() => filePicker.current?.click()}><Paperclip size={15}/>{t("添加附件")}</button>
        {localFiles.map((file, index) => <label className="temporary-task-file" key={index}><span>{file.name}</span><button type="button" className="text-button" aria-label={t("移除 {0}", file.name)} onClick={() => setLocalFiles(old => old.filter((_, at) => at !== index))}>{t("移除")}</button></label>)}
        {initial.files?.map((file, index) => <label className="temporary-task-check" key={index}><input type="checkbox" checked={draftFiles.includes(file)} onChange={event => setDraftFiles(old => event.target.checked ? [...old, file] : old.filter(item => item !== file))}/>{t("附上 {0}", file.name)}</label>)}
        {initial.quote && <label className="temporary-task-check"><input type="checkbox" checked={includeQuote} onChange={event => setIncludeQuote(event.target.checked)}/>{t("附上引用消息的文字")}</label>}
        {!!quote?.attachments.length && <label className="temporary-task-check"><input type="checkbox" checked={includeQuoteFiles} onChange={event => setIncludeQuoteFiles(event.target.checked)}/>{t("附上引用消息的 {0} 个附件", quote.attachments.length)}</label>}
      </fieldset>
      {combination && <section className="temporary-task-matches" aria-label={t("匹配情况")}>
        <strong>{t("{0} · {1} · {2} 个匹配 · {3} 个空闲", combination.model, combination.effort || t("默认"), eligible.length, idle.length)}</strong>
        {selectedHost && selected && <>
          <p className="temporary-task-target">{t("预计接单：{0} / {1}", selectedHost.host.name, selectedHost.directory.bots.find(bot => bot.botId === selected.botId)?.name ?? "")}</p>
          <small>{selected.choice.isDefault ? t("默认组合") : t("可在新对话临时设置")} · {t("空闲")}</small>
        </>}
        {!!eligible.length && <small>{t("来自 {0} 台主机。主机上的 Bot 共享并发名额。", new Set(eligible.map(item => item.hostId)).size)}</small>}
        {!!matches.length && <details><summary>{t("查看 Bot 状态")}</summary><ul>{matches.map(item => {
          const directory = visibleDirectories.find(entry => entry.directory.hostId === item.hostId);
          const bot = directory?.directory.bots.find(entry => entry.botId === item.botId);
          return <li key={`${item.hostId}:${item.botId}`}><strong>{directory?.host.name} / {bot?.name}</strong><span>{item.reason ? temporaryReason(item.reason) : t("空闲")}{" · "}{item.choice.isDefault ? t("默认组合") : t("可在新对话临时设置")}</span>{directory && <small>{t("更新于 {0}", new Date(directory.directory.resources.capturedAt).toLocaleTimeString(locale))}</small>}</li>;
        })}</ul></details>}
        {!matches.length && <p>{t("没有符合此模型和思考强度的 Bot。")}</p>}
        {!!matches.length && !idle.length && !waiting && <p>{!eligible.length ? t("尚未开启自动接单")
          : canWait ? t("正在工作或没有空闲名额")
          : eligible.every(item => item.reason === eligible[0]?.reason) ? temporaryReason(eligible[0]!.reason!)
          : t("请展开查看各 Bot 暂时无法接单的原因。")}</p>}
      </section>}
      {!models.size && <p role="status">{reading ? t("正在读取接单情况…") : t("没有可读的模型组合。请检查主机连接和 Bot 的接单设置。")}</p>}
      {totalFiles > MESSAGE_ATTACHMENT_LIMIT && <p role="alert">{t("每个任务最多附上 {0} 个附件。", MESSAGE_ATTACHMENT_LIMIT)}</p>}
      {waiting && <p role="status">{t("正在等待空闲名额，有空位时自动提交。关闭此页即取消排队。")}</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        {waiting && <button type="button" className="secondary" onClick={() => setWaiting(undefined)}>{t("取消排队")}</button>}
        {!waiting && !busy && !selected && combination && canWait &&
          <button type="button" className="primary" disabled={!text.trim() || totalFiles > MESSAGE_ATTACHMENT_LIMIT}
            onClick={() => {
              setModel(modelKey);
              setEffort(combination.effort);
              setWaiting({ network: temporaryNetwork(source), key: modelKey, effort: combination.effort });
              setError("");
            }}>{t("排队等候")}</button>}
        {!waiting && manual && <button type="button" className="secondary" disabled={busy} onClick={() => manual(text)}>{t("指定 Bot")}</button>}
        {!waiting && (selected || !canWait) && <button type="submit" className="primary" disabled={busy || !selected || !text.trim() || totalFiles > MESSAGE_ATTACHMENT_LIMIT}>{busy ? t("正在核对任务…") : t("提交临时任务")}</button>}
      </footer>
      </>}
    </form>
  </CreationDialog>;
}
