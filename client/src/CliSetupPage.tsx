import { Check, Copy, ExternalLink, RefreshCw, SquareTerminal } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { HostEngine } from "../../src/client-protocol/engine-settings.js";
import { BrandIcon } from "./BotName.js";
import { BrandMark } from "./BrandScenes.js";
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
  // The translation decides where the command stands in the sentence.
  const signIn = (engine.run.slashLogin ? t("运行 {0}，输入 /login 完成登录", "\n") : t("运行 {0}，按提示完成登录", "\n")).split("\n");
  const copied = (text: string) => copy?.text === text && !copy.failed;
  const copyText = (text: string) => { void writeClipboardText(text).then(() => setCopy({ text }), () => setCopy({ text, failed: true })); };
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); return () => request.current?.abort(); }, []);
  // In a low window the steps start below the fold: show those just asked for.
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
  const status = (id: HostEngine) => {
    const row = rows.find(item => item.id === id);
    return row?.platformUnsupported ? t("当前系统暂不支持") : row?.available ? t("已检测到") : t("未检测到");
  };
  return <main className="cli-setup-page"><div className="cli-setup-content">
    <header>
      <div>
        <p className="cli-setup-host"><BrandMark compact/>{t("引擎环境检查 · 当前主机 {0}", SETUP_PLATFORMS[host])}</p>
        <h1 ref={heading} tabIndex={-1}>{t("安装并登录一个 AI 命令行工具（CLI）")}</h1>
        <p>{t("TaroBird 不内置模型，只驱动本机 CLI 并沿用你的账号。以下 8 款均支持三大桌面系统，任选 1 款安装即可。")}</p>
      </div>
      <div className="cli-setup-platforms" role="group" aria-label={t("安装步骤对应的系统")}>
        {platforms.map(id => <button key={id} type="button" aria-pressed={platform === id} onClick={() => { setPlatform(id); setCopy(undefined); }}>{SETUP_PLATFORMS[id]}</button>)}
      </div>
    </header>
    <div className="cli-setup-grid" role="group" aria-label={t("支持的 AI 命令行工具")}>
      {order.map(id => { const item = CLI_SETUP[id], active = id === selected;
        return <button key={id} type="button" data-engine={id} aria-pressed={active} aria-controls={detail} onClick={() => { setSelected(id); setCopy(undefined); setChosen(count => count + 1); }}>
          <span className="cli-setup-name"><Mark engine={id}/><strong>{label(id)}</strong><em>{t(item.method)}</em><small>{item.command} · {t(item.vendor)}</small></span>
          <span className="cli-setup-note">{t(item.note)}</span>
          <span className="cli-setup-foot"><span>{active ? t("已选中 · 查看下方步骤") : t(item.foot)}</span><span>{status(id)}</span></span>
        </button>; })}
    </div>
    <section ref={steps} id={detail} className="cli-setup-detail" aria-labelledby={`${detail}-title`}>
      <div className="cli-setup-steps">
        <h2 id={`${detail}-title`}><Mark engine={selected}/>{t("安装 {0}（{1}）", label(selected), SETUP_PLATFORMS[platform])}</h2>
        <p><strong>{t("前提：")}</strong>{t(engine.before)}</p>
      </div>
      <div className="cli-setup-command">
        {command && <><p><span>{t(engine.method === "npm" ? "npm 安装命令" : "官方安装命令")}</span><code>{engine.command}</code></p>
        <div><code>{command}</code><button type="button" className="secondary" onClick={() => copyText(command)}>
          {copied(command) ? <Check size={14} aria-hidden="true"/> : <Copy size={14} aria-hidden="true"/>}{copied(command) ? t("已复制") : t("复制")}</button></div></>}
        {copy?.failed && <p role="alert" className="error-text">{t("复制失败，请选择文字后复制。")}</p>}
      </div>
      <button type="button" className="secondary cli-setup-docs" onClick={() => { void openDesktopUrl(engine.docs).catch(() => undefined); }}>{t("打开官网文档")}<ExternalLink size={14} aria-hidden="true"/></button>
      <ol><li>{command ? platform === "win32" ? t("复制命令，在 PowerShell 中执行") : t("复制命令，在系统终端执行") : t("打开官网文档，按对应系统安装")}</li><li>{signIn[0]}<span className="cli-setup-run"><code>{run}</code><button type="button" aria-label={copied(run) ? t("已复制") : t("复制登录命令")} onClick={() => copyText(run)}>{copied(run) ? <Check size={13} aria-hidden="true"/> : <Copy size={13} aria-hidden="true"/>}</button></span>{signIn[1]}</li><li>{t("点击下方「装好了，重新检测」")}</li></ol>
    </section>
    <footer>
      <p className="cli-setup-notice" role="status">{checking ? t("正在检测这台电脑上的 CLI…") : !online ? t("连接中断，恢复后可重新检测。")
      : notice === "missing" ? t("还没有检测到可用的 CLI。请确认安装已完成，或指定程序路径。") : notice === "failed" ? t("这次检测没有完成，请重试。") : ""}</p>
      {state.customAgentsAvailable && <button type="button" className="secondary" disabled={!online} onClick={() => setDialog("agent")}><SquareTerminal size={15} aria-hidden="true"/>{t("添加其他 CLI（ACP）")}</button>}
      <button type="button" className="cli-setup-path" disabled={!online} onClick={() => setDialog("path")}>{t("已安装但未检测到？指定程序路径")}</button>
      <button type="button" className="secondary cli-setup-skip" onClick={skip}>{t("先跳过，进入界面")}</button>
      <button type="button" className="primary" disabled={checking || !online} onClick={() => void check(true)}><RefreshCw size={15} className={checking ? "spin" : undefined} aria-hidden="true"/>{t("装好了，重新检测")}</button>
    </footer>
  </div>
  {dialog === "agent" && <CustomAgentRegistrationDialog connection={connection} close={() => setDialog(undefined)} onSaved={() => { setDialog(undefined); void check(false); }}/>}
  {dialog === "path" && <CreationDialog title={t("指定程序路径")} close={() => setDialog(undefined)} closeLabel={t("返回")} back busy={pathsBusy} className="bot-setup cli-setup-paths">
    <EngineSettings connection={connection} active allowBackgroundReads onBusy={setPathsBusy} onDetected={ids => { if (ids.length) found(); }} onSaved={() => { setDialog(undefined); void check(false); }}/>
  </CreationDialog>}
  </main>;
}
