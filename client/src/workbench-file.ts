import { createContext } from "react";
import { z } from "zod";
import { workspaceRequiredPathSchema } from "../../src/client-protocol/workspace-files.js";

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const workbenchFileSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("attachment"), attachmentId: id, name: z.string().min(1).max(512) }).strict(),
  z.object({ source: z.literal("workspace"), botId: id, path: workspaceRequiredPathSchema }).strict(),
]);
export type WorkbenchFile = z.infer<typeof workbenchFileSchema>;

export function workbenchFileName(file: WorkbenchFile): string {
  return file.source === "attachment" ? file.name : file.path.split("/").at(-1)!;
}

export function workbenchFileKey(file: WorkbenchFile): string {
  return JSON.stringify(file.source === "attachment" ? [file.source, file.attachmentId] : [file.source, file.botId, file.path]);
}

// DataTransfer carries only an opaque token. The source and its owning scope
// stay in the originating conversation pane, even during a native OS drag.
export const WORKBENCH_FILE_DRAG_MIME = "application/x-tarobird-workbench-file";
export const WorkbenchFileEntryContext = createContext<{
  open(file: WorkbenchFile): void;
  startDrag(file: WorkbenchFile, transfer: DataTransfer): void;
  endDrag(): void;
} | undefined>(undefined);
