import { useRef, useState } from "react";

type AnyFunction = (...args: never[]) => unknown;
type Kept<T> = { source: T; value: T };

const sameField = (before: unknown, after: unknown): boolean => Object.is(before, after)
  || typeof before === "function" && typeof after === "function"
  || Array.isArray(before) && Array.isArray(after) && before.length === after.length && before.every((item, index) => Object.is(item, after[index]));

const sameFields = <T extends object>(before: T, after: T): boolean => {
  const keys = Object.keys(after) as (keyof T)[];
  return keys.length === Object.keys(before).length && keys.every(key => key in before && sameField(before[key], after[key]));
};

/** Builds functions outside the component, so they keep the ref and no render
 * scope (see workspace-callbacks.ts). */
function delegate<T extends object>(value: T, latest: { current: T | undefined }): T {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === "function"
    ? (...args: never[]) => (latest.current?.[key as keyof T] as AnyFunction | undefined)?.(...args) : item])) as T;
}

/** For a context value written inline: consumers draw again only when a plain
 * field changes. Its functions always run the latest render's version. That is
 * right for events. A function that consumers call while they draw also needs a
 * field that changes with its answers (see ShortcutActions.pinSources). */
export function useStableValue<T extends object | undefined>(value: T): T {
  const latest = useRef<object | undefined>(value), kept = useRef<Kept<T>>(undefined);
  latest.current = value;
  const previous = kept.current;
  if (previous && (previous.source === value || previous.source && value && sameFields(previous.source, value))) return previous.value;
  const next = { source: value, value: (value && delegate(value, latest)) as T };
  kept.current = next;
  return next.value;
}

/** Event handlers with an identity that never changes. */
export function useStableActions<T extends Record<string, AnyFunction>>(actions: T): T {
  const latest = useRef<T | undefined>(actions); latest.current = actions;
  return useState(() => delegate(actions, latest))[0];
}
