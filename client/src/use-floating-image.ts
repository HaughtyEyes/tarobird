import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { nativePlatform } from "./native.js";
import { clampImageValue as clamp } from "./image-viewer-geometry.js";

type Bounds = { left: number; top: number; width: number; height: number };
const edges = ["n", "ne", "e", "se", "s", "sw", "w", "nw"] as const;
type Handle = typeof edges[number] | "move";
const topInset = () => Math.min(48, window.innerHeight / 5);
const minWidth = 420, minHeight = 260;

function fit(box: Bounds): Bounds {
  const top = topInset();
  const width = Math.min(window.innerWidth, Math.max(minWidth, box.width));
  const height = Math.min(window.innerHeight - top, Math.max(minHeight, box.height));
  return { width, height, left: clamp(box.left, 0, window.innerWidth - width),
    top: clamp(box.top, top, window.innerHeight - height) };
}

function adjust(box: Bounds, handle: Handle, dx: number, dy: number): Bounds {
  if (handle === "move") return fit({ ...box, left: box.left + dx, top: box.top + dy });
  // Clamp the moving edge, never slide the opposite side when hitting a limit.
  const right = box.left + box.width, bottom = box.top + box.height;
  const left = handle.includes("w") ? clamp(box.left + dx, 0, right - minWidth) : box.left;
  const top = handle.includes("n") ? clamp(box.top + dy, topInset(), bottom - minHeight) : box.top;
  return fit({ left, top, width: handle.includes("e") ? Math.min(window.innerWidth, right + dx) - left : right - left,
    height: handle.includes("s") ? Math.min(window.innerHeight, bottom + dy) - top : bottom - top });
}

/** Keep window geometry independent of gallery selection, image size and zoom. */
export function useFloatingImage(enabled: boolean, fullscreen: boolean) {
  const [bounds, setBounds] = useState<Bounds | undefined>(() => {
    if (!enabled || ["ios", "android"].includes(nativePlatform())
      || /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
      || window.innerWidth <= 760 || document.querySelector("dialog:modal")) return;
    const width = Math.min(1280, Math.round(window.innerWidth * .78));
    const height = Math.min(960, Math.round(window.innerHeight * .80));
    return fit({ left: Math.round((window.innerWidth - width) / 2),
      top: Math.round((window.innerHeight - height) / 3), width, height });
  });
  const drag = useRef<{ id: number; x: number; y: number; box: Bounds; handle: Handle } | undefined>(undefined);
  const active = !!bounds && !fullscreen;
  useLayoutEffect(() => {
    if (!active) { drag.current = undefined; return; }
    const resize = () => { drag.current = undefined; setBounds(old => old && fit(old)); };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [active]);
  function handlers(handle: Handle) {
    if (!active || !bounds) return;
    const box = bounds;
    return {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (!e.isPrimary || e.button !== 0 || (e.target as Element).closest("button, .image-export-status")) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, box, handle };
      },
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (!d || d.id !== e.pointerId || d.handle !== handle) return;
        setBounds(adjust(d.box, handle, e.clientX - d.x, e.clientY - d.y));
      },
      onLostPointerCapture(e: PointerEvent<HTMLElement>) {
        if (drag.current?.id === e.pointerId) drag.current = undefined;
      },
    };
  }
  return { floating: !!bounds, style: active ? bounds : undefined, move: handlers("move"), edges, handlers };
}
