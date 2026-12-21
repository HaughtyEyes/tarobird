import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { Conversation } from "../../src/client-protocol/index.js";
import { AvatarProvider } from "./Avatar.js";
import { BotReferences } from "./BotReferences.js";
import { ConversationList } from "./ConversationList.js";
import { CreationDialog } from "./CreationDialog.js";
import type { ConnectedHost } from "./host-connections.js";
import { t } from "./i18n.js";
import { nativePluginHost } from "./native-plugins.js";
import { handlePluginRequest, pluginBinding, usablePluginHosts, type PluginBinding, type PluginHostRequest } from "./plugin-conversations.js";
import "./plugin-conversation-picker.css";

/** Answers chat requests from native plugins with this page's own connections. */
export function PluginConversationBridge({ entries, localHostKey, ready }: {
  entries: readonly ConnectedHost[]; localHostKey?: string; ready: boolean;
}) {
  const latest = useRef({ entries, localHostKey }); latest.current = { entries, localHostKey };
  const [picking, setPicking] = useState<PluginHostRequest>();
  const chooser = useRef<string | undefined>(undefined);
  const native = nativePluginHost();
  useEffect(() => {
    if (!native) return;
    let active = true;
    const stop = native.listen(request => {
      if (!ready) { native.answer(request.id, { ok: false, code: "host_unavailable" }); return; }
      if (request.kind === "pick") {
        if (chooser.current) { native.answer(request.id, { ok: false, code: "chooser_busy" }); return; }
        chooser.current = request.id; setPicking(request); return;
      }
      void handlePluginRequest(request, () => usablePluginHosts(latest.current.entries, latest.current.localHostKey),
        target => !window.dispatchEvent(new CustomEvent("tarocub-navigate", { detail: target, cancelable: true })))
        .catch(() => ({ ok: false as const, code: request.kind === "dispatch" ? "unknown" : "conversation_unavailable" }))
        .then(result => { if (active) native.answer(request.id, result); });
    });
    return () => {
      active = false; stop();
      if (chooser.current) native.answer(chooser.current, { ok: false, code: "cancelled" });
      chooser.current = undefined; setPicking(undefined);
    };
  }, [native, ready]);
  if (!picking || !native || !ready) return null;
  const finish = (result?: PluginBinding) => {
    if (chooser.current !== picking.id) return;
    chooser.current = undefined; setPicking(undefined);
    native.answer(picking.id, result ? { ok: true, result } : { ok: false, code: "cancelled" });
  };
  return <PluginConversationPicker name={picking.plugin?.name ?? ""} entries={usablePluginHosts(entries, localHostKey)} finish={finish}/>;
}

function PluginConversationPicker({ name, entries, finish }: { name: string; entries: ConnectedHost[]; finish: (result?: PluginBinding) => void }) {
  const [chosenHost, setHost] = useState("");
  const [selection, select] = useState("");
  const [query, setQuery] = useState("");
  const [directory, setDirectory] = useState<{ hostId: string; conversations: Conversation[] }>();
  const [failed, setFailed] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const entry = entries.find(item => item.host.id === chosenHost) ?? entries[0];
  const connection = entry?.connection, hostId = entry?.host.id;
  useEffect(() => {
    if (!connection || !hostId) return;
    let active = true;
    void connection.cache.conversations().then(conversations => {
      if (active) setDirectory({ hostId, conversations });
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [connection, hostId]);
  const needle = query.trim().toLocaleLowerCase();
  const rows = entry && directory?.hostId === hostId
    ? directory.conversations.filter(conversation => pluginBinding(entry, conversation)
      && (!needle || conversation.title.toLocaleLowerCase().includes(needle)
        || connection?.state.bots.some(bot => conversation.botIds.includes(bot.id) && bot.name.toLocaleLowerCase().includes(needle))))
    : [];
  const selected = rows.find(item => item.id === selection);
  return <CreationDialog title={t("为「{0}」选择会话", name)} showHost={false} closeLabel={t("取消选择会话")}
    className="plugin-conversation-picker" close={() => finish()} initialFocus={search}>
    {entries.length > 1 && <label>{t("主机")} <select value={hostId} onChange={event => {
      setHost(event.target.value); select(""); setFailed(false);
    }}>{entries.map(item => <option key={item.host.id} value={item.host.id}>{item.host.name}</option>)}</select></label>}
    <label className="search-box plugin-conversation-search"><Search size={16} aria-hidden="true"/><input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)}
      placeholder={t("搜索会话或 Bot")} aria-label={t("搜索会话或 Bot")}/></label>
    {connection && rows.length > 0 ? <AvatarProvider connection={connection} conversations={rows}><BotReferences bots={connection.state.bots}>
      <ConversationList connection={connection} layout="conversations" filtered={!!needle} conversations={rows} bots={connection.state.bots} selected={selection}
        activity={{}} pins={[]} showGlobalPins={false} select={select} newChat={() => {}} openBotCapabilities={() => {}}/>
    </BotReferences></AvatarProvider> : <p role="status">{!connection ? t("暂无已连接的主机") : failed ? t("无法读取会话")
      : directory?.hostId === hostId ? t("没有找到 Bot 在线的单人会话") : t("正在读取会话…")}</p>}
    <footer><button type="button" className="primary" disabled={!entry || !selected}
      onClick={() => { if (entry && selected) finish(pluginBinding(entry, selected)); }}>{t("使用此会话")}</button></footer>
  </CreationDialog>;
}
