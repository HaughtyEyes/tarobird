import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Both desktop surfaces keep the same transition and keyboard focus behavior. */
export function useDesktopRail(root: RefObject<HTMLElement | null>, railCollapsed: boolean,
  onChange: (collapsed: boolean) => void, beforeChange?: () => void) {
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
    onChange(collapsed);
  }, [railCollapsed, onChange, beforeChange]);
  return { railAnim, cancelRailAnim, setRailCollapsed };
}
