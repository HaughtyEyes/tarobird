import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { desktopRailValue } from "./use-desktop-rail-order.js";

// The preferences effect can still be waiting for IndexedDB when a reload
// tears down the page. Commit only explicit toggles synchronously, never a
// hidden workspace's (possibly stale) copy of the full preferences object.
const collapsedValue = desktopRailValue("tarobird.desktopRailCollapsed");

/** Both desktop surfaces keep the same transition and keyboard focus behavior. */
export function useDesktopRail(root: RefObject<HTMLElement | null>, modern: boolean,
  legacyCollapsed: boolean, saveFallback: (collapsed: boolean) => void, beforeChange?: () => void) {
  const saved = useSyncExternalStore(collapsedValue.subscribe, collapsedValue.getSnapshot);
  const railCollapsed = modern && (saved === "1" || (saved !== "0" && legacyCollapsed));
  const [railAnim, setRailAnim] = useState<"collapsing" | "expanding" | null>(null);
  const railAnimTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(railAnimTimer.current), []);
  const cancelRailAnim = useCallback(() => {
    window.clearTimeout(railAnimTimer.current);
    railAnimTimer.current = undefined;
    setRailAnim(null);
  }, []);
  const railKeyboardTarget = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    if (railKeyboardTarget.current !== railCollapsed) return;
    railKeyboardTarget.current = null;
    // The triggering button is now either unmounted or inside the inert rail.
    const selector = railCollapsed ? ".desktop-rail-edge-restore" : ".desktop-rail-seam-toggle";
    root.current?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
  }, [root, railCollapsed]);
  const setRailCollapsed = useCallback((collapsed: boolean, event: React.MouseEvent<HTMLButtonElement>) => {
    railKeyboardTarget.current = event.detail === 0 ? collapsed : null;
    beforeChange?.();
    if (collapsed !== railCollapsed) {
      window.clearTimeout(railAnimTimer.current);
      setRailAnim(collapsed ? "collapsing" : "expanding");
      railAnimTimer.current = window.setTimeout(() => {
        railAnimTimer.current = undefined;
        setRailAnim(null);
      }, 250);
    }
    if (!collapsedValue.write(collapsed ? "1" : "0")) saveFallback(collapsed);
  }, [railCollapsed, saveFallback, beforeChange]);
  return { railCollapsed, railAnim, cancelRailAnim, setRailCollapsed };
}
