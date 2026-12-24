/** Names the kinds of modal dialog that are open in `data-modal-open` on the
 * document element: `any` for every modal, `lightbox` for a full-window viewer,
 * `dialog` for every other modal, and `foreign` for a modal other than desktop
 * settings. The attribute is absent while nothing is modal.
 *
 * A stylesheet could ask `:root:has(dialog:modal)` instead, but an anchor on the
 * document element makes every inserted element and every keystroke schedule a
 * page-wide style pass. Observers run before the next frame, so the native
 * window regions that follow this attribute change with the dialog itself. */
export function trackModalDialogs(root: HTMLElement): () => void {
  const name = "data-modal-open";
  let watching = false;
  const sync = () => {
    const kinds = new Set<string>();
    for (const dialog of root.ownerDocument.querySelectorAll("dialog[open]")) {
      if (!dialog.matches(":modal")) continue;
      kinds.add("any").add(dialog.classList.contains("lightbox") ? "lightbox" : "dialog");
      if (!dialog.classList.contains("desktop-preferences")) kinds.add("foreign");
    }
    const value = [...kinds].join(" ");
    if ((root.getAttribute(name) ?? "") !== value) if (value) root.setAttribute(name, value); else root.removeAttribute(name);
    // An open dialog may also be removed, or change its kind, without closing.
    // Only that case needs to follow insertions and removals.
    if (watching === kinds.size > 0) return;
    watching = !watching;
    if (watching) contents.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    else contents.disconnect();
  };
  const contents = new MutationObserver(records => {
    if (records.some(record => record.type === "childList" ? record.removedNodes.length > 0 : record.target.nodeName === "DIALOG")) sync();
  });
  const openings = new MutationObserver(records => { if (records.some(record => record.target.nodeName === "DIALOG")) sync(); });
  openings.observe(root, { subtree: true, attributes: true, attributeFilter: ["open"] });
  sync();
  return () => { openings.disconnect(); contents.disconnect(); root.removeAttribute(name); };
}
