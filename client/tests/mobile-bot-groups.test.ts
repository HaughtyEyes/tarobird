import { expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import { buildConversationRows, type InboxHost } from "../src/conversation-inbox.js";
import { groupMobileBotRows } from "../src/mobile-bot-groups.js";

function chat(id: string, createdAt: number, fields: Partial<Conversation> = {}): Conversation {
  return { id, title: id, createdAt, ownerId: "owner", type: "direct", botIds: ["writer"], archived: false, ...fields };
}
function host(id: string, conversations: Conversation[]): InboxHost {
  return {
    id, name: id, conversations, activity: {}, pins: [],
    bots: [{ id: "writer", name: "Writer", online: 1 }] as InboxHost["bots"],
    connection: { state: { status: "online" } } as InboxHost["connection"],
  };
}

it("isolates identical Bot and conversation IDs by Host, preserving pin order and totals", () => {
  const a = host("a", [chat("old", 1), chat("same", 3)]);
  const b = host("b", [chat("same", 2)]);
  a.pins = ["old"];
  a.activity.same = { at: 3, lastContentSeq: 2, preview: "", unread: { m: 2 } };
  const hosts = [b, a];
  const rows = buildConversationRows(hosts);
  const { groups, standalone } = groupMobileBotRows(hosts, rows);
  expect(standalone).toEqual([]);
  expect(groups.map(g => [g.host.id, g.unread, g.rows.map(row => row.conversation.id)])).toEqual([
    ["a", 1, ["old", "same"]], ["b", 0, ["same"]],
  ]);
  expect(groups[0]!.key).not.toBe(groups[1]!.key);
  expect(groupMobileBotRows(hosts, rows.filter(r => r.unread)).groups.map(g => g.host.id)).toEqual(["a"]);
});

it("keeps groups, topics, multiple recipients and missing Bots visible exactly once", () => {
  const h = host("one", [chat("direct", 1), chat("room", 2, { type: "group" }),
    chat("missing", 3, { botIds: ["unknown"] }), chat("many", 4, { botIds: ["writer", "another"] })]);
  const rows = buildConversationRows([h]);
  const topic = { ...rows[0]!, conversation: chat("topic", 5, { parentId: "room" }) };
  const { groups, standalone } = groupMobileBotRows([h], [...rows, topic]);
  expect(groups.map(g => g.rows.map(r => r.conversation.id))).toEqual([["direct"]]);
  expect(standalone.map(r => r.conversation.id).sort()).toEqual(["many", "missing", "room", "topic"]);
});

it("lists every Bot of a Host on request, the ones without a conversation last", () => {
  const h = host("one", [chat("direct", 1)]);
  h.bots = [{ id: "idle", name: "Idle", online: 1 }, ...h.bots] as InboxHost["bots"];
  const rows = buildConversationRows([h]);
  expect(groupMobileBotRows([h], rows).groups.map(g => g.bot.id)).toEqual(["writer"]);
  const { groups } = groupMobileBotRows([h, host("two", [])], rows, each => each.bots);
  expect(groups.map(g => [g.host.id, g.bot.id, g.rows.length])).toEqual([["one", "writer", 1], ["one", "idle", 0], ["two", "writer", 0]]);
});
