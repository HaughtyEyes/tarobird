import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { moveRailItem } from "./use-desktop-rail-order.js";

type Insertion = { key: string; after: boolean };
type Drag = { button: HTMLButtonElement; key: string; pointer: number; startX: number; startY: number; x: number; y: number; active: boolean };

export function useRailShortcutDrag({ viewport, keys, enabled, onMove, onStart }: {
  viewport: RefObject<HTMLDivElement | null>; keys: string[]; enabled: boolean;
  onMove(keys: string[]): void; onStart(): void;
}) {
  const [active, setActive] = useState(false);
  const [insertion, setInsertion] = useState<Insertion>();
  const drag = useRef<Drag>(undefined);
  const frame = useRef<number>(undefined);
  const suppressClickKey = useRef<string>(undefined);
  const currentKeys = useRef(keys);
  currentKeys.current = keys;

  function findInsertion(current: Drag): Insertion | undefined {
    const node = viewport.current;
    if (!node) return;
    const bounds = node.getBoundingClientRect();
    if (current.x < bounds.left || current.x > bounds.right || current.y < bounds.top || current.y > bounds.bottom) return;
    const buttons = node.querySelectorAll<HTMLButtonElement>("button[data-shortcut-key]");
    if (!buttons.length || current.y < buttons[0].getBoundingClientRect().top - 8) return;
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      if (current.y < rect.top + rect.height / 2) return { key: button.dataset.shortcutKey!, after: false };
    }
    return { key: buttons[buttons.length - 1].dataset.shortcutKey!, after: true };
  }
  function tick() {
    const current = drag.current, node = viewport.current;
    if (!current?.active || !node) return;
    const bounds = node.getBoundingClientRect();
    if (current.x >= bounds.left && current.x <= bounds.right && current.y >= bounds.top && current.y <= bounds.bottom) {
      const edge = Math.min(32, bounds.height / 3);
      const above = Math.max(0, edge - (current.y - bounds.top));
      const below = Math.max(0, edge - (bounds.bottom - current.y));
      const delta = Math.sign(below - above) * Math.ceil((above + below) / 3);
      if (delta) node.scrollTop += delta;
    }
    const next = findInsertion(current);
    const order = currentKeys.current;
    const visible = next && moveRailItem(order, current.key, next.key, next.after) !== order ? next : undefined;
    setInsertion(previous => previous?.key === visible?.key && previous?.after === visible?.after ? previous : visible);
    frame.current = requestAnimationFrame(tick);
  }
  function stop() {
    const current = drag.current;
    drag.current = undefined;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    if (current?.button.hasPointerCapture(current.pointer)) current.button.releasePointerCapture(current.pointer);
    setActive(false);
    setInsertion(undefined);
  }
  useLayoutEffect(() => {
    if (!enabled || drag.current && !keys.includes(drag.current.key)) stop();
  }, [enabled, keys]);
  useLayoutEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current?.active) return;
      event.preventDefault();
      event.stopPropagation();
      stop();
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("blur", stop);
      stop();
    };
  }, []);

  return {
    active, insertion,
    onPointerDown: (event: PointerEvent<HTMLButtonElement>, key: string) => {
      if (!enabled || event.button !== 0 || event.pointerType === "touch") return;
      suppressClickKey.current = undefined;
      drag.current = { button: event.currentTarget, key, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event: PointerEvent) => {
      const current = drag.current;
      if (!current || current.pointer !== event.pointerId) return;
      current.x = event.clientX;
      current.y = event.clientY;
      if (current.active || Math.hypot(current.startX - current.x, current.startY - current.y) < 5) return;
      current.active = true;
      suppressClickKey.current = current.key;
      onStart();
      setActive(true);
      tick();
    },
    onPointerUp: (event: PointerEvent) => {
      const current = drag.current;
      if (!current || current.pointer !== event.pointerId) return;
      const target = current.active && findInsertion({ ...current, x: event.clientX, y: event.clientY });
      stop();
      if (target) {
        const next = moveRailItem(keys, current.key, target.key, target.after);
        if (next !== keys) onMove(next);
      }
    },
    onPointerCancel: (event: PointerEvent) => { if (drag.current?.pointer === event.pointerId) stop(); },
    suppressClick: (key: string, detail: number) => {
      const suppress = detail > 0 && suppressClickKey.current === key;
      suppressClickKey.current = undefined;
      return suppress;
    },
  };
}
