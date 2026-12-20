import { useEffect, useRef, type RefObject } from "react";

const idleMs = 2000;
const bars = ".image-preview-toolbar, .image-preview-controls";

/** Only the desktop message viewer follows the mouse. A phone tap owns its own visibility. */
export function useImageControls(
  panel: RefObject<HTMLDialogElement | null>, reader: RefObject<HTMLElement | null>,
  enabled: boolean, visible: boolean, show: (value: boolean) => void, busy: boolean,
) {
  // Waking a hidden toolbar re-runs this effect during pointer capture.
  const held = useRef(new Set<number>());
  useEffect(() => {
    const dialog = panel.current;
    if (!enabled || !dialog) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pointers = held.current;
    const schedule = () => {
      clearTimeout(timer);
      if (!visible || busy || pointers.size) return;
      timer = setTimeout(() => {
        // Hover and keyboard focus are deliberate interaction, even on a
        // disabled end-of-gallery button. Leaving either starts a fresh delay.
        const focused = document.activeElement;
        if (dialog.querySelector(".image-preview-toolbar:hover, .image-preview-navigation:hover, .image-preview-magnification:hover")) return;
        if (focused && dialog.contains(focused) && focused.closest(bars)) {
          if (focused.matches("button:focus-visible")) return;
          reader.current?.focus({ preventScroll: true });
        }
        show(false);
      }, idleMs);
    };
    const wake = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      if (event.type === "pointerdown") pointers.add(event.pointerId);
      else if (!event.buttons) pointers.delete(event.pointerId);
      if (!visible) show(true);
      schedule();
    };
    const release = (event: PointerEvent) => {
      if (pointers.delete(event.pointerId)) schedule();
    };
    const reset = () => { pointers.clear(); schedule(); };
    const wheel = () => { if (!visible) show(true); schedule(); };
    dialog.addEventListener("pointermove", wake);
    dialog.addEventListener("pointerdown", wake, true);
    dialog.addEventListener("pointerleave", schedule);
    dialog.addEventListener("focusout", schedule);
    dialog.addEventListener("wheel", wheel, { passive: true });
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", reset);
    schedule();
    return () => {
      clearTimeout(timer);
      dialog.removeEventListener("pointermove", wake);
      dialog.removeEventListener("pointerdown", wake, true);
      dialog.removeEventListener("pointerleave", schedule);
      dialog.removeEventListener("focusout", schedule);
      dialog.removeEventListener("wheel", wheel);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", reset);
    };
  }, [panel, reader, enabled, visible, show, busy]);
}
