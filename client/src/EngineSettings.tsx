import { ChevronRight, Folder, Monitor, RefreshCw, TriangleAlert } from "lucide-react";
import { BrandIcon } from "./BotName.js";
import { resolveModelBrand } from "./model-brand.js";
import { Fragment, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ENGINE_SETTINGS_REPAIR_HINT, engineSettingsSchema, type EngineDiscoveryRule, type EngineSettingsState, type HostEngine } from "../../src/client-protocol/engine-settings.js";
import type { HubConnection } from "./connection.js";
import { RuntimeHostContext } from "./RuntimeHost.js";
import { SettingsGroupHeading } from "./SettingsParts.js";
import { HubHttpError } from "./http-error.js";
import { timeoutSignal } from "./abort-signals.js";
import { t, useLocale } from "./i18n.js";
import { CustomAgentsSettings } from "./CustomAgentsSettings.js";
import "./engine-settings.css";

const labels: Record<HostEngine, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", kimi: "Kimi", deepseek: "DeepSeek", pi: "Pi", omp: "oh-my-pi (omp)", opencode: "OpenCode" };
function ruleLabel(source: "setting" | "environment" | "auto", rule?: EngineDiscoveryRule | null): string {
  if (source === "setting") return "手动指定";
  if (source === "environment") return "主机环境变量";
  switch (rule) {
    case "auto-discovered": return "自动发现（已记住）";
    case "login-shell": return "自动检测 · 登录 Shell";
    case "package-manager": return "自动检测 · 包管理器全局目录";
    case "windows-registry": return "自动检测 · Windows 注册表 PATH";
    case "path": return "自动检测 · 主机 PATH";
    case "known-directory": return "自动检测 · 常见安装目录";
    default: return "自动检测";
  }
}
type EngineRow = EngineSettingsState["engines"][number];

function pathProblem(engine: EngineRow) {
  if (engine.platformUnsupported || engine.available) return;
  if (engine.override) return t("手动路径失效");
  if (engine.source === "environment") return t("环境变量路径失效");
  if (engine.danglingLinks?.length) return t("软链接失效");
}

function shortSource(engine: EngineRow) {
  if (engine.source !== "auto") return t(ruleLabel(engine.source));
  switch (engine.rule) {
    case "path": return t("主机 PATH");
    case "login-shell": return t("登录 Shell");
    case "windows-registry": return t("注册表 PATH");
    case "known-directory": return t("常见目录");
    case "package-manager": return t("包管理器");
    case "auto-discovered": return t("已记住");
    default: return t("自动检测");
  }
}

function EngineSummary({ engine, open, locked, controls, toggle }: {
  engine: EngineRow; open: boolean; locked: boolean; controls: string; toggle: () => void;
}) {
  const brand = resolveModelBrand({ engine: engine.id })?.brand;
  const issue = pathProblem(engine);
  const version = engine.version?.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)(?=\s|$)/)?.[1] ?? engine.version;
  return <button type="button" className="engine-summary engine-grid" aria-expanded={open} aria-controls={controls}
    aria-disabled={locked || undefined} onClick={() => { if (!locked) toggle(); }}>
    <span className="engine-name" data-model-brand={brand}>
      {brand && <BrandIcon brand={brand}/>}{engine.id === "omp" ? "oh-my-pi" : labels[engine.id]}
    </span>
    {issue ? <span className="engine-problem"><TriangleAlert size={16} aria-hidden="true"/>{issue}</span> : <>
      <span className="engine-version" title={engine.version || (engine.available ? t("重新检测可读取版本") : undefined)}>{version || "—"}</span>
      <span className="engine-source" title={t(ruleLabel(engine.source, engine.rule))}>{shortSource(engine)}</span>
      <span className={engine.available ? "engine-status detected" : "engine-status"}>
        {engine.platformUnsupported ? t("当前系统暂不支持") : engine.available ? t("已检测到") : t("未检测到")}
      </span>
    </>}
    <ChevronRight size={16} className="engine-chevron" aria-hidden="true"/>
  </button>;
}

