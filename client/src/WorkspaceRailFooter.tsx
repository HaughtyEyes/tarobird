import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Download, ExternalLink, RefreshCw } from "lucide-react";
import { cliUpdatesSchema, type CliUpdates } from "../../src/client-protocol/cli-updates.js";
import type { HostEngine } from "../../src/client-protocol/engine-settings.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { useConnectionSelection } from "./connection-selection.js";
import type { HubConnection } from "./connection.js";
import { openDesktopUrl } from "./desktop-bridge.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { t, useLocale } from "./i18n.js";
import { nativePlatform } from "./native.js";
import { formatEngineDisplayName } from "./workspace-visuals.js";
import "./cli-updates.css";

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const UPDATES_ROUTE = "/api/settings/engines/updates";

// Only app-owned URLs can open a browser. Hosts provide versions, never destinations.
const UPDATE_DOCS: Partial<Record<HostEngine, string>> = {
  codex: "https://github.com/openai/codex",
  omp: "https://github.com/can1357/oh-my-pi",
};

function canCheckCliUpdates(connection: HubConnection): boolean {
  const { status, user, cliUpdatesAvailable } = connection.state;
  return status === "online" && user?.role === "owner" && cliUpdatesAvailable === true && !connection.isReadOnly;
}

/** This mounts only inside the active conversation rail. CPU and memory have their own lifecycle. */
export function WorkspaceRailFooter({ connection, hostName, resources }: {
  connection: HubConnection;
  hostName: string;
  resources?: ReactNode;
}) {
  useLocale();
  const platform = nativePlatform();
  const desktop = platform === "macos" || platform === "windows";
  const { ready } = useConnectionSelection(connection, host => ({ ready: desktop && canCheckCliUpdates(host) }));
  const [result, setResult] = useState<{ connection: HubConnection; updates: CliUpdates["updates"] }>();
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const refresh = useRef<() => void>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    setResult(undefined);
    setOpen(false);
    setChecking(false);
    if (!ready) return;

    const scope = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastAttempt: number | undefined;
    let inFlight = false;

    async function check(force = false) {
      if (inFlight || scope.signal.aborted || document.hidden || !canCheckCliUpdates(connection)) return;
      inFlight = true;
      lastAttempt = Date.now();
      setChecking(true);
      try {
        const signal = anySignal([scope.signal, timeoutSignal(30_000)]);
        const raw = await connection.http(force ? `${UPDATES_ROUTE}?refresh=1` : UPDATES_ROUTE, { signal });
        const { updates } = cliUpdatesSchema.parse(raw);
        if (signal.aborted || !canCheckCliUpdates(connection)) return;
        setResult({ connection, updates });
        if (!updates.length) setOpen(false);
      } catch {
        if (!scope.signal.aborted) {
          setResult(undefined);
          setOpen(false);
        }
      } finally {
        inFlight = false;
        if (!scope.signal.aborted) {
          setChecking(false);
          schedule();
        }
      }
    }

    function schedule() {
      clearTimeout(timer);
      if (scope.signal.aborted || document.hidden || inFlight) return;
      const remaining = lastAttempt === undefined ? 0 : lastAttempt + CHECK_INTERVAL_MS - Date.now();
      if (remaining <= 0) void check();
      else timer = setTimeout(schedule, remaining);
    }

    refresh.current = () => { void check(true); };
    document.addEventListener("visibilitychange", schedule);
    // Let React finish effect setup before starting the request, including development replays.
    queueMicrotask(schedule);
    return () => {
      scope.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
      refresh.current = undefined;
    };
  }, [connection, ready]);

  const updates = ready && result?.connection === connection ? result.updates : undefined;
  const count = updates?.length ?? 0;
  if (!resources && !count) return null;

  const label = count === 1 ? t("1 个 CLI 更新") : t("{0} 个 CLI 更新", count);
  return (
    <footer className="workspace-rail-footer">
      {resources}
      {!!count && (
        <>
          <button
            ref={trigger}
            type="button"
            className="cli-updates-trigger"
            aria-label={label}
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            title={label}
            onClick={() => setOpen(value => !value)}
          >
            <Download size={14} aria-hidden="true"/>
            <span className="cli-updates-full" aria-hidden="true">{label}</span>
            <span className="cli-updates-compact" aria-hidden="true">{count}</span>
          </button>
          {open && (
            <DesktopMenuPortalContext.Provider value={true}>
              <DesktopMenu
                id={menuId}
                label={t("CLI 更新")}
                open
                close={() => setOpen(false)}
                trigger={trigger}
                placement="up-end"
                className="cli-updates-panel"
              >
                <div className="cli-updates-panel-header">
                  <div>
                    <h3>{t("CLI 更新")}</h3>
                    <p title={hostName}>{t("主机：{0}", hostName)}</p>
                  </div>
                  <button
                    type="button"
                    className="cli-updates-action"
                    data-menu-keep
                    aria-disabled={checking}
                    onClick={() => refresh.current?.()}
                  >
                    <RefreshCw size={13} aria-hidden="true"/>
                    <span>{checking ? t("正在检查…") : t("重新检查")}</span>
                  </button>
                </div>
                <ul className="cli-updates-list">
                  {updates?.map(({ engine, installed, latest }) => {
                    const name = formatEngineDisplayName(engine) ?? engine;
                    const url = UPDATE_DOCS[engine];
                    return (
                      <li key={engine}>
                        <span>
                          <strong>{name}</strong>
                          <small dir="ltr">{installed} → {latest}</small>
                        </span>
                        {url && (
                          <button
                            type="button"
                            className="cli-updates-action"
                            aria-label={t("查看 {0} 的 CLI 更新指南", name)}
                            title={t("查看 {0} 的 CLI 更新指南", name)}
                            onClick={() => { void openDesktopUrl(url).catch(() => undefined); }}
                          >
                            <ExternalLink size={14} aria-hidden="true"/>
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </DesktopMenu>
            </DesktopMenuPortalContext.Provider>
          )}
        </>
      )}
    </footer>
  );
}
