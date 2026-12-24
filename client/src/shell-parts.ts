import { useInsertionEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** The parts at the right of a conversation that change how the rest of the
 * shell is laid out. `pane` is any of them that is currently visible. */
const parts = {
  pane: ":is(.conversation-workspace-rail,.conversation-side-panel,.conversation-details):not([hidden])",
  details: ".conversation-details",
  workspace: ".conversation-workspace-rail",
  "side-chat": ".side-conversation",
  files: ".workspace-files-panel:not([hidden])",
};

export function shellParts(shell: Element): string {
  const children = [...shell.children];
  return Object.entries(parts).filter(([, selector]) => children.some(child => child.matches(selector))).map(([name]) => name).join(" ");
}

/** Keeps `data-shell-parts` on the conversation shell. A stylesheet could ask
 * `.app-shell:has(> .conversation-details)` instead, but with any :has() on the
 * shell the browser restyles the whole shell for every streamed element and
 * every keystroke inside it.
 *
 * A panel usually opens or closes in the same commit as its shell, so the
 * attribute is written with that commit's other changes, before anything
 * measures the layout. The observer covers a panel that changes on its own. */
export function useShellParts(root: RefObject<HTMLElement | null>): void {
  const watched = useRef<{ shell: Element; stop: () => void } | undefined>(undefined);
  useInsertionEffect(() => { if (root.current) markShellParts(root.current); });
  useLayoutEffect(() => {
    const shell = root.current;
    if (watched.current?.shell === shell) return;
    watched.current?.stop();
    watched.current = shell ? { shell, stop: watchShellParts(shell) } : undefined;
  });
  useLayoutEffect(() => () => { watched.current?.stop(); watched.current = undefined; }, []);
}

function markShellParts(shell: Element) {
  const value = shellParts(shell);
  if ((shell.getAttribute("data-shell-parts") ?? "") === value) return;
  if (value) shell.setAttribute("data-shell-parts", value); else shell.removeAttribute("data-shell-parts");
}

function watchShellParts(shell: Element) {
  markShellParts(shell);
  if (typeof MutationObserver === "undefined") return () => {};
  const visibility = new MutationObserver(() => markShellParts(shell));
  const watch = () => { for (const child of shell.children) visibility.observe(child, { attributes: true, attributeFilter: ["hidden", "class"] }); };
  const children = new MutationObserver(() => { visibility.disconnect(); watch(); markShellParts(shell); });
  children.observe(shell, { childList: true });
  watch();
  return () => { children.disconnect(); visibility.disconnect(); };
}
