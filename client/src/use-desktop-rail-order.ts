import { useMemo, useSyncExternalStore } from "react";

/** Small, device-local preferences shared by the mounted desktop surfaces. */
export function desktopRailValue(key: string) {
  const listeners = new Set<() => void>();
  let unsaved: string | undefined;
  const getSnapshot = () => {
    try { return unsaved ?? localStorage.getItem(key); } catch { return unsaved ?? null; }
  };
  const subscribe = (listener: () => void) => {
    const onStorage = (event: StorageEvent) => { if (event.key === key || !event.key) listener(); };
    window.addEventListener("storage", onStorage);
    listeners.add(listener);
    return () => { window.removeEventListener("storage", onStorage); listeners.delete(listener); };
  };
  const write = (next: string) => {
    try { localStorage.setItem(key, next); unsaved = undefined; } catch { unsaved = next; }
    listeners.forEach(notify => notify());
    return unsaved === undefined;
  };
  return { subscribe, getSnapshot, write };
}

/** Only a successful drag changes the conversation order. */
export function desktopRailStorage(key: string) {
  const { subscribe, getSnapshot, write } = desktopRailValue(key);
  const read = (raw: string | null): string[] => {
    try {
      const parsed: unknown = JSON.parse(raw ?? "[]");
      if (Array.isArray(parsed)) return [...new Set(parsed.filter((value): value is string => typeof value === "string"))];
    } catch { /* Discard malformed display state. */ }
    return [];
  };
  const update = (change: (previous: string[]) => string[]) => {
    write(JSON.stringify(change(read(getSnapshot()))));
  };
  function useOrder() {
    const raw = useSyncExternalStore(subscribe, getSnapshot);
    return useMemo(() => read(raw), [raw]);
  }
  return { useOrder, update };
}

/** Substitutes the specified order into the slots occupied by matching items.
 * Missing entries keep their slots until their Host becomes available again. */
export function applyRailOrder(keys: string[], order: string[]): string[] {
  const present = new Set(keys);
  const matched = order.filter(key => present.has(key));
  const ordered = new Set(matched);
  let index = 0;
  return keys.map(key => ordered.has(key) ? matched[index++] : key);
}

export function moveRailItem(keys: string[], source: string, anchor: string, after: boolean): string[] {
  const from = keys.indexOf(source), to = keys.indexOf(anchor);
  if (from < 0 || to < 0 || source === anchor) return keys;
  const index = to + Number(after) - Number(from < to);
  if (from === index) return keys;
  const result = keys.filter(key => key !== source);
  result.splice(index, 0, source);
  return result;
}
