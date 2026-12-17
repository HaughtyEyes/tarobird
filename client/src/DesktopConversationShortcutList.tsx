import { useContext, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AgentAvatar } from "./AgentAvatar.js";
import { Avatar, AvatarProvider, ConversationAvatar } from "./Avatar.js";
import { DesktopMenu } from "./DesktopMenu.js";
import { CompactSidebarAvatarContext, sidebarConversationAvatarSize } from "./Sidebar.js";
import { agentSignal } from "./agent-state.js";
import { botAgentSignal } from "./conversation-inbox.js";
import type { BotShortcutTarget, ConversationShortcut } from "./desktop-conversation-shortcuts.js";
import { isDispatcher } from "./dispatcher.js";
import { t } from "./i18n.js";

export function DesktopConversationShortcutList({ shortcuts, currentHostId, currentConversationId, showHostName, dropTarget, collapsed, inboxAvatars, unpin, revealBot }: {
  shortcuts: ConversationShortcut[];
  currentHostId: string;
  currentConversationId: string;
  showHostName: boolean;
  dropTarget: RefObject<HTMLDivElement | null>;
  collapsed: boolean;
  inboxAvatars: boolean;
  revealBot: (bot: BotShortcutTarget) => void;
  unpin: (item: ConversationShortcut) => Promise<void>;
}) {
  const size = sidebarConversationAvatarSize(useContext(CompactSidebarAvatarContext), inboxAvatars);
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ up: false, down: false });
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ key: string; point: { x: number; y: number } }>();
  const keyFor = ({ host, kind, id }: ConversationShortcut) => JSON.stringify([host.id, kind, id]);
  const target = menu && shortcuts.find(item => keyFor(item) === menu.key);
  const openMenu = (item: ConversationShortcut, element: HTMLButtonElement, point?: { x: number; y: number }) => {
    const bounds = element.getBoundingClientRect();
    trigger.current = element;
    setMenu({ key: keyFor(item), point: point ?? { x: bounds.right, y: bounds.top } });
  };
  const measure = () => {
    const element = viewport.current;
    if (!element) return;
    const up = element.scrollTop > 1;
    const down = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
    setScroll(last => last.up === up && last.down === down ? last : { up, down });
  };
  useLayoutEffect(() => {
    if (!viewport.current || !content.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport.current);
    observer.observe(content.current);
    measure();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => { if (collapsed || !target) setMenu(undefined); }, [collapsed, !!target]);
  const scrollBy = (direction: number) => {
    const node = viewport.current;
    if (node) node.scrollBy({ top: direction * Math.max(size + 20, node.clientHeight * .7), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  return <div ref={dropTarget} className="desktop-rail-shortcuts" data-has-shortcuts={shortcuts.length > 0 || undefined}
    data-scroll-up={scroll.up || undefined} data-scroll-down={scroll.down || undefined}>
    <div ref={viewport} className="desktop-rail-shortcut-viewport" role={shortcuts.length ? "group" : undefined} aria-label={shortcuts.length ? t("固定的对话") : undefined} onScroll={measure}>
      <div ref={content} className="desktop-rail-shortcut-list">
        {shortcuts.map(item => {
          const { host, id, kind } = item;
          const conversation = kind === "conversation" ? item.conversation : undefined;
          const name = kind === "bot" ? item.bot.name : item.conversation.title;
          const key = keyFor(item);
          const current = currentHostId === host.id && currentConversationId === conversation?.id;
          const descendants = conversation?.type === "group" && !conversation.parentId ? host.conversations.filter(child => child.parentId === conversation.id && !child.archived && !child.hidden) : [];
          const dispatcherIds = conversation?.botIds.filter(id => isDispatcher(host.bots.find(bot => bot.id === id))) ?? [];
          const title = showHostName ? t("{0}（{1}）", name, host.name) : name;
          return <button key={key} type="button" className="desktop-rail-shortcut"
            data-shortcut-host-id={host.id} data-shortcut-conversation-id={conversation?.id} data-shortcut-bot-id={kind === "bot" ? id : undefined}
            title={title} aria-label={kind === "bot" ? t("查看 {0} 的对话", title) : title} aria-current={current ? "page" : undefined} aria-haspopup="menu"
            aria-expanded={menu?.key === key} aria-controls={menu?.key === key ? menuId : undefined}
            onContextMenu={event => {
              event.preventDefault(); event.stopPropagation();
              openMenu(item, event.currentTarget, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
            }}
            onKeyDown={event => {
              if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
              event.preventDefault();
              openMenu(item, event.currentTarget);
            }}
            onClick={() => {
              setMenu(undefined);
              if (kind === "bot") revealBot({ connection: host.connection, id });
              else host.open(id);
            }}>
            <AvatarProvider connection={host.connection} conversations={host.conversations} directory={host.bots}>
              {item.kind === "bot" ? <AgentAvatar className="desktop-rail-shortcut-avatar" size={size}
                signal={botAgentSignal(host, id)} dispatcher={isDispatcher(item.bot)}
                tickets={isDispatcher(item.bot) ? { connection: host.connection, botId: id } : undefined}>
                <Avatar kind="bot" id={id} name={name} size={size}/>
              </AgentAvatar> : <AgentAvatar className="desktop-rail-shortcut-avatar" size={size}
                signal={agentSignal([host.activity[id], ...descendants.map(child => host.activity[child.id])])}
                dispatcher={item.conversation.type === "direct" && !item.conversation.parentId && dispatcherIds.length > 0}
                tickets={dispatcherIds.length ? { connection: host.connection, botIds: dispatcherIds, conversationIds: [id, ...descendants.map(child => child.id)] } : undefined}>
                <ConversationAvatar conversation={item.conversation} size={size}/>
              </AgentAvatar>}
            </AvatarProvider>
            <span className="desktop-rail-shortcut-name">{name}</span>
          </button>;
        })}
      </div>
    </div>
    {scroll.up && <button type="button" className="desktop-rail-shortcut-scroll is-up" aria-label={t("向上滚动固定对话")} onClick={() => scrollBy(-1)}><i aria-hidden="true"/></button>}
    {scroll.down && <button type="button" className="desktop-rail-shortcut-scroll is-down" aria-label={t("向下滚动固定对话")} onClick={() => scrollBy(1)}><i aria-hidden="true"/></button>}
    {!collapsed && menu && target && <DesktopMenu id={menuId} label={target.kind === "bot" ? t("Bot 操作") : t("对话操作")} open point={menu.point} placement="down-start"
      trigger={trigger} close={() => setMenu(undefined)} portalTarget={dropTarget.current?.closest(".host-workspace")}>
      <button type="button" role="menuitem" onClick={() => {
        const next = trigger.current?.nextElementSibling ?? trigger.current?.previousElementSibling;
        const nav = dropTarget.current?.closest(".desktop-nav-rail");
        void unpin(target).then(() => {
          if (document.activeElement !== trigger.current && document.activeElement !== document.body) return;
          if (next instanceof HTMLElement && next.isConnected) next.focus({ preventScroll: true });
          else nav?.querySelector<HTMLElement>(".desktop-rail-item[aria-pressed=true], .desktop-rail-settings")?.focus({ preventScroll: true });
        }).catch(() => undefined);
      }}>{t("取消固定")}</button>
    </DesktopMenu>}
  </div>;
}
