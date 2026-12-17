import { useRef, useState, useSyncExternalStore } from "react";
import { Monitor } from "lucide-react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { LoadBalancingPreferences } from "../../src/client-protocol/host-balancer.js";
import { AvatarProvider } from "./Avatar.js";
import { BotReferences } from "./BotReferences.js";
import { HostPlatformIcon } from "./HostSourceBadge.js";
import { RuntimeHostContext } from "./RuntimeHost.js";
import { CreationDialog } from "./CreationDialog.js";
import { NewBot } from "./NewBot.js";
import { NewConversation } from "./NewConversation.js";
import { AutoHostDialog } from "./AutoHostDialog.js";
import type { IntegrationFeature } from "./IntegrationRecommendations.js";
import type { ConnectedHost } from "./host-connections.js";
import type { Bot, HubConnection } from "./connection.js";
import { t, useLocale } from "./i18n.js";
import "./desktop-creation.css";

export type CreationTarget = { kind: "bot" | "direct"; registration?: string; botId?: string; auto?: boolean };
type CreationProps = {
  initial: CreationTarget;
  hosts: ConnectedHost[];
  localHostKey?: string;
  loadBalancing?: LoadBalancingPreferences;
  recentAssignments: readonly string[];
  onAssigned: (id: string) => void;
  close: () => void;
  onCreated: (hostId: string, conversation: Conversation) => void;
  onSetup: (hostId: string, bot: Bot, features: IntegrationFeature[]) => void;
};

function canChoose(entry: ConnectedHost, kind: CreationTarget["kind"]) {
  const { host, connection } = entry;
  return host.state === "ready" && connection && !connection.isClosed && !connection.isReadOnly
    && connection.state.status === "online" && (kind !== "bot" || connection.state.user?.role === "owner");
}

function HostChoice({ entry, kind, pressed, select }: {
  entry: ConnectedHost; kind: CreationTarget["kind"]; pressed: boolean; select: () => void;
}) {
  const { host, connection } = entry;
  const state = useSyncExternalStore(notify => connection?.subscribe(notify) ?? (() => {}), () => connection?.state);
  const available = canChoose(entry, kind);
  const hint = available ? t("{0} 个 Bot", state!.bots.length)
    : state?.status === "online" && kind === "bot" && state.user?.role !== "owner" ? t("需要管理员权限") : t("离线");
  return <button type="button" aria-pressed={pressed} disabled={!available} onClick={select} title={host.name}>
    <HostPlatformIcon platform={state?.hostPlatform} size={20}/>
    <span><strong>{host.name}</strong><small>{hint}</small></span>
  </button>;
}

/** Keep the text draft across hosts, but never carry a Bot ID, workspace, CLI,
 * permission, or mutation receipt across registration boundaries. */
export function DesktopCreation({ initial, hosts, localHostKey, loadBalancing, recentAssignments, onAssigned, close, onCreated, onSetup }: CreationProps) {
  useLocale();
  const [kind, setKind] = useState(initial.kind);
  const [auto, setAuto] = useState(!!initial.auto);
  const [registration, setRegistration] = useState(() => {
    const preferred = hosts.find(item => item.host.registrationId === initial.registration);
    if (initial.botId || (preferred && canChoose(preferred, initial.kind))) return initial.registration;
    return hosts.find(item => canChoose(item, initial.kind))?.host.registrationId ?? initial.registration;
  });
  const [title, setTitle] = useState("");
  const [name, setName] = useState("");
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const entry = hosts.find(item => item.host.registrationId === registration);
  const connection = entry?.connection;
  const live = useRef(connection);
  live.current = connection;
  const state = useSyncExternalStore(notify => connection?.subscribe(notify) ?? (() => {}), () => connection?.state);
  const draft = { value: title, change: setTitle };
  const rail = <><legend>{t("运行主机")}</legend>
    <div className="creation-host-list">
      {hosts.map(item => <HostChoice key={item.host.registrationId} entry={item} kind={kind}
        pressed={!auto && item === entry} select={() => { setRegistration(item.host.registrationId); setAuto(false); }}/>)}
    </div>
    {kind === "direct" && (hosts.length > 1 || auto) && <div className="creation-auto-host">
      <button type="button" aria-pressed={auto} onClick={() => setAuto(true)}><Monitor size={18} aria-hidden="true"/>{t("自动选择主机")}</button>
    </div>}
  </>;
  if (auto) return <AutoHostDialog hosts={hosts} loadBalancing={loadBalancing} recentAssignments={recentAssignments}
    onAssigned={onAssigned} onCreated={onCreated} close={close} onManualHost={() => setAuto(false)}
    desktop={{ rail, title, setTitle, manual: () => setAuto(false) }}/>;
  if (!entry || !connection || !state || entry.host.state !== "ready" || connection.isReadOnly
    || (kind === "bot" && state.status === "online" && state.user?.role !== "owner")) {
    return <CreationDialog title={kind === "bot" ? t("新建 Bot") : t("新建对话")} close={close} hostRail={rail}>
      <p className="creation-help">{state?.status === "online" ? t("需要管理员权限") : t("所选主机当前不在线，请重新选择或改为手动选择。")}</p>
    </CreationDialog>;
  }
  const { host } = entry;
  const created = (conversation: Conversation) => {
    if (live.current === connection && !connection.isClosed && !connection.isReadOnly) onCreated(host.id, conversation);
  };
  const startChat = async (bot: Bot, target: HubConnection) => {
    if (opening || target !== live.current || target.isReadOnly || target.isClosed) return;
    setOpening(true); setError("");
    try {
      created(await target.createConversation({ v: 1, type: "conversation.create", conversationType: "direct", botIds: [bot.id],
        title: t("与 {0} 的新对话", bot.name).slice(0, 256), titleFromFirstPrompt: true, clientActionId: `first_${bot.id}` }));
    } catch {
      setError(t("暂未收到创建结果，请重试。重试会继续同一次创建。"));
    } finally { setOpening(false); }
  };
  return <RuntimeHostContext.Provider value={host.name} key={host.registrationId}>
    <AvatarProvider connection={connection} conversations={[]} directory={state.bots}>
      <BotReferences bots={state.bots}>
        {kind === "direct"
          ? <NewConversation desktopPicker hostRail={rail} titleDraft={draft} hostName={host.name} connection={connection} bots={state.bots}
            request={{ kind: "direct", botId: initial.registration === registration ? initial.botId : undefined }}
            close={close} newBot={() => setKind("bot")} created={created}/>
          : <NewBot desktopPicker hostRail={rail} nameDraft={{ value: name, change: setName }} hostName={host.name}
            localHost={!!localHostKey && host.publicKey === localHostKey} connection={connection} close={close}
            chat={bot => void startChat(bot, connection)} chatBusy={opening} chatError={error}
            setup={(bot, features) => onSetup(host.id, bot, features)}/>}
      </BotReferences>
    </AvatarProvider>
  </RuntimeHostContext.Provider>;
}
