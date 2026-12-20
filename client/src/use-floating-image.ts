import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { nativePlatform } from "./native.js";

type Bounds = { left: number; top: number; width: number; height: number };

function fit(box: Bounds): Bounds {
  const topInset = Math.min(48, window.innerHeight / 5);
  const width = Math.min(window.innerWidth, Math.max(420, box.width));
  const height = Math.min(window.innerHeight - topInset, Math.max(260, box.height));
  return {
    width, height,
    left: Math.max(0, Math.min(window.innerWidth - width, box.left)),
    top: Math.max(topInset, Math.min(window.innerHeight - height, box.top)),
  };
}

/** Keep window geometry independent of gallery selection, image size and zoom. */
export function useFloatingImage(enabled: boolean, fullscreen: boolean) {
  const [bounds, setBounds] = useState<Bounds | undefined>(() => {
    if (!enabled || ["ios", "android"].includes(nativePlatform())
      || /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
      || window.innerWidth <= 760 || document.querySelector("dialog:modal")) return;
    const width = Math.min(760, Math.round(window.innerWidth * .52));
    return fit({ left: window.innerWidth - width - 24, top: 68, width,
      height: Math.min(640, Math.round(window.innerHeight * .64)) });
  });
  const drag = useRef<{ id: number; x: number; y: number; box: Bounds; resize: boolean } | undefined>(undefined);
  const active = !!bounds && !fullscreen;
  useLayoutEffect(() => {
    if (!active) { drag.current = undefined; return; }
    const resize = () => setBounds(old => old && fit(old));
    // Keep the previous geometry through the native fullscreen resize events.
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [active]);
  function handle(resize: boolean) {
    if (!active || !bounds) return;
    return {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (!e.isPrimary || e.button !== 0 || (e.target as Element).closest("button")) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, box: bounds!, resize };
      },
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (!d || d.id !== e.pointerId || d.resize !== resize) return;
        const { box } = d, dx = e.clientX - d.x, dy = e.clientY - d.y;
        setBounds(fit(resize ? { ...box, width: Math.min(window.innerWidth - box.left, box.width + dx),
          height: Math.min(window.innerHeight - box.top, box.height + dy) }
          : { ...box, left: box.left + dx, top: box.top + dy }));
      },
      onLostPointerCapture(e: PointerEvent<HTMLElement>) {
        if (drag.current?.id === e.pointerId) drag.current = undefined;
      },
    };
  }
  return { floating: !!bounds, style: active ? bounds : undefined, move: handle(false), resize: handle(true) };
}
