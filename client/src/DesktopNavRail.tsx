import { useContext, type ReactNode, type RefObject } from "react";
import { Bot, ChevronLeft, History, LayoutGrid, MessageSquare, PanelsTopLeft, Settings, User } from "lucide-react";
import { Avatar } from "./Avatar.js";
import { DesktopMenuPortalContext } from "./DesktopMenu.js";
import { GithubIcon } from "./GithubIcon.js";
import { useDesktopUpdateState } from "./DesktopUpdates.js";
import { isDesktop } from "./desktop-bridge.js";
import { t, useLocale } from "./i18n.js";
import { SidebarOverviewContext, SidebarProjectsContext } from "./SidebarLayoutSwitch.js";
import type { SidebarLayout } from "./storage.js";
import { TeamworkFlowGlyph } from "./teamwork/TeamworkEntryIcon.js";
import { WorkspaceMenu, workspaceStatusLabel, type WorkspaceHostEntry, type WorkspaceTool } from "./WorkspaceFooter.js";

const NAV_ICON_SIZE = 18;

type RailProps = {
  collapsed: boolean;
  onCollapse: React.MouseEventHandler<HTMLButtonElement>;
  layout: SidebarLayout;
  changeLayout: (value: SidebarLayout) => void;
  adhd?: { active?: boolean; disabled?: boolean; reason?: string; open: () => void };
  teamwork?: { active?: boolean; disabled?: boolean; open: () => void };
  shortcuts?: ReactNode;
};

type FooterProps = {
  collapsed: boolean;
  hostName: string;
  status: string;
  userId?: string;
  archivedCount: number;
  menuId: string;
  menuOpen: boolean;
  trigger: RefObject<HTMLButtonElement | null>;
  toggleMenu: () => void;
  closeMenu: () => void;
  openTool: (tool: WorkspaceTool) => void;
  resourcesAvailable?: boolean;
  usageAvailable?: boolean;
  hosts?: WorkspaceHostEntry[];
  selectHost?: (id: string) => void;
};

/** Leftmost vertical navigation rail for the redesigned desktop shell (State 1 / E0).
 * Keeps the top 48px clear as a native drag strip for macOS traffic lights and
 * collapses cleanly into the compact C1 view-title header via its mid-seam toggle. */
export function DesktopNavRail(props: RailProps & FooterProps) {
  return <DesktopRailFrame {...props}><DesktopRailFooter {...props}/></DesktopRailFrame>;
}

export function DesktopRailFrame({
  collapsed, onCollapse, layout, changeLayout, adhd, teamwork, shortcuts, navRef, children,
}: RailProps & { navRef?: React.Ref<HTMLElement>; children?: ReactNode }) {
  useLocale();
  const overview = useContext(SidebarOverviewContext), projects = useContext(SidebarProjectsContext);
  const choose = (next: SidebarLayout) => { changeLayout(next); overview?.close(); projects?.close(); };
  const listed = (candidate: SidebarLayout) => !teamwork?.active && !adhd?.active && !overview?.active && !projects?.active && layout === candidate;
  const hasSecondary = !!(overview || adhd || teamwork);

  return (
    <div className={`desktop-nav-rail-wrap${collapsed ? " is-collapsed" : ""}`}>
      <nav
        ref={navRef}
        className="desktop-nav-rail"
        aria-label={t("导航栏")}
        aria-hidden={collapsed || undefined}
        inert={collapsed || undefined}
      >
        {/* Top 48px native window drag strip — keeps macOS traffic lights unobstructed. */}
        <div className="desktop-nav-rail-drag" aria-hidden="true"/>

        <div className="desktop-rail-nav" role="group" aria-label={t("列表排列方式")}>
          <button
            type="button"
            className="desktop-rail-item"
            disabled={!!adhd?.active && adhd.disabled}
            title={adhd?.active ? adhd.reason : t("按对话")}
            aria-pressed={listed("conversations")}
            onClick={() => choose("conversations")}
          >
            <MessageSquare size={NAV_ICON_SIZE} strokeWidth={1.85} aria-hidden="true"/>
            <span>{t("按对话")}</span>
          </button>
          <button
            type="button"
            className="desktop-rail-item"
            disabled={!!adhd?.active && adhd.disabled}
            title={adhd?.active ? adhd.reason : t("按 Bot")}
            aria-pressed={listed("bots")}
            onClick={() => choose("bots")}
          >
            <Bot size={NAV_ICON_SIZE} strokeWidth={1.85} aria-hidden="true"/>
            <span>{t("按 Bot")}</span>
          </button>
          {projects && (
            <button
              type="button"
              className="desktop-rail-item"
              disabled={!!adhd?.active && adhd.disabled}
              title={adhd?.active && adhd.disabled ? adhd.reason : t("按 GitHub 项目整理对话")}
              aria-pressed={projects.active}
              onClick={projects.open}
            >
              <GithubIcon size={NAV_ICON_SIZE}/>
              <span>{t("按项目")}</span>
            </button>
          )}
          <button
            type="button"
            className="desktop-rail-item"
            disabled={!!adhd?.active && adhd.disabled}
            title={adhd?.active && adhd.disabled ? adhd.reason : t("所有对话按时间排列")}
            aria-pressed={listed("recent")}
            onClick={() => choose("recent")}
          >
            <History size={NAV_ICON_SIZE} strokeWidth={1.85} aria-hidden="true"/>
            <span>{t("最近")}</span>
          </button>

          {hasSecondary && <div className="desktop-rail-divider" aria-hidden="true"/>}

          {overview && (
            <button
              type="button"
              className="desktop-rail-item"
              aria-pressed={overview.active}
              disabled={!!adhd?.active && adhd.disabled}
              title={adhd?.active && adhd.disabled ? adhd.reason : t("对话全览")}
              onClick={overview.open}
            >
              <LayoutGrid size={NAV_ICON_SIZE} strokeWidth={1.85} aria-hidden="true"/>
              <span>{t("全览")}</span>
            </button>
          )}
          {adhd && (
            <button
              type="button"
              className="desktop-rail-item"
              aria-label={t("打开 ADHD 模式")}
              aria-pressed={!!adhd.active}
              disabled={!adhd.active && adhd.disabled}
              title={adhd.reason ?? "ADHD"}
              onClick={adhd.open}
            >
              <PanelsTopLeft size={NAV_ICON_SIZE} strokeWidth={1.85} aria-hidden="true"/>
              <span>ADHD</span>
            </button>
          )}
          {teamwork && (
            <button
              type="button"
              className="desktop-rail-item desktop-rail-teamwork"
              aria-label={t("打开 Team work")}
              title="TeamWork"
              aria-pressed={!!teamwork.active}
              disabled={teamwork.disabled}
              onClick={teamwork.open}
            >
              <TeamworkFlowGlyph size={NAV_ICON_SIZE}/>
              <span>TeamWork</span>
            </button>
          )}
        </div>

        {shortcuts}

        {children}
      </nav>

      <button
        type="button"
        className="desktop-rail-seam-toggle"
        aria-label={t("收起左侧导航栏")}
        title={t("收起左侧导航栏")}
        aria-hidden={collapsed || undefined}
        tabIndex={collapsed ? -1 : undefined}
        inert={collapsed || undefined}
        onClick={onCollapse}
      >
        <ChevronLeft size={8} strokeWidth={2.3} aria-hidden="true"/>
      </button>
    </div>
  );
}

