/** WebKit can undo a hidden textarea despite a modal's inert background. Keep
 * ordinary editing available beside non-modal image windows. */
export function blocksModalHistory(inputType: string | undefined, target: EventTarget | null): boolean {
  if (inputType !== "historyUndo" && inputType !== "historyRedo" || !(target instanceof Node)) return false;
  const dialogs = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]:not([data-image-window])")];
  if (!dialogs.length) return false;
  const owner = document.activeElement?.closest("dialog[open]:not([data-image-window])");
  return owner ? !owner.contains(target) : !dialogs.some(dialog => dialog.contains(target));
}

export function installModalHistoryGuard(): () => void {
  const guard = (event: InputEvent) => {
    if (blocksModalHistory(event.inputType, event.target)) event.preventDefault();
  };
  document.addEventListener("beforeinput", guard, true);
  return () => document.removeEventListener("beforeinput", guard, true);
}
