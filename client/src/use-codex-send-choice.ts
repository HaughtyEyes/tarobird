import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { HubConnection } from './connection.js';

type Status = { targetId?: string; idle?: boolean; activeReplyId?: string; replyFinished?: (id: string) => boolean };
type Store = { queueTargets: Map<string, string>; listeners: Set<() => void> };
const stores = new WeakMap<HubConnection, Store>();

/** A newly confirmed task defaults to supplement. Keep the last choice when
 * polling is inconclusive so Send can still preflight against the same task. */
export function codexChoiceForStatus(previousTargetId: string | undefined, queueTargetId: string | undefined, status: Status) {
  if (status.idle) return undefined;
  const targetId = status.targetId ?? previousTargetId;
  return targetId ? { targetId, next: targetId === queueTargetId } : undefined;
}

export function useCodexSendChoice(connection: HubConnection, userId: string | undefined, conversationId: string, botId: string | undefined, status: Status) {
  let entry = stores.get(connection);
  if (!entry) { entry = { queueTargets: new Map(), listeners: new Set() }; stores.set(connection, entry); }
  const store = entry, key = JSON.stringify([userId, conversationId, botId]);
  const subscribe = useCallback((notify: () => void) => { store.listeners.add(notify); return () => { store.listeners.delete(notify); }; }, [store]);
  const snapshot = useCallback(() => store.queueTargets.get(key), [store, key]);
  const queuedTargetId = useSyncExternalStore(subscribe, snapshot);
  // Capability is observed by individual views. Only share the manual choice:
  // another pane's older poll cannot overwrite this pane's confirmed target.
  const [confirmed, setConfirmed] = useState<{ store: Store; key: string; targetId: string; replyId?: string }>();
  const previous = confirmed?.store === store && confirmed.key === key ? confirmed : undefined;
  const previousTargetId = previous?.targetId;
  // A completed card restores ordinary Send immediately. The same task can
  // publish a continuation card, so only worker status retires its queue choice.
  const replyFinished = !status.targetId && !!previous?.replyId && !!status.replyFinished?.(previous.replyId);
  const choice = codexChoiceForStatus(previousTargetId, queuedTargetId, { targetId: status.targetId, idle: status.idle || replyFinished });
  const targetId = status.idle ? undefined : status.targetId ?? previousTargetId;
  const replyId = targetId ? (status.targetId ? status.activeReplyId : undefined) ?? (targetId === previousTargetId ? previous?.replyId : undefined) : undefined;
  const chosenTarget = choice?.targetId;
  const clearQueue = useCallback((target: string) => {
    if (store.queueTargets.get(key) !== target) return;
    store.queueTargets.delete(key);
    for (const notify of store.listeners) notify();
  }, [store, key]);
  const choose = useCallback((next: boolean) => {
    if (!chosenTarget) return;
    if (!next) { clearQueue(chosenTarget); return; }
    if (store.queueTargets.get(key) === chosenTarget) return;
    store.queueTargets.set(key, chosenTarget);
    for (const notify of store.listeners) notify();
  }, [store, key, chosenTarget, clearQueue]);
  useEffect(() => {
    const retiredTarget = previousTargetId ?? queuedTargetId;
    if (retiredTarget && (status.idle || status.targetId && status.targetId !== retiredTarget)) clearQueue(retiredTarget);
    if (targetId !== previousTargetId || replyId !== previous?.replyId) setConfirmed(targetId ? { store, key, targetId, replyId } : undefined);
  }, [store, key, status.idle, status.targetId, queuedTargetId, targetId, previousTargetId, replyId, previous?.replyId, clearQueue]);
  return { choice, choose };
}
