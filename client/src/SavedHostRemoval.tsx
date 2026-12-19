import { useState } from "react";
import { clearWorkbenchBrowserData } from "./workbench-reset.js";
import { CreationDialog } from "./CreationDialog.js";
import { isElectron } from "./desktop-bridge.js";
import type { ConnectedHost, HostConnections } from "./host-connections.js";
import type { HostRegistry } from "./host-registry.js";
import { clearHostWakeConfig } from "./host-wake.js";
import { t } from "./i18n.js";
import type { ResetStep } from "./local-reset.js";
import { deleteNativeIdentity } from "./native.js";
import { clearHostPush } from "./notifications.js";
import { hostCleanupError } from "./pairing-state.js";
import { clearHostShares } from "./share-inbox.js";
import { unregisterHostNotifications } from "./unifiedpush.js";

/** Removes one saved host from this device, after saying what is lost. The
 * computer's page in settings asks for it; an interrupted removal continues. */
export function useSavedHostRemoval(registry: HostRegistry, pool: HostConnections) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [removal, setRemoval] = useState<{ entry: ConnectedHost; drafts?: number; queued?: number; /** The connection is stopped; only local cleanup is left. */ cleaning?: boolean }>();
  const [localOnly, setLocalOnly] = useState(false);
  async function inspect(entry: ConnectedHost) {
    setLocalOnly(false); setError("");
    try { const handle = await registry.open(entry.host.id); try { setRemoval({ entry, drafts: await handle.cache.draftCount(), queued: (await handle.cache.outbox()).length }); } finally { handle.cache.close(); } } catch { setRemoval({ entry }); }
  }
  async function remove(entry: ConnectedHost) {
    setBusy(true); setError(""); let step: ResetStep | undefined;
    try {
      const current = (await registry.list()).find((host) => host.id === entry.host.id); if (!current) { setRemoval(undefined); return; }
      if (current.state !== "removing") {
        const openCache = entry.connection && !entry.connection.cache.isClosed ? entry.connection.cache : undefined;
        const revoked = entry.connection?.isRevoked || !!(openCache && await openCache.identityRevoked(entry.connection!.identity));
        // Remote push removal must be acknowledged before credentials are fenced.
        // An already revoked identity cannot receive server push deliveries.
        const authenticated = entry.connection && (entry.connection.state.user || (openCache ? (await openCache.profiles()).user : undefined));
        if (!revoked && authenticated && !localOnly) { if (entry.connection?.state.status !== "online") throw new Error(t("请先连接此主机，以注销它的推送。其他主机仍可正常使用。")); await unregisterHostNotifications(entry.connection); }
        await registry.beginRemoval(entry.host.id);
      }
      // The page that asked may belong to this host and close with it, so this
      // dialog stays until the cleanup ends and is where a failure is shown.
      setRemoval(old => ({ ...old, entry, cleaning: true }));
      await pool.refresh();
      await registry.finishRemoval(entry.host.id, entry.host.registrationId, { shared: clearHostShares, push: clearHostPush, browser: (host, scopes) => clearWorkbenchBrowserData(host.publicKey, scopes), wake: host => clearHostWakeConfig(host.id), key: deleteNativeIdentity }, value => { step = value; });
      setRemoval(undefined);
    } catch (e) { setError(step ? hostCleanupError(step) : e instanceof Error ? e.message : t("操作失败")); } finally { setBusy(false); }
  }
  const start = (entry: ConnectedHost) => { setError(""); if (entry.host.state === "removing") void remove(entry); else void inspect(entry); };
  return { busy, error, start, dialog: removal && <CreationDialog title={t("从此设备移除「{0}」？", removal.entry.host.name)} close={() => setRemoval(undefined)} closeLabel={t("关闭确认")} busy={busy} showHost={false}>{!removal.cleaning && <><p>{t("将清除此主机的 {0} 份草稿和 {1} 条待发送内容。其他主机的数据保留。", removal.drafts ?? t("未知"), removal.queued ?? t("未知"))}</p><p className="muted">{removal.entry.connection?.state.status === "online" ? t("主机上的历史记录和设备授权不会删除。将先注销此主机的推送，再清理本地连接。") : t("此主机当前离线，无法确认远端注销。只有明确选择仅移除本机连接后才会继续。")}</p><p className="muted">{t("此主机正在进行的上传会取消，未发送的附件草稿、本机笔记和白板也会移除。笔记和白板仅存于本机，请先导出需要保留的内容。")}</p>{isElectron() && <p className="muted">{t("此设备上属于该主机的工作台网页登录状态和网站缓存也会清除。其他主机的网站数据保留。")}</p>}{removal.entry.connection?.state.status !== "online" && <label className="settings-row"><input type="checkbox" checked={localOnly} onChange={(event) => setLocalOnly(event.target.checked)}/>{t("仅移除本机连接；该主机的推送与授权未撤销，恢复连接后请在主机端撤销此设备。")}</label>}</>}{removal.cleaning && !error && <p role="status">{t("正在清理本机连接和缓存…")}</p>}{error && <p role="alert">{error}</p>}<footer className="network-actions"><button type="button" disabled={busy} onClick={() => setRemoval(undefined)}>{removal.cleaning ? t("关闭") : t("取消")}</button><button type="button" disabled={busy || !removal.cleaning && removal.entry.connection?.state.status !== "online" && !localOnly} className="text-danger" onClick={() => { void remove(removal.entry); }}>{busy ? t("处理中…") : removal.cleaning ? t("重试清理") : t("确认移除")}</button></footer></CreationDialog> };
}
