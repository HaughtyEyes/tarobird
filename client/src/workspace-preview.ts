import { WORKSPACE_FILES_PASSIVE_PREVIEW_CAPABILITY, workspacePreviewResponseSchema } from "../../src/client-protocol/workspace-files.js";
import type { HubConnection } from "./connection.js";

export async function readWorkspacePreview(connection: HubConnection, conversationId: string, botId: string, path: string, signal: AbortSignal, options: { reveal: boolean; passive?: boolean }) {
  const query = new URLSearchParams({ botId, path });
  if (options.reveal) query.set("reveal", "1");
  if (options.passive && connection.state.hostCapabilities?.includes(WORKSPACE_FILES_PASSIVE_PREVIEW_CAPABILITY)) query.set("passive", "1");
  const raw = await connection.http<unknown>(`/api/conversations/${conversationId}/workspace-files/preview?${query}`, { signal, cache: "no-store" });
  const preview = workspacePreviewResponseSchema.parse(raw);
  if (preview.path !== path) throw new Error("workspace_preview_path_mismatch");
  return preview;
}

export function decodeWorkspacePreviewBlob(base64: string, mime: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
