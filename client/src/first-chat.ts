import { useSyncExternalStore } from "react";

// One record per device: the chat opened by the first local Bot. It is written
// once, by that creation, so a later Bot or chat can never qualify for it.
const KEY = "tarobird:first-chat:v1";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
const write = (value: string | null) => {
  // A blocked store only loses an optional suggestion.
  try { if (value === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, value); } catch { return; }
  for (const listener of listeners) listener();
};
// Older installations keep their existing two suggestions. Only a newly
// created first chat opts into the extra card. Dismissal restores the old
// record without touching the other suggestions or creating a device ID.
const recordOf = (hostKey: string, conversationId: string, offerPhone?: true) =>
  JSON.stringify({ hostKey, conversationId, offerPhone });

export const rememberFirstChat = (hostKey: string | undefined, conversationId: string) => { if (hostKey) write(recordOf(hostKey, conversationId, true)); };
export const forgetFirstChat = () => write(null);
export function useFirstChat(hostKey: string | undefined, conversationId: string | undefined) {
  const saved = useSyncExternalStore(subscribe, read);
  if (!saved || !hostKey || !conversationId) return { isFirstChat: false };
  const original = recordOf(hostKey, conversationId);
  if (saved !== recordOf(hostKey, conversationId, true)) return { isFirstChat: saved === original };
  return { isFirstChat: true, dismissPhone: () => {
    // A stale handler must never recreate the marker after a message or overwrite another chat.
    if (read() === saved) write(original);
  } };
}
