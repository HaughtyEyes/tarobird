import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { HostPlatformIcon } from "./HostSourceBadge.js";
import { RuntimeHostContext } from "./RuntimeHost.js";
import { ScreenControlPanel } from "./ScreenControlPanel.js";
import { screenOpenRequest, type ScreenOpenRequest } from "./screen-open-request.js";
import { t } from "./i18n.js";

type Host = { id: string; name: string; connection?: HubConnection };
type Target = { id: string; connection: HubConnection; entry: ScreenOpenRequest };

function available(connection?: HubConnection): connection is HubConnection {
  return !!connection && !connection.isClosed && !connection.isReadOnly && !connection.isAuthRejected && connection.state.status === "online";
}

function HostChoice({ host, choose }: { host: Host; choose: (host: Host) => void }) {
  const { connection } = host;
  const online = useSyncExternalStore(notify => connection?.subscribe(notify) ?? (() => {}), () => available(connection));
  return <button type="button" disabled={!online} onClick={() => choose(host)}>
    <HostPlatformIcon size={20} platform={connection?.state.hostPlatform}/>
    <span><strong>{host.name}</strong>{!online && <small>{t("未连接")}</small>}</span>
  </button>;
}

// The rail can be showing another Host's conversations. A screen click is
// always bound to the chosen connection and never switches the chat workspace.
export function useMobileScreenShortcut(active: boolean, hosts: Host[]) {
  const [target, setTarget] = useState<"choose" | Target>();
  const viewing = target && target !== "choose" ? target : undefined;
  const host = viewing && hosts.find(h => h.id === viewing.id && h.connection === viewing.connection);
  const close = () => setTarget(undefined);
  const valid = active && (!viewing || !!host);
  useLayoutEffect(() => {
    if (target && !valid) setTarget(undefined);
  }, [target, valid]);

  const choose = (choice: Host | undefined) => {
    const connection = choice?.connection;
    if (!choice || !available(connection)) { setTarget("choose"); return; }
    setTarget({ id: choice.id, connection, entry: screenOpenRequest(connection, true) });
  };
  // Never assume the first online Host is the one the user meant.
  const open = active ? (id?: string) => choose(id ? hosts.find(h => h.id === id) : hosts.length === 1 ? hosts[0] : undefined) : undefined;
  const dialog = active && target === "choose"
    ? <CreationDialog title={t("屏幕控制")} subtitle={t("请选择主机")} showHost={false} closeLabel={t("关闭")} close={close}>
        <div className="host-choices">{hosts.map(h => <HostChoice key={h.id} host={h} choose={choose}/>)}</div>
      </CreationDialog>
    : active && viewing && host
      ? <RuntimeHostContext.Provider value={host.name}>
          <ScreenControlPanel connection={viewing.connection} initialView={viewing.entry} close={close}/>
        </RuntimeHostContext.Provider>
      : null;
  return { open, dialog };
}
