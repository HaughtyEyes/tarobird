import { useContext, useEffect, useRef, useState } from "react";
import { ExternalLink, Star } from "lucide-react";
import { invoke, isElectron, openDesktopUrl } from "./desktop-bridge.js";
import { BotMessageHostsContext, LocalHostKeyContext } from "./bot-message-hosts.js";
import { reserveInvitation } from "./project-invitation.js";
import { t } from "./i18n.js";

const repository = "https://github.com/cloveric/tarobird";
type Status = { mode: "direct"; login: string } | { mode: "browser" | "starred" | "checking" | "adding" | "failed" };

async function check(login?: string): Promise<Status> {
  try {
    const result = await invoke<Status>("desktop_project_star", login ? { login } : {});
    if (result.mode === "starred" || (!login && result.mode === "direct" && result.login)) return result;
  } catch { /* Browser handoff always needs its own click. */ }
  return { mode: "browser" };
}

export function ProjectStar({ dismiss, showStar = false }: { dismiss?: () => void; showStar?: boolean }) {
  const hosts = useContext(BotMessageHostsContext), local = useContext(LocalHostKeyContext);
  const busy = useRef(false);
  const [status, setStatus] = useState<Status>(() => ({ mode: isElectron() ? "checking" : "browser" }));
  useEffect(() => {
    if (!isElectron()) return;
    let current = true;
    void check().then(result => { if (current) setStatus(result); });
    return () => { current = false; };
  }, []);
  useEffect(() => {
    if (status.mode === "starred") dismiss?.();
  }, [dismiss, status.mode]);

  async function activate(event: React.MouseEvent) {
    // A fast failure must not turn the second click of a double-click into
    // consent to open a browser.
    if (busy.current || event.detail > 1) return;
    if (status.mode === "direct" && !event.nativeEvent.isTrusted) return;
    busy.current = true;
    if (!dismiss) void reserveInvitation(hosts, local);
    try {
      if (status.mode === "direct") {
        setStatus({ mode: "adding" });
        setStatus(await check(status.login));
      } else {
        await openDesktopUrl(repository);
        setStatus({ mode: "browser" });
        dismiss?.();
      }
    } catch { setStatus({ mode: "failed" }); }
    finally { busy.current = false; }
  }

  const waiting = status.mode === "checking" || status.mode === "adding";
  const web = status.mode === "browser" || status.mode === "failed";
  // Keep the account solely for the native recheck, never in the label or tooltip.
  const label = status.mode === "direct" ? t("在 GitHub 加星")
    : status.mode === "failed" ? t("未能打开 GitHub，点击重试")
    : status.mode === "starred" ? t("已在 GitHub 加星")
    : status.mode === "checking" ? t("正在检查 GitHub…")
    : status.mode === "adding" ? t("正在加星…") : t("打开 GitHub");
  // Skip the checking/checked flash for users who already starred the project.
  if (dismiss && (status.mode === "checking" || status.mode === "starred")) return null;
  return <button className={dismiss ? "project-star" : "project-star network-settings-option"} type="button"
    disabled={waiting || status.mode === "starred"} onClick={activate} title={repository}>
    {(!dismiss || showStar) && <Star size={dismiss ? 15 : 20} aria-hidden="true"/>}
    {dismiss ? <span>{label}</span> : <span><strong>{label}</strong><small>github.com/cloveric/tarobird</small></span>}
    {web && <ExternalLink size={dismiss ? 12 : 17} aria-hidden="true"/>}
  </button>;
}
