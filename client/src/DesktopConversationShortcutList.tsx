import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AgentAvatar } from "./AgentAvatar.js";
import { Avatar, AvatarProvider, ConversationAvatar } from "./Avatar.js";
import { DesktopMenu } from "./DesktopMenu.js";
import { modernSidebarAvatarSize } from "./Sidebar.js";
import { agentSignal } from "./agent-state.js";
import { botAgentSignal } from "./conversation-inbox.js";
import { shortcutKey, type BotShortcutTarget, type ConversationShortcut } from "./desktop-conversation-shortcuts.js";
import type { DesktopToolShortcut } from "./DesktopToolShortcuts.js";
import { useRailShortcutDrag } from "./use-rail-shortcut-drag.js";
import { isDispatcher } from "./dispatcher.js";
import { t } from "./i18n.js";

export function DesktopConversationShortcutList({ shortcuts, currentHostId, currentConversationId, showHostName, dropTarget, collapsed, unpin, revealBot, reorder, tools = [], unpinTool }: {
  shortcuts: ConversationShortcut[];
  currentHostId: string;
  currentConversationId: string;
  showHostName: boolean;
  dropTarget: RefObject<HTMLDivElement | null>;
  collapsed: boolean;
  reorder: (keys: string[]) => void;
  tools?: DesktopToolShortcut[];
  unpinTool?: (id: string) => void;
  revealBot: (bot: BotShortcutTarget) => void;
  unpin: (item: ConversationShortcut) => Promise<void>;
}) {
  const size = modernSidebarAvatarSize;
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ up: false, down: false });
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ key: string; point: { x: number; y: number } }>();
  const target = menu && shortcuts.find(item => shortcutKey(item) === menu.key);
  const toolTarget = menu && tools.find(item => item.id === menu.key);
  const hasTarget = !!(target || toolTarget);
  const drag = useRailShortcutDrag({
    viewport, keys: shortcuts.map(shortcutKey), enabled: !collapsed, onMove: reorder, onStart: () => setMenu(undefined),
  });
  const openMenu = (key: string, element: HTMLButtonElement, point?: { x: number; y: number }) => {
    const bounds = element.getBoundingClientRect();
    trigger.current = element;
    setMenu({ key, point: point ?? { x: bounds.right, y: bounds.top } });
  };
  const menuBindings = (key: string): Pick<React.ComponentProps<"button">, "aria-haspopup" | "aria-expanded" | "aria-controls" | "onContextMenu" | "onKeyDown"> => ({
    "aria-haspopup": "menu",
    "aria-expanded": menu?.key === key,
    "aria-controls": menu?.key === key ? menuId : undefined,
    onContextMenu: event => {
      event.preventDefault(); event.stopPropagation();
      openMenu(key, event.currentTarget, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
    },
    onKeyDown: event => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      openMenu(key, event.currentTarget);
    },
  });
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
  useLayoutEffect(() => { if (collapsed || !hasTarget) setMenu(undefined); }, [collapsed, hasTarget]);
  const scrollBy = (direction: number) => {
    const node = viewport.current;
    if (node) node.scrollBy({ top: direction * Math.max(size + 20, node.clientHeight * .7), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  const hasShortcuts = !!(shortcuts.length || tools.length);
  return <div ref={dropTarget} className="desktop-rail-shortcuts" data-has-shortcuts={hasShortcuts || undefined} data-reordering={drag.active || undefined}
    data-scroll-up={scroll.up || undefined} data-scroll-down={scroll.down || undefined}>
    <div ref={viewport} className="desktop-rail-shortcut-viewport" role={hasShortcuts ? "group" : undefined} aria-label={tools.length ? t("固定的快捷方式") : shortcuts.length ? t("固定的对话") : undefined} onScroll={measure}>
      <div ref={content} className="desktop-rail-shortcut-list">
        {tools.map(tool => <button key={tool.id} type="button" className="desktop-rail-item desktop-rail-tool-shortcut"
          data-tool-shortcut={tool.id} aria-label={tool.label} title={tool.run ? tool.label : t("{0}（当前不可用）", tool.label)}
          aria-disabled={!tool.run || undefined} {...menuBindings(tool.id)} onClick={() => { setMenu(undefined); tool.run?.(); }}>
          {tool.icon}<span>{tool.label}</span>
        </button>)}
        {shortcuts.map(item => {
          const { host, id, kind } = item;
          const conversation = kind === "conversation" ? item.conversation : undefined;
          const name = kind === "bot" ? item.bot.name : item.conversation.title;
          const key = shortcutKey(item);
          const current = currentHostId === host.id && currentConversationId === conversation?.id;
          const descendants = conversation?.type === "group" && !conversation.parentId ? host.conversations.filter(child => child.parentId === conversation.id && !child.archived && !child.hidden) : [];
          const dispatcherIds = conversation?.botIds.filter(id => isDispatcher(host.bots.find(bot => bot.id === id))) ?? [];
          const title = showHostName ? t("{0}（{1}）", name, host.name) : name;
          return <button key={key} type="button" className="desktop-rail-shortcut"
            data-shortcut-host-id={host.id} data-shortcut-conversation-id={conversation?.id} data-shortcut-bot-id={kind === "bot" ? id : undefined}
            title={title} aria-label={kind === "bot" ? t("查看 {0} 的对话", title) : title} aria-current={current ? "page" : undefined}
            data-shortcut-key={key} data-insert={drag.insertion?.key === key ? drag.insertion.after ? "after" : "before" : undefined}
            {...menuBindings(key)}
            onPointerDown={kind === "conversation" ? event => drag.onPointerDown(event, key) : undefined}
            onPointerMove={drag.onPointerMove} onPointerUp={drag.onPointerUp}
            onPointerCancel={drag.onPointerCancel} onLostPointerCapture={drag.onPointerCancel}
            onDragStart={event => { if (kind === "conversation") event.preventDefault(); }}
            onClick={event => {
              if (drag.suppressClick(key, event.detail)) return;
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
    {scroll.up && <button type="button" className="desktop-rail-shortcut-scroll is-up" aria-label={tools.length ? t("向上滚动快捷方式") : t("向上滚动固定对话")} onClick={() => scrollBy(-1)}><i aria-hidden="true"/></button>}
    {scroll.down && <button type="button" className="desktop-rail-shortcut-scroll is-down" aria-label={tools.length ? t("向下滚动快捷方式") : t("向下滚动固定对话")} onClick={() => scrollBy(1)}><i aria-hidden="true"/></button>}
    {!collapsed && menu && hasTarget && <DesktopMenu id={menuId} label={toolTarget ? t("快捷方式操作") : target?.kind === "bot" ? t("Bot 操作") : t("对话操作")} open point={menu.point} placement="down-start"
      trigger={trigger} close={() => setMenu(undefined)} portalTarget={dropTarget.current?.closest(".host-workspace")}>
      <button type="button" role="menuitem" onClick={() => {
        const next = trigger.current?.nextElementSibling ?? trigger.current?.previousElementSibling;
        const nav = dropTarget.current?.closest(".desktop-nav-rail");
        if (toolTarget) unpinTool?.(toolTarget.id);
        const saved = target ? unpin(target) : Promise.resolve();
        void saved.then(() => {
          if (document.activeElement !== trigger.current && document.activeElement !== document.body) return;
          if (next instanceof HTMLElement && next.isConnected) next.focus({ preventScroll: true });
          else nav?.querySelector<HTMLElement>(".desktop-rail-item[aria-pressed=true], .desktop-rail-settings")?.focus({ preventScroll: true });
        }).catch(() => undefined);
      }}>{t("取消固定")}</button>
    </DesktopMenu>}
  </div>;
}
