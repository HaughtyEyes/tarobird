import { Check, Copy, ExternalLink, RefreshCw, SquareTerminal } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { HostEngine } from "../../src/client-protocol/engine-settings.js";
import { BrandIcon } from "./BotName.js";
import { CLI_SETUP, detectClis, SETUP_PLATFORMS, type EngineRows, type SetupPlatform } from "./cli-setup.js";
import { writeClipboardText } from "./clipboard-write.js";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { CustomAgentRegistrationDialog } from "./CustomAgentsSettings.js";
import { openDesktopUrl } from "./desktop-bridge.js";
import { EngineSettings } from "./EngineSettings.js";
import { t, useLocale } from "./i18n.js";
import { resolveModelBrand } from "./model-brand.js";
import { NEW_BOT_ENGINE_LABELS } from "./new-bot-hints.js";
import "./cli-setup.css";

const order = Object.keys(NEW_BOT_ENGINE_LABELS).filter((id): id is HostEngine => id in CLI_SETUP);
const platforms = Object.keys(SETUP_PLATFORMS) as SetupPlatform[];
// The command line under the name already says `omp`.
const label = (id: HostEngine) => id === "omp" ? "oh-my-pi" : NEW_BOT_ENGINE_LABELS[id];

function Mark({ engine }: { engine: HostEngine }) {
  const brand = resolveModelBrand({ engine })?.brand;
  return <span className="cli-setup-mark" data-model-brand={brand}>{brand ? <BrandIcon brand={brand}/> : <SquareTerminal size={18} aria-hidden="true"/>}</span>;
}

/** First run on a host without any supported CLI. It explains the vendors' own
 * installers; it installs nothing and promises no one-click installation. */
