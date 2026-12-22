import { useLayoutEffect, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { AgentAvatar } from "./AgentAvatar.js";
import { AvatarProvider, ConversationAvatar } from "./Avatar.js";
import { agentSignal } from "./agent-state.js";
import { unreadFor, unreadTargetId } from "./conversation-inbox.js";
import { shortcutKey, type ConversationShortcut } from "./desktop-conversation-shortcuts.js";
import { isDispatcher } from "./dispatcher.js";
import { t, useLocale } from "./i18n.js";
import { railPinName } from "./rail-pin-name.js";
import "./mobile-rail-pins.css";

const AVATAR = 28;
export type RailPin = Extract<ConversationShortcut, { kind: "conversation" }>;

/** Conversations kept in the phone rail: the same device-local pins as in the
 * desktop rail. Holding one opens the actions of its row in the list. */
export function MobileRailPins({ pins, list, showHostName, disabled, openActions }: {
  pins: readonly RailPin[];
  list: RefObject<HTMLUListElement | null>;
  showHostName: boolean;
  disabled?: boolean;
  openActions: (pin: HTMLElement) => void;
}) {
  useLocale();
  // As in the desktop rail, the end that hides more pins fades out.
  const [more, setMore] = useState({ up: false, down: false });
  const measure = () => {
    const node = list.current;
    if (!node) return;
    const up = node.scrollTop > 1, down = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
    setMore(last => last.up === up && last.down === down ? last : { up, down });
  };
  useLayoutEffect(() => {
    if (!list.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(list.current);
    measure();
    return () => observer.disconnect();
  }, [list, pins.length]);
  return <ul ref={list} className="mh-rail-pins" aria-label={t("固定的对话")} data-more-up={more.up || undefined} data-more-down={more.down || undefined} onScroll={measure}>
    {pins.map(pin => {
      const { host, conversation } = pin;
      const topics = conversation.parentId ? [] : host.conversations.filter(topic => topic.parentId === conversation.id && !topic.archived && !topic.hidden);
      const all = [conversation, ...topics];
      const unread = all.reduce((sum, chat) => sum + unreadFor(host.activity[chat.id]), 0);
      const title = conversation.title.trim() || t("未命名会话");
      const dispatchers = conversation.botIds.filter(id => isDispatcher(host.bots.find(bot => bot.id === id)));
      return <li key={shortcutKey(pin)}>
        <button type="button" className="mh-rail-pin" disabled={disabled} aria-haspopup="dialog"
          data-host-id={host.id} data-conversation-id={conversation.id}
          aria-label={[showHostName ? t("{0}（{1}）", title, host.name) : title, unread > 0 && t("{0} 条未读", String(unread))].filter(Boolean).join(" · ")}
          onContextMenu={(event: ReactMouseEvent<HTMLElement>) => { event.preventDefault(); openActions(event.currentTarget); }}
          onClick={() => host.open(unreadTargetId(conversation, topics, host.activity))}>
          <AvatarProvider connection={host.connection} conversations={host.conversations} directory={host.bots}>
            <AgentAvatar className="mh-avatar" size={AVATAR} signal={agentSignal(all.map(chat => host.activity[chat.id]))}
              dispatcher={conversation.type === "direct" && !conversation.parentId && dispatchers.length > 0}
              tickets={dispatchers.length ? { connection: host.connection, botIds: dispatchers, conversationIds: all.map(chat => chat.id) } : undefined}>
              <ConversationAvatar conversation={conversation} size={AVATAR}/>
              {unread > 0 && <span className="mh-badge" aria-hidden="true">{unread > 99 ? "99+" : unread}</span>}
            </AgentAvatar>
          </AvatarProvider>
          <span className="mh-rail-pin-name" aria-hidden="true">{railPinName(title)}</span>
        </button>
      </li>;
    })}
  </ul>;
}
