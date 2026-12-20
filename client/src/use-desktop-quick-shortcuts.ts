import { useEffect, useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import { addGlobalListener } from "./global-event-hub.js";
import { matchesShortcut, supportsDesktopQuickShortcuts, type KeyboardShortcutMap } from "./keyboard-shortcuts.js";

const actions = ["focus_sidebar_search", "new_conversation", "choose_model", "choose_host", "open_teamwork"] as const;
type SidebarFocus = "focus_sidebar_search" | "choose_host";

type Options = {
  enabled: boolean;
  sidebarObscured: boolean;
  shortcuts: KeyboardShortcutMap;
  mac: boolean;
  root: RefObject<HTMLElement | null>;
  composer: RefObject<HTMLTextAreaElement | null>;
  search: RefObject<HTMLInputElement | null>;
  collapsed: boolean;
  expand: () => void;
  create: () => void;
  teamwork?: () => void;
};

function ownsKeys(root: HTMLElement, target: EventTarget | null, composer: HTMLElement | null) {
  if (!root.isConnected || root.closest("[hidden],[inert]")) return false;
  if (target instanceof Element && target !== document.body && target !== document.documentElement) {
    if (!root.contains(target) || target.closest(".conversation-side-panel, .workbench, .cm-editor, .monaco-editor, [role=application]")) return false;
    if (target !== composer && !target.matches(".sidebar-find input, .host-controls select") &&
      target.closest("input, textarea, select, [role=textbox], [role=combobox], [role=slider], [contenteditable]")) return false;
  }
  // Popovers can be portalled outside the active host. Hidden hosts must not block it.
  return !Array.from(document.querySelectorAll('dialog[open]:not([data-floating]), dialog[data-floating]:focus-within, [role=dialog], [role=menu], .desktop-menu'))
    .some(el => !el.closest("[hidden],[inert]") && el.getClientRects().length);
}

export function useDesktopQuickShortcuts(options: Options) {
  const enabled = options.enabled && supportsDesktopQuickShortcuts();
  const pending = useRef<SidebarFocus | null>(null);
  const sidebarControl = (action: SidebarFocus) => action === "focus_sidebar_search"
    ? options.search.current : options.root.current?.querySelector<HTMLSelectElement>(".host-controls select");

  // An explicit collapse hides the directory until the next React commit.
  useLayoutEffect(() => {
    const action = pending.current;
    pending.current = null;
    if (action && enabled && !options.collapsed && !options.sidebarObscured) sidebarControl(action)?.focus();
  }, [enabled, options.collapsed, options.sidebarObscured]);

  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    if (!enabled || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 ||
      (!event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !event.code.startsWith("F") && !event.key.startsWith("F")) || event.getModifierState("AltGraph")) return;
    const action = actions.find(id => matchesShortcut(event, options.shortcuts[id], options.mac));
    const root = options.root.current;
    if (!action || !root || !ownsKeys(root, event.target, options.composer.current)) return;
    switch (action) {
      case "focus_sidebar_search":
      case "choose_host": {
        if (options.sidebarObscured) return;
        const target = sidebarControl(action);
        if (!target || target.disabled) return;
        event.preventDefault();
        if (options.collapsed) {
          pending.current = action;
          options.expand();
        } else target.focus();
        break;
      }
      case "new_conversation":
        event.preventDefault();
        options.create();
        break;
      case "choose_model": {
        // The current engine owns availability, focus return and the picker (including Pi).
        const trigger = root.querySelector<HTMLButtonElement>(".composer .composer-model-trigger:enabled");
        if (!trigger || trigger.closest("[hidden],[inert]") || !trigger.getClientRects().length) return;
        event.preventDefault();
        trigger.focus();
        trigger.click();
        break;
      }
      case "open_teamwork":
        if (!options.teamwork) return;
        event.preventDefault();
        options.teamwork();
        break;
    }
  });
  useEffect(() => {
    if (enabled) return addGlobalListener(window, "keydown", event => handleKey(event));
  }, [enabled]);
}