export function CliSetupPage({ connection, rows: initial, found, skip }: {
  connection: HubConnection; rows: EngineRows; found: () => void; skip: () => void;
}) {
  useLocale();
  const state = useSyncExternalStore(listener => connection.subscribe(listener), () => connection.state);
  const host = state.hostPlatform && state.hostPlatform in SETUP_PLATFORMS ? state.hostPlatform as SetupPlatform : "darwin";
  const [rows, setRows] = useState(initial), [platform, setPlatform] = useState(host), [selected, setSelected] = useState<HostEngine>("claude");
  const [checking, setChecking] = useState(false), [notice, setNotice] = useState<"missing" | "failed">(), [copy, setCopy] = useState<{ text: string; failed?: true }>();
  const [dialog, setDialog] = useState<"agent" | "path">(), [pathsBusy, setPathsBusy] = useState(false);
  const [chosen, setChosen] = useState(0), steps = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null), request = useRef<AbortController>(undefined), detail = useId();
  const online = state.status === "online", engine = CLI_SETUP[selected];
  const system = platform === "win32" ? "win32" : "unix", command = engine.install[system], run = engine.run[system];
  const copied = (text: string) => copy?.text === text && !copy.failed;
  const copyText = (text: string) => { void writeClipboardText(text).then(() => setCopy({ text }), () => setCopy({ text, failed: true })); };
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); return () => request.current?.abort(); }, []);
  // In a narrow window the steps follow the list: show those just asked for.
  useLayoutEffect(() => {
    if (chosen) steps.current?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [chosen]);
  useEffect(() => {
    if (!copy || copy.failed) return;
    const timer = setTimeout(() => setCopy(undefined), 2000); return () => clearTimeout(timer);
  }, [copy]);
  const check = async (refresh: boolean) => {
    request.current?.abort();
    const current = request.current = new AbortController();
    setChecking(true); setNotice(undefined);
    try {
      const result = await detectClis(connection, refresh, current.signal);
      if (current.signal.aborted) return;
      if (result.usable) { found(); return; }
      setRows(result.rows); setNotice("missing");
    } catch { if (!current.signal.aborted) setNotice("failed"); }
    finally { if (request.current === current) setChecking(false); }
  };
  const commandBox = (text: string, name: string) => <div className="cli-setup-code"><code>{text}</code><button type="button" aria-label={copied(text) ? t("已复制") : name} title={copied(text) ? t("已复制") : name} onClick={() => copyText(text)}>
    {copied(text) ? <Check size={15} aria-hidden="true"/> : <Copy size={15} aria-hidden="true"/>}</button></div>;
  const docs = (className: string) => <button type="button" className={className} onClick={() => { void openDesktopUrl(engine.docs).catch(() => undefined); }}>{t("打开官网文档")}<ExternalLink size={13} aria-hidden="true"/></button>;
  return <main className="cli-setup-page"><div className="cli-setup-content">
    <header>
      <h1 ref={heading} tabIndex={-1}>{t("安装并登录一个 AI 命令行工具（CLI）")}</h1>
      <p>{t("TaroBird 不内置模型，直接用你电脑上的 CLI 和账号。任选一款装好就行。")}</p>
    </header>
    <div className="cli-setup-body">
    <div className="cli-setup-grid" role="group" aria-label={t("支持的 AI 命令行工具")}>
      {order.map(id => { const row = rows.find(item => item.id === id);
        return <button key={id} type="button" data-engine={id} aria-pressed={id === selected} aria-controls={detail} onClick={() => { setSelected(id); setCopy(undefined); setChosen(count => count + 1); }}>
          <Mark engine={id}/><strong>{label(id)}</strong><small>{row?.platformUnsupported ? t("当前系统暂不支持") : row?.available ? t("已检测到") : t(CLI_SETUP[id].vendor)}</small>
        </button>; })}
    </div>
    <section ref={steps} id={detail} className="cli-setup-detail" aria-labelledby={`${detail}-title`}>
      <header>
        <h2 id={`${detail}-title`}><Mark engine={selected}/>{label(selected)}</h2>
        <div className="cli-setup-platforms" role="group" aria-label={t("安装步骤对应的系统")}>
          {platforms.map(id => <button key={id} type="button" aria-pressed={platform === id} onClick={() => { setPlatform(id); setCopy(undefined); }}>{SETUP_PLATFORMS[id]}</button>)}
        </div>
      </header>
      <p className="cli-setup-before">{t(engine.before)}</p>
      <ol>
        <li><h3>{command ? platform === "win32" ? t("在 PowerShell 里安装") : t("在终端里安装") : t("从官网下载安装")}</h3>{command ? commandBox(command, t("复制安装命令")) : docs("secondary")}</li>
        <li><h3>{engine.run.slashLogin ? t("运行后输入 /login 登录") : t("运行并按提示登录")}</h3>{commandBox(run, t("复制登录命令"))}</li>
      </ol>
      {copy?.failed && <p role="alert" className="error-text">{t("复制失败，请选择文字后复制。")}</p>}
      {command && docs("cli-setup-link")}
    </section>
    </div>
    <footer>
      <p className="cli-setup-notice" role="status">{checking ? t("正在检测这台电脑上的 CLI…") : !online ? t("连接中断，恢复后可重新检测。")
      : notice === "missing" ? t("还没有检测到可用的 CLI。请确认安装已完成，或指定程序路径。") : notice === "failed" ? t("这次检测没有完成，请重试。") : ""}</p>
      <button type="button" className="cli-setup-link" disabled={!online} onClick={() => setDialog("path")}>{t("装过了但没检测到？")}</button>
      {state.customAgentsAvailable && <button type="button" className="cli-setup-link" disabled={!online} onClick={() => setDialog("agent")}>{t("用其他 CLI（ACP）")}</button>}
      <button type="button" className="cli-setup-skip" onClick={skip}>{t("先跳过")}</button>
      <button type="button" className="primary" disabled={checking || !online} onClick={() => void check(true)}><RefreshCw size={15} className={checking ? "spin" : undefined} aria-hidden="true"/>{t("装好了，重新检测")}</button>
    </footer>
  </div>
  {dialog === "agent" && <CustomAgentRegistrationDialog connection={connection} close={() => setDialog(undefined)} onSaved={() => { setDialog(undefined); void check(false); }}/>}
  {dialog === "path" && <CreationDialog title={t("指定程序路径")} close={() => setDialog(undefined)} closeLabel={t("返回")} back busy={pathsBusy} className="bot-setup cli-setup-paths">
    <EngineSettings connection={connection} active allowBackgroundReads onBusy={setPathsBusy} onDetected={ids => { if (ids.length) found(); }} onSaved={() => { setDialog(undefined); void check(false); }}/>
  </CreationDialog>}
  </main>;
}
