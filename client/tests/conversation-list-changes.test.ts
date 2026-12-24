import { expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConversationActivity } from "../src/storage.js";
import { changedActivity, sameConversationList, samePlain } from "../src/conversation-list-changes.js";

const chat = (id: string, botIds: string[], parentId?: string) => ({ id, botIds, ...(parentId ? { parentId } : {}) }) as unknown as Conversation;
const conversations = [chat("one", ["a"]), chat("topic", ["a"], "one"), chat("two", ["b"])];
const event = (value: number) => ({ at: value }) as unknown as ConversationActivity;
const activity = { one: event(1), topic: event(1), two: event(1) };
type Props = Parameters<typeof sameConversationList>[0];
const row = (slice: Props["slice"], more: Partial<Props> = {}): Props => ({ slice, conversations, activity, ...more });

it("shares diffs by both snapshots when rows compare against different earlier renders", () => {
  const next = { one: activity.one, two: event(2) };
  const intermediate = { ...next, one: event(3) };
  const first = changedActivity(activity, next);
  expect(first).toEqual(new Set(["topic", "two"]));
  expect(changedActivity(intermediate, next)).toEqual(new Set(["one"]));
  expect(changedActivity(activity, next)).toBe(first);
});

it("redraws a row only for its own conversation, its topics or its Bot's chats", () => {
  const two = { ...activity, two: event(2) }, topic = { ...activity, topic: event(2) }, removed = { one: activity.one, two: activity.two };
  const one = { kind: "conversation", id: "one" } as const, botA = { kind: "bot", id: "a" } as const;
  expect(sameConversationList(row(one), row({ ...one }, { activity: two }))).toBe(true);
  expect(sameConversationList(row(botA), row({ ...botA }, { activity: two }))).toBe(true);
  for (const slice of [one, botA]) for (const next of [topic, removed]) expect(sameConversationList(row(slice), row(slice, { activity: next }))).toBe(false);
  expect(sameConversationList(row({ kind: "conversation", id: "two" }), row({ kind: "conversation", id: "two" }, { activity: two }))).toBe(false);
});

it("always redraws lists that can show any conversation", () => {
  const next = { ...activity, two: event(2) }, one = { kind: "conversation", id: "one" } as const;
  expect(sameConversationList(row(undefined), row(undefined, { activity: next }))).toBe(false);
  expect(sameConversationList(row({ kind: "folders" }), row({ kind: "folders" }, { activity: next }))).toBe(false);
  for (const more of [{ inboxFilter: "unread" }, { selection: {} }]) expect(sameConversationList(row(one, more), row(one, { ...more, activity: next }))).toBe(false);
});

it("redraws when the row, the directory or another prop changes", () => {
  const one = { kind: "conversation", id: "one" } as const;
  expect(sameConversationList(row(one), row({ ...one, recent: true }))).toBe(false);
  expect(sameConversationList(row(one), row({ kind: "bot", id: "one" }))).toBe(false);
  expect(sameConversationList(row(one), row(one, { conversations: [...conversations] }))).toBe(false);
  expect(sameConversationList(row(one), { ...row(one), selected: "one" } as Props)).toBe(false);
});

it("compares list data by value and lists added, changed and removed activity", () => {
  expect(samePlain({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] })).toBe(true);
  expect(samePlain({ a: [1, { b: "x" }] }, { a: [1, { b: "y" }] })).toBe(false);
  expect(samePlain([1], { 0: 1 })).toBe(false); expect(samePlain({ a: undefined }, { b: undefined })).toBe(false);
  const after = { one: activity.one, two: event(3), new: event(1) };
  expect([...changedActivity(activity, after)].sort()).toEqual(["new", "topic", "two"]);
  expect(changedActivity(activity, after)).toBe(changedActivity(activity, after));
});
