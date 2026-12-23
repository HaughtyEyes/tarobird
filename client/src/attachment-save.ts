import { useCallback, useSyncExternalStore } from "react";
import { DesktopSaveError, exportAttachment, type ExportDelivery, type ExportStage } from "./attachment-export.js";
import type { SavedAttachment } from "./android-saved-attachment.js";
import type { HubConnection } from "./connection.js";
import type { AttachmentSource } from "./download-buffer.js";
import { t } from "./i18n.js";

export type SavePhase = { kind: "idle" } | { kind: "download"; progress: number; recovering: boolean }
  | { kind: ExportStage } | { kind: "done"; delivery: ExportDelivery; location?: string; restored?: boolean }
  | { kind: "cancelled"; step: "download" | "save" | "share"; retained?: boolean }
  | { kind: "error"; message: string; retry: "open" | "save" | "share" | "external" };
type Snapshot = { phase: SavePhase; saved?: SavedAttachment; controller?: AbortController };
const idle: Snapshot = { phase: { kind: "idle" } };

// The connection owns explicit saves. A card can disappear (navigation, timeline
// virtualization) without cancelling a transfer or keeping its React tree alive.
class Saves {
  private records = new Map<string, Snapshot>();
  private listeners = new Map<string, Set<() => void>>();
  read(id: string) { return this.records.get(id) ?? idle; }
  subscribe(id: string, notify: () => void) {
    const listeners = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) { this.listeners.delete(id); this.trim(); }
    };
  }
  private trim() {
    // Keep native save receipts for the connection lifetime. Only transient
    // feedback can expire. No completed record holds file bytes or a card.
    if (this.records.size <= 128) return;
    for (const [id, record] of this.records) {
      if (!record.controller && !record.saved && record.phase.kind !== "done" && !this.listeners.has(id)) this.records.delete(id);
      if (this.records.size <= 128) break;
    }
  }
  private publish(id: string, snapshot: Snapshot) {
    this.records.delete(id);
    if (snapshot !== idle) this.records.set(id, snapshot);
    this.listeners.get(id)?.forEach(notify => notify());
    if (!snapshot.controller) this.trim();
  }
  restore(id: string, expected: Snapshot, saved: SavedAttachment | null) {
    if (this.read(id) !== expected || expected.controller) return;
    if (expected.saved?.path === saved?.path && expected.saved?.location === saved?.location && !(saved === null && expected.phase.kind === "done")) return;
    const phase = expected.phase.kind === "done" || expected.phase.kind === "idle"
      ? saved ? { kind: "done" as const, delivery: "saved" as const, location: saved.location } : idle.phase
      : expected.phase;
    this.publish(id, saved || phase.kind !== "idle" ? { phase, saved: saved ?? undefined } : idle);
  }
  async start(connection: HubConnection, id: string, name: string, savedKey: string | undefined, preview?: AttachmentSource) {
    const previous = this.read(id);
    if (previous.controller || connection.isClosed) return;
    const controller = new AbortController(), { signal } = controller;
    // Android creates a separate copy. Other writers may replace the old target.
    let saved = savedKey ? previous.saved : undefined;
    let source: AttachmentSource | undefined, progress = 0, recovering = false, stage: ExportStage | undefined;
    const update = (phase: SavePhase) => this.publish(id, { phase, saved, controller });
    const downloading = () => update({ kind: "download", progress, recovering });
    downloading();
    let phase: SavePhase = { kind: "idle" };
    try {
      source = preview?.retain() ?? await connection.file(id, { signal,
        progress: value => { progress = value; downloading(); },
        recovering: value => { recovering = value; downloading(); },
      });
      if (signal.aborted) throw new Error(t("下载已取消。"));
      if (connection.isClosed) throw new Error(t("连接已关闭，下载已停止。"));
      if (connection.attachmentDeleted?.(id)) throw new Error(t("附件已删除"));
      const accepted = await exportAttachment(source.blob, name, {
        browserLock: source.browserLock, savedKey, signal,
        stage: value => { stage = value; update({ kind: value }); },
        delivered: (delivery, path, location) => {
          if (delivery === "saved" && path) saved = { path, location };
          phase = { kind: "done", delivery, location };
        },
      });
      if (!accepted) phase = { kind: "cancelled", step: stage === "handoff" ? "download" : "save" };
    } catch (error) {
      const message = error instanceof Error ? error.message : t("附件不可用");
      phase = signal.aborted ? { kind: "cancelled", step: "download" }
        : { kind: "error", message: stage === "saving" && !(error instanceof DesktopSaveError) ? t("{0}所选位置可能留下不完整的文件。", message) : message, retry: "save" };
    } finally {
      const result = { phase, saved };
      this.publish(id, result);
      if (signal.aborted) void connection.downloadCheckpoints?.load(id).then(checkpoint => {
        if (checkpoint && this.read(id) === result) this.publish(id, { phase: { kind: "cancelled", step: "download", retained: true }, saved });
      }).catch(() => undefined);
      await source?.dispose().catch(() => undefined);
    }
  }
}
const connections = new WeakMap<HubConnection, Saves>();
export function useAttachmentSave(connection: HubConnection, id: string) {
  let registry = connections.get(connection);
  if (!registry) { registry = new Saves(); connections.set(connection, registry); }
  const saves = registry;
  const snapshot = useSyncExternalStore(useCallback(notify => saves.subscribe(id, notify), [saves, id]), () => saves.read(id));
  return { saves, snapshot };
}
