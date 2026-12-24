import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConversationActivity } from "./storage.js";
import type { SidebarSlice } from "./ConversationList.js";

type Activity = Record<string, ConversationActivity>;

/** Plain list data only: strings, numbers, arrays and records of them. */
export function samePlain(before: unknown, after: unknown): boolean {
  if (Object.is(before, after)) return true;
  if (!before || !after || typeof before !== "object" || typeof after !== "object" || Array.isArray(before) !== Array.isArray(after)) return false;
  const keys = Object.keys(after);
  return keys.length === Object.keys(before).length
    && keys.every(key => Object.hasOwn(before, key) && samePlain((before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key]));
}

// Rows share the diff for a pair of snapshots. Both keys must be weak:
// a strong reference to the previous snapshot retains the whole update chain.
const differences = new WeakMap<Activity, WeakMap<Activity, ReadonlySet<string>>>();
export function changedActivity(before: Activity, after: Activity): ReadonlySet<string> {
  let pairs = differences.get(after);
  if (!pairs) {
    pairs = new WeakMap();
    differences.set(after, pairs);
  }
  const known = pairs.get(before);
  if (known) return known;
  const ids = new Set<string>();
  for (const id of Object.keys(after)) if (before[id] !== after[id]) ids.add(id);
  for (const id of Object.keys(before)) if (!Object.hasOwn(after, id)) ids.add(id);
  pairs.set(before, ids);
  return ids;
}
const indexes = new WeakMap<readonly Conversation[], ReadonlyMap<string, Conversation>>();
export function conversationIndex(conversations: readonly Conversation[]): ReadonlyMap<string, Conversation> {
  let index = indexes.get(conversations);
  if (!index) { index = new Map(conversations.map(item => [item.id, item])); indexes.set(conversations, index); }
  return index;
}

/** The conversations a slice shows, or undefined when it can show any of them.
 * A Bot slice lists its chats; a conversation slice folds its topics in. */
export function sliceShows(slice: SidebarSlice | undefined): ((conversation: Conversation) => boolean) | undefined {
  if (slice?.kind === "bot") return conversation => conversation.botIds.includes(slice.id);
  if (slice?.kind === "conversation") return conversation => conversation.id === slice.id || conversation.parentId === slice.id;
  return undefined;
}

type ListProps = { slice?: SidebarSlice; conversations: Conversation[]; activity: Activity; inboxFilter?: unknown; selection?: unknown };
/** Whether a rendered list or slice would come out the same. Messages change
 * the activity map many times a second, but each one belongs to one row: the
 * other rows skip the whole-directory work behind them. Handlers are not
 * compared; ConversationList passes ones that never change. */
export function sameConversationList<T extends ListProps>(before: T, after: T): boolean {
  const keys = Object.keys(after) as (keyof T)[];
  if (keys.length !== Object.keys(before).length) return false;
  for (const key of keys) {
    if (Object.is(before[key], after[key]) || key === "activity") continue;
    if (key === "slice" && after.slice && before.slice?.kind === after.slice.kind && (after.slice.kind === "bot" || after.slice.kind === "conversation")
      && samePlain(before.slice, after.slice)) continue;
    return false;
  }
  if (before.activity === after.activity) return true;
  // A filter or the board picker decides from every conversation's activity.
  const shows = after.inboxFilter || after.selection ? undefined : sliceShows(after.slice);
  if (!shows) return false;
  const index = conversationIndex(after.conversations);
  for (const id of changedActivity(before.activity, after.activity)) {
    const conversation = index.get(id);
    if (conversation && shows(conversation)) return false;
  }
  return true;
}

/** A freshly sorted inbox reconstructs the plain row and ticket data. Compare
 * everything else by identity, including handlers and the owning connection.
 * Tree and multi-selection rows keep their existing eager update behaviour. */
export function sameInboxRow<T extends { inbox?: unknown; selection?: unknown; bulk?: unknown }>(before: T, after: T): boolean {
  if (!before.inbox || !after.inbox || before.selection || after.selection || before.bulk || after.bulk) return false;
  const keys = Object.keys(after) as (keyof T)[];
  return keys.length === Object.keys(before).length && keys.every(key => Object.hasOwn(before, key) && (
    Object.is(before[key], after[key]) || (key === "inbox" || key === "tickets") && samePlain(before[key], after[key])
  ));
}
