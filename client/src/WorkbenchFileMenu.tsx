import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { PanelRight } from "lucide-react";
import { DesktopMenu } from "./DesktopMenu.js";
import { t } from "./i18n.js";
import type { WorkbenchFile } from "./workbench-file.js";

export function useWorkbenchFileMenu(open: ((file: WorkbenchFile) => void) | undefined) {
  const id = useId();
  const trigger = useRef<HTMLElement | null>(null);
  const [selection, setSelection] = useState<{ file: WorkbenchFile; point: { x: number; y: number } }>();
  const close = useCallback(() => setSelection(undefined), []);
  const enabled = Boolean(open);
  useEffect(() => { if (!enabled) close(); }, [enabled, close]);
  const show = (file: WorkbenchFile, point: { x: number; y: number }, element: HTMLElement) => {
    trigger.current = element;
    setSelection({ file, point });
  };
  return {
    contextMenu(file: WorkbenchFile, event: MouseEvent<HTMLElement>, element: HTMLElement) {
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      show(file, { x: event.clientX, y: event.clientY }, element);
    },
    keyDown(file: WorkbenchFile, event: KeyboardEvent<HTMLElement>) {
      if (!open || !(event.key === "ContextMenu" || event.key === "F10" && event.shiftKey)) return;
      event.preventDefault();
      event.stopPropagation();
      const element = event.target instanceof HTMLElement ? event.target : event.currentTarget;
      const rect = element.getBoundingClientRect();
      show(file, { x: rect.left, y: rect.bottom }, element);
    },
    menu: selection && open && <DesktopMenu id={id} label={t("文件预览")} open close={close}
      trigger={trigger} placement="down-start" point={selection.point}>
      <button type="button" role="menuitem" onClick={() => open(selection.file)}><PanelRight size={16}/>{t("在侧边栏预览")}</button>
    </DesktopMenu>,
  };
}
