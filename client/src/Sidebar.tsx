import { createContext, useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { addGlobalListener } from "./global-event-hub.js";
import { t, useLocale } from "./i18n.js";
import "./sidebar-resize.css";

const property = "--desktop-sidebar-width";
const minimum = 200;

/** Enables slightly smaller list avatars (32px inbox / 34px Bot tree) inside the modern W1 desktop sidebar only. */
export const CompactSidebarAvatarContext = createContext(false);

/** Width belongs to this window, not a host or persisted preference. The root
 * custom property shares it across mounted hosts and resets on a fresh launch. */
export function Sidebar({ shown, active, collapsed = false, className = "", railCollapsed, railAnimating, onRailAnimCancel, compactAvatars = false, children }: { shown: boolean; active: boolean; collapsed?: boolean; className?: string; railCollapsed?: boolean; railAnimating?: "collapsing" | "expanding" | null; onRailAnimCancel?: () => void; compactAvatars?: boolean; children: ReactNode }) {
  useLocale();
  const id = useId(), sidebar = useRef<HTMLElement>(null), handle = useRef<HTMLDivElement>(null);
  const savedScrollTops = useRef<Map<string, number>>(new Map());
  const wasCollapsed = useRef(collapsed);
  const previousRailCollapsed = useRef(railCollapsed);
  const drag = useRef<{ id: number; x: number; width: number; pendingWidth?: number; frame?: number } | undefined>(undefined);
  const [size, setSize] = useState({ width: 272, min: minimum, max: 480 });
  const railWidth = useCallback(() => {
    const node = sidebar.current;
    if (!node) return 0;
    const raw = parseFloat(getComputedStyle(node).getPropertyValue("--desktop-rail-width"));
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }, []);
  const limits = useCallback(() => {
    const shell = sidebar.current?.parentElement, width = shell?.clientWidth ?? innerWidth;
    const rail = railWidth();
    const min = minimum + rail;
    const compact = Math.max(280, (width - min) / 2);
    const reserved = shell?.classList.contains("has-side-panel") && shell.dataset.sideWindow !== "pending" ? Math.min(320, compact) + Math.min(440, compact) : 360;
    return { min, max: Math.max(min, Math.min(480 + rail, width - reserved)) };
  }, [railWidth]);
  const setWidth = useCallback((width: number) => {
    const { min, max } = limits();
    const clamped = Math.round(Math.max(min, Math.min(max, width)));
    const value = `${clamped}px`;
    document.documentElement.style.setProperty(property, value);
    const shell = sidebar.current?.parentElement;
    if (shell?.dataset.sideWindow === "expanded" || shell?.dataset.sideWindow === "pending") shell.style.setProperty("--side-window-sidebar-width", value);
    return clamped;
  }, [limits]);
  const measureNow = useCallback(() => {
    const node = sidebar.current;
    if (!node) return;
    const width = Math.round(node.getBoundingClientRect().width);
    if (width > 0) {
      const { min, max } = limits();
      setSize(old => old.width === width && old.min === min && old.max === max ? old : { width, min, max });
    }
  }, [limits]);
  const stop = useCallback((flush = true) => {
    const activeDrag = drag.current;
    if (!activeDrag) return;
    if (activeDrag.frame !== undefined) {
      cancelAnimationFrame(activeDrag.frame);
      activeDrag.frame = undefined;
    }
    if (flush && activeDrag.pendingWidth !== undefined) {
      setWidth(activeDrag.pendingWidth);
    }
    const pointer = activeDrag.id;
    drag.current = undefined;
    delete document.documentElement.dataset.sidebarResizing;
    if (handle.current?.hasPointerCapture(pointer)) handle.current.releasePointerCapture(pointer);
    measureNow();
  }, [measureNow, setWidth]);
  const reset = () => {
    stop(false);
    const shell = sidebar.current?.parentElement;
    if (shell?.dataset.sideWindow === "expanded" || shell?.dataset.sideWindow === "pending") {
      setWidth(parseFloat(getComputedStyle(shell).getPropertyValue("--desktop-sidebar-default")) || 272);
    }
    document.documentElement.style.removeProperty(property);
    measureNow();
  };
  useLayoutEffect(() => {
    if (!active || !sidebar.current) return;
    let measureFrame = 0;
    const scheduleMeasure = () => {
      if (drag.current || measureFrame) return;
      measureFrame = requestAnimationFrame(() => {
        measureFrame = 0;
        measureNow();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(sidebar.current); observer.observe(sidebar.current.parentElement!);
    // Opening/closing a side panel changes the limit even if the current
    // directory width still fits and no resize notification is delivered.
    const layout = new MutationObserver(scheduleMeasure);
    layout.observe(sidebar.current.parentElement!, { attributes: true, attributeFilter: ["class", "data-side-window"] });
    measureNow();
    const stopBlur = addGlobalListener(window, "blur", () => stop(true));
    const stopResize = addGlobalListener(window, "resize", () => stop(true));
    return () => { cancelAnimationFrame(measureFrame); observer.disconnect(); layout.disconnect(); stopBlur(); stopResize(); stop(true); };
  }, [active, measureNow, stop]);
  useLayoutEffect(() => {
    if (previousRailCollapsed.current === railCollapsed) return;
    previousRailCollapsed.current = railCollapsed;
    // Clear any manual drag override when toggling the nav rail so the column
    // smoothly settles to its natural expanded/compact width without jumping.
    if (document.documentElement.style.getPropertyValue(property)) {
      document.documentElement.style.removeProperty(property);
    }
    measureNow();
  }, [railCollapsed, measureNow]);
  useLayoutEffect(() => {
    const root = sidebar.current;
    if (!root) return;
    const selectors = [".host-directory", ".conversation-list"];
    const recordScroll = () => {
      for (const sel of selectors) {
        root.querySelectorAll<HTMLElement>(sel).forEach((el, index) => {
          savedScrollTops.current.set(`${sel}:${index}`, el.scrollTop);
        });
      }
    };
    if (!collapsed) {
      if (wasCollapsed.current) {
        for (const sel of selectors) {
          root.querySelectorAll<HTMLElement>(sel).forEach((el, index) => {
            const top = savedScrollTops.current.get(`${sel}:${index}`);
            if (top !== undefined && top > 0) el.scrollTop = top;
          });
        }
      }
      wasCollapsed.current = false;
      root.addEventListener("scroll", recordScroll, { capture: true, passive: true });
      return () => { recordScroll(); root.removeEventListener("scroll", recordScroll, true); };
    }
    wasCollapsed.current = true;
  }, [collapsed]);
  return <aside ref={sidebar} id={id} className={`sidebar ${shown ? "shown" : ""}${className ? ` ${className}` : ""}`} data-rail-collapsed={railCollapsed ? "true" : undefined} data-rail-animating={railAnimating ?? undefined} hidden={collapsed}>
    <CompactSidebarAvatarContext.Provider value={compactAvatars}>{children}</CompactSidebarAvatarContext.Provider>
    <div ref={handle} className="sidebar-resize-handle" role="separator" aria-orientation="vertical" aria-controls={id}
      aria-label={t("调整侧栏宽度")} title={t("拖动调整侧栏宽度，双击恢复默认")}
      aria-valuemin={size.min} aria-valuemax={size.max} aria-valuenow={size.width} tabIndex={active ? 0 : -1}
      onDoubleClick={reset}
      onPointerDown={event => {
        if (!active || !event.isPrimary || event.button !== 0 || drag.current) return;
        event.preventDefault(); event.currentTarget.focus({ preventScroll: true });
        onRailAnimCancel?.();
        drag.current = { id: event.pointerId, x: event.clientX, width: sidebar.current!.getBoundingClientRect().width };
        event.currentTarget.setPointerCapture(event.pointerId);
        document.documentElement.dataset.sidebarResizing = "true";
      }}
      onPointerMove={event => {
        const current = drag.current;
        if (current?.id !== event.pointerId) return;
        current.pendingWidth = current.width + event.clientX - current.x;
        if (current.frame === undefined) {
          current.frame = requestAnimationFrame(() => {
            if (drag.current !== current || current.pendingWidth === undefined) return;
            current.frame = undefined;
            const nextWidth = setWidth(current.pendingWidth);
            current.pendingWidth = undefined;
            if (handle.current) handle.current.setAttribute("aria-valuenow", String(nextWidth));
          });
        }
      }}
      onPointerUp={event => { if (drag.current?.id === event.pointerId) stop(true); }}
      onPointerCancel={() => stop(true)} onLostPointerCapture={() => stop(true)}
      onKeyDown={event => {
        if (!active) return;
        const width = sidebar.current!.getBoundingClientRect().width;
        if (event.key === "ArrowLeft") { setWidth(width - (event.shiftKey ? 32 : 8)); measureNow(); }
        else if (event.key === "ArrowRight") { setWidth(width + (event.shiftKey ? 32 : 8)); measureNow(); }
        else if (event.key === "Home") { setWidth(limits().min); measureNow(); }
        else if (event.key === "End") { setWidth(limits().max); measureNow(); }
        else if (event.key === "Enter") reset();
        else if (event.key === "Escape" && drag.current) { const startWidth = drag.current.width; stop(false); setWidth(startWidth); measureNow(); }
        else return;
        event.preventDefault(); event.stopPropagation();
      }}/>
  </aside>;
}