export function EngineSettings({ connection, active, overview = false, allowBackgroundReads = false, onBusy, onReading, onDirty, onSaved, onDetected }: { connection: HubConnection; active: boolean; overview?: boolean; allowBackgroundReads?: boolean; onBusy?: (busy: boolean) => void; onReading?: (reading: boolean) => void; onDirty?: (dirty: boolean) => void; onSaved?: () => void; /** Engines the host reported as present in a completed read (not a save). */ onDetected?: (available: HostEngine[]) => void }) {
  useLocale(); const host = useContext(RuntimeHostContext);
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const owner = state.user?.role === "owner", online = state.status === "online", supported = state.engineSettingsAvailable === true;
  const [view, setView] = useState<EngineSettingsState>(), [editing, setEditing] = useState<HostEngine>(), [draft, setDraft] = useState("");
  const region = useId();
  const [expanded, setExpanded] = useState<Partial<Record<HostEngine, boolean>>>({});
  const [confirmAdopt, setConfirmAdopt] = useState<HostEngine>();
  const [operation, setOperation] = useState<"read" | "save">();
  const busy = operation !== undefined;
  const [customReading, setCustomReading] = useState(false);
  const [customBusy, setCustomBusy] = useState(false), [error, setError] = useState(""), [needsRead, setNeedsRead] = useState(false), [saved, setSaved] = useState(false);
  const [feedbackEngine, setFeedbackEngine] = useState<HostEngine>();
  const inputRef = useRef<HTMLInputElement>(null), editButtons = useRef(new Map<HostEngine, HTMLButtonElement>());
  const refreshButton = useRef<HTMLButtonElement>(null), recoveryButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<{ target: HostEngine | "refresh" | "recovery"; from?: HTMLButtonElement }>(undefined);
  useEffect(() => {
    if (!active) { returnFocus.current = undefined; return; }
    if (busy) return;
    const pendingFocus = returnFocus.current;
    returnFocus.current = undefined;
    const focused = document.activeElement;
    // Disabling the read button may drop browser focus to the body. If focus
    // has moved to another control in the meantime, leave it where it is.
    if (pendingFocus?.from && focused && focused !== pendingFocus.from && focused !== document.body) return;
    const target = pendingFocus?.target;
    const button = target === "recovery" ? recoveryButton.current : editing ? inputRef.current : target === "refresh" ? refreshButton.current : target ? editButtons.current.get(target) : undefined;
    // Focus scrolling also reveals recovery without jumping to the panel top.
    button?.focus();
  }, [active, editing, busy]);
  const cancelEdit = () => { returnFocus.current = needsRead ? { target: "recovery" } : editing ? { target: editing } : undefined; setEditing(undefined); if (!needsRead) setError(""); };
  const flight = useRef<symbol | undefined>(undefined), generation = useRef(0);
  // A read can finish after the parent re-rendered; always call its latest callback.
  const detected = useRef(onDetected); detected.current = onDetected;
  const dirty = owner && supported && editing !== undefined && draft.trim() !== (view?.engines.find(engine => engine.id === editing)?.override ?? "");
  // Preferences and Bot creation allow navigation during reads.
  // Saves keep their guard until receipt verification finishes.
  const blockParent = customBusy || (busy && (!allowBackgroundReads || operation === "save"));
  const reading = operation === "read" || customReading;
  useEffect(() => { onBusy?.(blockParent); return () => onBusy?.(false); }, [blockParent, onBusy]);
  useEffect(() => { onReading?.(reading); return () => onReading?.(false); }, [reading, onReading]);
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [dirty, onDirty]);
  useLayoutEffect(() => {
    // Invalidate pending results during the commit that changes the host or permission.
    const invalidate = () => { generation.current++; flight.current = undefined; };
    invalidate();
    setOperation(undefined);
    setExpanded({});
    setView(undefined);
    setEditing(undefined);
    setConfirmAdopt(undefined);
    setDraft("");
    returnFocus.current = undefined;
    setError("");
    setNeedsRead(false);
    setSaved(false);
    setFeedbackEngine(undefined);
    return invalidate;
  }, [connection, owner, supported]);
  const read = (requestId?: string, forceRefresh?: boolean) => connection.http(`/api/settings/engines?includePi=1&includeOmp=1&includeOpenCode=1${requestId ? `&requestId=${encodeURIComponent(requestId)}` : ""}${forceRefresh ? "&refresh=1" : ""}`, { signal: timeoutSignal(20_000) }).then(engineSettingsSchema.parse);
  async function refresh(focusAfter?: { target: HostEngine | "refresh"; from: HTMLButtonElement }, forceRefresh = false) {
    if (flight.current || !owner || !online || !supported) return;
    const current = generation.current, token = Symbol();
    const target = focusAfter?.target;
    flight.current = token;
    setOperation("read");
    setSaved(false);
    setConfirmAdopt(undefined);
    setFeedbackEngine(target === "refresh" ? undefined : target);
    try {
      const value = await read(undefined, forceRefresh);
      if (current !== generation.current) return;
      setView(value);
      if (forceRefresh) setExpanded(prev => {
        const next = { ...prev };
        for (const row of value.engines) if (pathProblem(row)) delete next[row.id];
        return next;
      });
      if (target && target !== "refresh") setExpanded(prev => ({ ...prev, [target]: true }));
      returnFocus.current = focusAfter;
      setEditing(undefined);
      setError("");
      setNeedsRead(false);
      detected.current?.(value.engines.filter(engine => engine.available).map(engine => engine.id));
    } catch (cause) {
      if (current !== generation.current) return;
      setError(cause instanceof HubHttpError && cause.code === "engine_settings_unavailable" ? ENGINE_SETTINGS_REPAIR_HINT : "读取失败，请重新读取。");
      setNeedsRead(true);
      returnFocus.current = focusAfter ? { target: "recovery", from: focusAfter.from } : undefined;
    }
    finally { if (flight.current === token) { flight.current = undefined; if (current === generation.current) setOperation(undefined); } }
  }
  useEffect(() => { if (active && !view && !needsRead) void refresh(); }, [connection, active, online, supported, owner, view, needsRead]);
  async function save(engine: HostEngine, value: string | null) {
    if (!view || flight.current || !online || !owner || needsRead) return;
    const current = generation.current, token = Symbol(), command = { engine, path: value, revision: view.revision, requestId: crypto.randomUUID() };
    flight.current = token; setOperation("save"); setSaved(false); setError(""); setFeedbackEngine(engine);
    try {
      await connection.http("/api/settings/engines?includePi=1&includeOmp=1&includeOpenCode=1", { method: "PUT", signal: timeoutSignal(15_000), body: JSON.stringify(command) });
      const next = await read(command.requestId);
      if (current !== generation.current) return;
      if (next.receipt?.requestId !== command.requestId || next.receipt.revision !== next.revision || next.engines.find(item => item.id === engine)?.override !== value) throw new Error("unconfirmed");
      setView(next); setExpanded(prev => ({ ...prev, [engine]: true })); returnFocus.current = { target: engine }; setEditing(undefined); setConfirmAdopt(undefined); setSaved(true); onSaved?.();
    } catch (cause) {
      if (current !== generation.current) return;
      const code = cause instanceof HubHttpError ? cause.code : "";
      if (code === "engine_settings_unavailable") { setError(ENGINE_SETTINGS_REPAIR_HINT); setNeedsRead(true); returnFocus.current = { target: "recovery" }; }
      else if (code === "engine_path_absolute_required") setError("请填写主机上的完整绝对路径，不要填写命令参数或添加引号。");
      else if (code === "engine_path_unavailable") setError("该路径不是主机上可执行的文件，请检查位置和执行权限。");
      else { setError("保存结果未确认或设置已变化，请重新读取后再操作。"); setNeedsRead(true); returnFocus.current = { target: "recovery" }; }
    } finally { if (flight.current === token) { flight.current = undefined; if (current === generation.current) setOperation(undefined); } }
  }
  const recoveryFor = (engine: HostEngine) => error && feedbackEngine === engine && <div className="engine-path-recovery"><p className="settings-warning" role="alert">{t(error)}</p>{needsRead && <button ref={recoveryButton} type="button" className="secondary" disabled={busy || !online} onClick={event => void refresh({ target: engine, from: event.currentTarget })}>{t(editing === engine ? "放弃修改并重新读取" : "重新读取")}</button>}</div>;
  const refreshControl = (!error || feedbackEngine === undefined) && <button ref={error ? recoveryButton : refreshButton} type="button" className="secondary engine-refresh" disabled={busy || !online || (dirty && !needsRead)} onClick={event => void refresh({ target: "refresh", from: event.currentTarget }, true)}>{overview && <RefreshCw size={15} aria-hidden="true"/>}{allowBackgroundReads && operation === "read" && view ? t("正在读取…") : t(error ? "重新读取" : "重新检测")}</button>;
  const toolbar = overview && <div className="engine-toolbar">
    <h3>{t("引擎程序")}</h3>
    {host && <span className="engine-host muted"><Monitor size={15} aria-hidden="true"/><span title={host}>{host}</span></span>}
    {owner && supported && refreshControl}
  </div>;
  if (!owner) return <div className="engine-settings">{toolbar}<p className="settings-note muted">{t("仅主机所有者可以查看和修改引擎路径。")}</p></div>;
  const rows = view?.engines ?? [];
  const problems = overview ? rows.filter(pathProblem) : [];
  const engines = problems.length ? [...problems, ...rows.filter(row => !pathProblem(row))] : rows;
  return <div className={overview ? "engine-settings engine-overview" : "engine-settings"} aria-busy={busy || undefined}>
    {overview ? <>
      {toolbar}
      {view && <p className="settings-note muted engine-count" role="status">
        <span>{t("已检测到 {0} 个引擎。", rows.filter(engine => engine.available).length)}</span>
        {problems.length > 0 && <span>{t("{0} 个路径需要检查。", problems.length)}</span>}
        <span>{t("检测结果不代表登录状态。")}</span>
      </p>}
      {error && feedbackEngine === undefined && <p className="settings-warning" role="alert">{t(error)}</p>}
    </> : <>
      <SettingsGroupHeading scope="host" host={host}>{t("引擎程序路径")}</SettingsGroupHeading>
      <p className="settings-note muted">{t("路径属于运行 Bot 的主机，不是当前手机或电脑。检测到程序不代表已完成登录。")}</p>
    </>}
    {!supported ? <p role="status">{t("请更新主机以使用此设置。")}</p> : <>
      {!online && <p role="status">{t("连接恢复后即可操作")}</p>}
      {!overview && <p className="settings-note muted">{t("保存后，新启动的 Bot 使用新路径；已运行的 Bot 请在空闲后重启。不会中断当前任务。")}</p>}
      {view?.shellProbeStatus === "timeout" && <p className="settings-note muted" role="status">{t("登录 Shell 探测超时，已回退到主机常规目录规则。")}</p>}
      <div className="engine-path-list">{view && engines.map((engine, index) => {
        const danglingLinks = engine.danglingLinks ?? [];
        const problem = overview && pathProblem(engine);
        const brokenManual = !!problem && !!engine.override;
        const terminalExecutable = (!engine.override || brokenManual) && engine.terminalExecutable !== engine.override ? engine.terminalExecutable : undefined;
        const mustShow = editing === engine.id || (feedbackEngine === engine.id && !!error);
        const open = !overview || mustShow || confirmAdopt === engine.id || (expanded[engine.id] ?? !!problem);
        const controls = `${region}-${engine.id}`;
        return <Fragment key={engine.id}>
          {overview && index === problems.length && <div className="engine-grid engine-columns" aria-hidden="true">
            <span>{t("引擎")}</span><span className="engine-version">{t("版本")}</span><span className="engine-source">{t("路径来源")}</span><span>{t("状态")}</span>
          </div>}
          <section className={problem ? "engine-path-card engine-attention" : "engine-path-card"} aria-label={labels[engine.id]}>
            {overview ? <EngineSummary engine={engine} open={open} controls={controls} locked={mustShow || busy} toggle={() => {
              setExpanded(prev => ({ ...prev, [engine.id]: !open }));
              if (confirmAdopt === engine.id) setConfirmAdopt(undefined);
            }}/> : <div className="engine-path-heading"><strong>{labels[engine.id]}</strong><span className={engine.available ? "muted" : "settings-warning"}>{engine.platformUnsupported ? t("当前系统暂不支持") : engine.available ? t("已检测到 CLI") : t("未检测到 CLI")}</span></div>}
            <div className="engine-path-details" id={controls} hidden={!open}>
              {engine.platformUnsupported ? <p className="settings-note muted">{t("此引擎暂不支持在当前主机系统上运行。")}</p> : <>
              {!brokenManual && <p className="engine-path-source">
                <span>{t(ruleLabel(engine.source, engine.rule))}</span>
                {engine.version && <span className="engine-path-version">{t("版本：{0}", engine.version)}</span>}
              </p>}
              <div className="engine-location">
                {brokenManual && <span className="muted">{t("原路径")}</span>}
                <code className="engine-path-value">{engine.executable ?? (engine.source !== "auto" ? engine.command : t("尚未找到可执行文件"))}</code>
              </div>
              {danglingLinks.length > 0 && <div className="engine-path-dangling-list">
                {danglingLinks.map((link, idx) => <p key={`${idx}:${link.linkPath}`} className={engine.available ? "engine-path-dangling-note muted" : "engine-path-dangling-warn"}>
                  {engine.available ? t("已跳过失效软链接：{0} 指向的 {1} 已不存在", link.linkPath, link.targetPath) : t("{0} 指向的 {1} 已不存在", link.linkPath, link.targetPath)}
                </p>)}
              </div>}
              {terminalExecutable && editing !== engine.id && <div className={brokenManual ? "engine-location" : "engine-path-terminal-diff"}>
                {brokenManual ? <span className="muted">{t("终端找到")}</span> : <p className="engine-path-terminal-label">{t(!engine.available ? "主机默认 PATH 未找到，但终端可找到：" : engine.executable !== terminalExecutable ? "主机与终端找到的路径不同，终端路径为：" : "由终端登录 Shell 的 PATH 发现（不在主机默认 PATH 中），可固定保存为手动路径：")}</p>}
                <code className="engine-path-value">{terminalExecutable}</code>
              </div>}
              {brokenManual && editing !== engine.id && <p className="settings-note muted">{t("请检查文件位置和执行权限。如果程序在外接硬盘上，请确认硬盘已连接。")}</p>}
              {terminalExecutable && confirmAdopt === engine.id && <div className="engine-path-adopt-confirm">
                  <p className="settings-note">{t("确认采用终端路径 {0}？将保存为该引擎的固定路径。", terminalExecutable)}</p>
                  <div className="engine-path-actions">
                    <button type="button" className="primary" disabled={busy || !online || needsRead} onClick={() => void save(engine.id, terminalExecutable)}>{t("确认采用")}</button>
                    <button type="button" className="secondary" disabled={busy} onClick={() => { setConfirmAdopt(undefined); if (!needsRead) setError(""); }}>{t("取消")}</button>
                  </div>
              </div>}
              {saved && feedbackEngine === engine.id && <p className="engine-path-feedback" role="status">{t("已保存并核实。")}</p>}
              {editing !== engine.id && recoveryFor(engine.id)}
              {editing === engine.id ? <div className="engine-path-editor">
                <label>{t("CLI 程序路径")}<input ref={inputRef} aria-label={`${labels[engine.id]} ${t("CLI 程序路径")}`} value={draft} disabled={busy || needsRead} maxLength={4096} spellCheck={false} autoCapitalize="none" autoCorrect="off" placeholder={engine.executable ?? (view.platform === "win32" ? "C:\\Tools\\engine.cmd" : "/opt/tools/engine")} onChange={event => { setDraft(event.target.value); if (!needsRead) setError(""); }} onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); event.stopPropagation(); cancelEdit(); return; } if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); if (draft.trim()) void save(engine.id, draft.trim()); } }}/></label>
                <p className="settings-note muted">{t("填写完整程序路径，不含参数或外层引号。清除手动路径后，将重新使用主机环境变量或自动检测。")}</p>
                {recoveryFor(engine.id)}
                <div className="engine-path-actions"><button type="button" className="primary" disabled={busy || !online || needsRead || !draft.trim()} onClick={() => void save(engine.id, draft.trim())}>{t("保存路径")}</button><button type="button" className="secondary" disabled={busy} onClick={cancelEdit}>{t("取消")}</button></div>
              </div> : (!overview || confirmAdopt !== engine.id) && <div className="engine-path-actions">
                {terminalExecutable && confirmAdopt !== engine.id && <button type="button" className={brokenManual ? "primary" : "secondary"} disabled={busy || !online || needsRead || !!editing} onClick={() => { setConfirmAdopt(engine.id); setSaved(false); setError(""); }}>{t("采用终端路径")}</button>}
                <button type="button" className="secondary" ref={button => { if (button) editButtons.current.set(engine.id, button); else editButtons.current.delete(engine.id); }} disabled={busy || !online || needsRead || !!editing} onClick={() => { setConfirmAdopt(undefined); setEditing(engine.id); setDraft(engine.override ?? ""); setSaved(false); setError(""); }}>{t("指定路径")}</button>{engine.override && <button type="button" className="secondary" disabled={busy || !online || needsRead || !!editing} onClick={() => void save(engine.id, null)}>{t("清除手动路径")}</button>}</div>}
              </>}
            </div>
          </section>
        </Fragment>;
      })}</div>
      {!view && !error && online && <p role="status">{t("正在读取…")}</p>}
      {view && <details className="engine-path-diagnostics"><summary>{overview && <Folder size={16} aria-hidden="true"/>}{t("查看主机搜索目录")}{overview && <ChevronRight size={15} aria-hidden="true"/>}</summary><ul>{view.searchPaths.map((directory, index) => <li key={`${index}:${directory}`}><code>{directory}</code></li>)}</ul></details>}
      {overview && view && <p className="settings-note muted">{t("展开引擎可查看或指定主机路径。保存后，新启动的 Bot 使用新路径，已运行的 Bot 请在空闲后重启。")}</p>}
      {!overview && error && feedbackEngine === undefined && <p className="settings-warning" role="alert">{t(error)}</p>}
      {!overview && refreshControl}
    </>}
    <CustomAgentsSettings connection={connection} active={active} allowBackgroundReads={allowBackgroundReads} onBusy={setCustomBusy} onReading={onReading ? setCustomReading : undefined} onSaved={onSaved}/>
  </div>;
}
