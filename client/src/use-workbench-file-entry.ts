import { useCallback, useLayoutEffect, useMemo, useRef, type DragEvent } from "react";
import { WORKBENCH_FILE_DRAG_MIME, type WorkbenchFile } from "./workbench-file.js";

const destination = "[data-workbench-file-drop]";
function dropZone(event: DragEvent<HTMLElement>) {
  const element = event.target instanceof Element ? event.target.closest<HTMLElement>(destination) : null;
  return element && event.currentTarget.contains(element) ? element : undefined;
}

export function useWorkbenchFileEntry(enabled: boolean, scope: string, owner: object, open: (file: WorkbenchFile) => void) {
  const drag = useRef<{ token: string; file: WorkbenchFile } | undefined>(undefined);
  const highlighted = useRef<HTMLElement | undefined>(undefined);
  const highlight = useCallback((element?: HTMLElement) => {
    if (highlighted.current === element) return;
    highlighted.current?.removeAttribute("data-workbench-file-dragover");
    element?.setAttribute("data-workbench-file-dragover", "");
    highlighted.current = element;
  }, []);
  const endDrag = useCallback(() => { drag.current = undefined; highlight(); }, [highlight]);
  useLayoutEffect(() => endDrag, [enabled, scope, owner, endDrag]);

  const entry = useMemo(() => enabled ? {
    open,
    startDrag(file: WorkbenchFile, transfer: DataTransfer) {
      const token = crypto.randomUUID();
      transfer.setData(WORKBENCH_FILE_DRAG_MIME, token);
      transfer.effectAllowed = "copy";
      drag.current = { token, file };
    },
    endDrag,
  } : undefined, [enabled, endDrag, open]);

  return { entry, dropHandlers: {
    onDragOver(event: DragEvent<HTMLElement>) {
      const zone = enabled && drag.current && event.dataTransfer.types.includes(WORKBENCH_FILE_DRAG_MIME) ? dropZone(event) : undefined;
      highlight(zone);
      if (!zone) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (highlighted.current && !(event.relatedTarget instanceof Node && highlighted.current.contains(event.relatedTarget))) highlight();
    },
    onDrop(event: DragEvent<HTMLElement>) {
      const pending = drag.current;
      if (!enabled || !pending || !dropZone(event) || event.dataTransfer.getData(WORKBENCH_FILE_DRAG_MIME) !== pending.token) return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
      open(pending.file);
    },
  }};
}
