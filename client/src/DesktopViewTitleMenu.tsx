import { useContext, useId, useRef, useState } from "react";
import { Bot, Check, ChevronDown, History, LayoutGrid, MessageSquare, PanelLeftOpen, PanelsTopLeft } from "lucide-react";
import { DesktopMenu } from "./DesktopMenu.js";
import { GithubIcon } from "./GithubIcon.js";
import { t, useLocale } from "./i18n.js";
import { SidebarOverviewContext, SidebarProjectsContext } from "./SidebarLayoutSwitch.js";
import type { SidebarLayout } from "./storage.js";

type Props = {
  teamworkActive?: boolean;
  layout: SidebarLayout;
  changeLayout: (value: SidebarLayout) => void;
  adhd?: { active?: boolean; disabled?: boolean; reason?: string; open: () => void };
  onExpandRail: React.MouseEventHandler<HTMLButtonElement>;
};

/** Borderless typographic view-title dropdown shown in the compact C1 header when the leftmost nav rail is collapsed. */
export function DesktopViewTitleMenu({ teamworkActive, layout, changeLayout, adhd, onExpandRail }: Props) {
  useLocale();
  const overview = useContext(SidebarOverviewContext), projects = useContext(SidebarProjectsContext);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const choose = (next: SidebarLayout) => { changeLayout(next); overview?.close(); projects?.close(); setOpen(false); };
  const listed = (candidate: SidebarLayout) => !teamworkActive && !adhd?.active && !overview?.active && !projects?.active && layout === candidate;
  const currentLabel = teamworkActive ? "Teamwork" : adhd?.active ? "ADHD" : overview?.active
    ? t("全览")
    : projects?.active ? t("按项目")
    : layout === "conversations"
      ? t("按对话")
      : layout === "recent"
        ? t("最近")
        : t("按 Bot");

  return (
    <div className="desktop-view-title">
      <button
        ref={trigger}
        type="button"
        className="desktop-view-title-trigger"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("切换视图，当前：{0}", currentLabel)}
        onClick={() => setOpen(previous => !previous)}
      >
        <span className="desktop-view-title-label wordmark-text">{currentLabel}</span>
        <ChevronDown size={13} strokeWidth={2} aria-hidden="true"/>
      </button>
      <DesktopMenu
        id={menuId}
        label={t("列表排列方式")}
        open={open}
        close={() => setOpen(false)}
        trigger={trigger}
        placement="down-start"
        className="desktop-view-title-menu"
      >
        <button type="button" aria-pressed={listed("conversations")} disabled={!!adhd?.active && adhd.disabled} onClick={() => choose("conversations")}>
          <MessageSquare size={15} aria-hidden="true"/>
          <span className="desktop-menu-label">{t("按对话")}</span>
          {listed("conversations") && <Check size={14} className="desktop-view-title-check" aria-hidden="true"/>}
        </button>
        <button type="button" aria-pressed={listed("bots")} disabled={!!adhd?.active && adhd.disabled} onClick={() => choose("bots")}>
          <Bot size={15} aria-hidden="true"/>
          <span className="desktop-menu-label">{t("按 Bot")}</span>
          {listed("bots") && <Check size={14} className="desktop-view-title-check" aria-hidden="true"/>}
        </button>
        {projects && (
          <button type="button" aria-pressed={projects.active} disabled={!!adhd?.active && adhd.disabled} onClick={() => { projects.open(); setOpen(false); }}>
            <GithubIcon size={15}/>
            <span className="desktop-menu-label">{t("按项目")}</span>
            {projects.active && <Check size={14} className="desktop-view-title-check" aria-hidden="true"/>}
          </button>
        )}
        <button type="button" aria-pressed={listed("recent")} disabled={!!adhd?.active && adhd.disabled} onClick={() => choose("recent")}>
          <History size={15} aria-hidden="true"/>
          <span className="desktop-menu-label">{t("最近")}</span>
          {listed("recent") && <Check size={14} className="desktop-view-title-check" aria-hidden="true"/>}
        </button>
        {(overview || adhd) && <hr/>}
        {overview && (
          <button type="button" aria-pressed={overview.active} disabled={!!adhd?.active && adhd.disabled} onClick={() => { overview.open(); setOpen(false); }}>
            <LayoutGrid size={15} aria-hidden="true"/>
            <span className="desktop-menu-label">{t("全览")}</span>
            {overview.active && <Check size={14} className="desktop-view-title-check" aria-hidden="true"/>}
          </button>
        )}
        {adhd && (
          <button type="button" aria-label={t("打开 ADHD 模式")} aria-pressed={!!adhd.active} disabled={!adhd.active && adhd.disabled} title={adhd.reason} onClick={() => { setOpen(false); adhd.open(); }}>
            <PanelsTopLeft size={15} aria-hidden="true"/>
            <span className="desktop-menu-label">ADHD</span>
          </button>
        )}
        <hr/>
        <button type="button" onClick={event => { setOpen(false); onExpandRail(event); }}>
          <PanelLeftOpen size={15} aria-hidden="true"/>
          <span className="desktop-menu-label">{t("显示左侧导航栏")}</span>
        </button>
      </DesktopMenu>
    </div>
  );
}
