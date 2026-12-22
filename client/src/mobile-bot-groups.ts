import { isTicketConversation, type InboxHost, type InboxRow } from './conversation-inbox.js';

type BotGroup = {
  key: string;
  host: InboxHost;
  bot: InboxHost['bots'][number];
  rows: InboxRow[];
  lastActivity: number;
  unread: number;
  attention: number;
};

/** Input already respects the active Host, visibility, filters and pin order.
 * Keep shared conversations and topics intact rather than assigning them to
 * the first Bot. A missing directory entry must not hide an existing chat.
 * `everyBot` also lists Bots without a conversation, after the ones in use. */
export function groupMobileBotRows(hosts: InboxHost[], rows: InboxRow[], everyBot?: (host: InboxHost) => InboxHost['bots']) {
  const directory = new Map(hosts.map(host => [host.id, {
    host, bots: new Map(host.bots.map(bot => [bot.id, bot])),
  }]));
  const groups = new Map<string, BotGroup>();
  const standalone: InboxRow[] = [];
  for (const row of rows) {
    const chat = row.conversation;
    const owner = directory.get(row.hostId);
    const bot = owner?.bots.get(chat.botIds[0] ?? '');
    if (!owner || !bot || chat.type !== 'direct' || chat.parentId || chat.botIds.length !== 1 || isTicketConversation(chat)) {
      standalone.push(row);
      continue;
    }
    const key = JSON.stringify([row.hostId, bot.id]);
    let group = groups.get(key);
    if (!group) {
      group = { key, host: owner.host, bot, rows: [], lastActivity: 0, unread: 0, attention: 0 };
      groups.set(key, group);
    }
    group.rows.push(row);
    group.lastActivity = Math.max(group.lastActivity, row.sortAt);
    group.unread += row.unread;
    group.attention += row.attention.length;
  }
  for (const host of everyBot ? hosts : []) for (const bot of everyBot!(host)) {
    const key = JSON.stringify([host.id, bot.id]);
    if (!groups.has(key)) groups.set(key, { key, host, bot, rows: [], lastActivity: 0, unread: 0, attention: 0 });
  }
  return { standalone, groups: [...groups.values()].sort((a, b) => b.lastActivity - a.lastActivity
    || a.bot.name.localeCompare(b.bot.name) || a.key.localeCompare(b.key)) };
}