export function DesktopRailFooter({
  collapsed, hostName, status, userId, archivedCount, menuId, menuOpen, trigger,
  toggleMenu, closeMenu, openTool, resourcesAvailable, usageAvailable, hosts, selectHost,
}: FooterProps) {
  useLocale();
  const updateState = useDesktopUpdateState();
  const updateReady = isDesktop() && updateState.phase === "ready";
  const statusLabel = workspaceStatusLabel(status);
  return (
    <div className="sidebar-footer desktop-rail-footer">
      <button
        ref={collapsed ? undefined : trigger}
        type="button"
        className="workspace-trigger desktop-rail-account"
        aria-label={t("工作台：{0}，{1}", hostName, statusLabel)}
        title={`${t("工作台")} · ${hostName}`}
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={toggleMenu}
      >
        <span className="desktop-rail-avatar-box">
          {userId ? <Avatar kind="user" id={userId} name={t("我")} size={30}/> : <span className="desktop-rail-avatar-fallback" aria-hidden="true"><User size={16}/></span>}
          <i className={`status-dot ${status}`} aria-hidden="true"/>
        </span>
        <span className="screen-reader-only">{hostName}</span>
      </button>
      {/* The rail clips its animated contents. Anchor the menu outside the clip,
          but keep it inside the host so a host switch still hides it. */}
      {!collapsed && menuOpen && (
        <DesktopMenuPortalContext.Provider value>
          <WorkspaceMenu
            hostName={hostName}
            status={status}
            archivedCount={archivedCount}
            menuId={menuId}
            menuOpen={menuOpen}
            trigger={trigger}
            closeMenu={closeMenu}
            open={openTool}
            resourcesAvailable={resourcesAvailable}
            usageAvailable={usageAvailable}
            hosts={hosts}
            selectHost={selectHost}
            placement="up-start"
            portalTarget={trigger.current?.closest(".host-workspace, .adhd-shell")}
          />
        </DesktopMenuPortalContext.Provider>
      )}
      <button
        type="button"
        className={`icon-button desktop-rail-settings${updateReady ? " has-update-ready" : ""}`}
        data-settings-entry="settings"
        data-update-ready={updateReady ? "true" : undefined}
        aria-label={t("设置")}
        title={updateReady ? t("设置（TaroBird {0} 已下载）", updateState.nextVersion ?? "") : t("设置")}
        onClick={event => { event.currentTarget.focus(); openTool("settings"); }}
      >
        <Settings size={16} strokeWidth={1.75}/>
        {updateReady && <i className="update-ready-dot" aria-hidden="true"/>}
      </button>
    </div>
  );
}
