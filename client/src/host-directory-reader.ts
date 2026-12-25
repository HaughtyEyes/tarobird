import { coalescedReader } from "./coalesced-reader.js";
import type { HubConnection } from "./connection.js";
import type { HostDirectory } from "./HostApp.js";
import { readTrayReplyAuthors, type TrayReplyAuthors } from "./windows-tray-activity.js";

export function directoryTraySession(connection: HubConnection, windowsTray: boolean) {
  return windowsTray && connection.state.status === "online" && !connection.state.syncProgress ? connection.sessionEpoch : undefined;
}

/** Scoped to one host registration. Only reuse a successfully read directory
 * across a contiguous run of plain text updates for one known conversation. */
export function observeHostDirectory(connection: HubConnection, windowsTray: boolean, publish: (value: HostDirectory) => void) {
  let previous: { value: HostDirectory; revision: number; session: number; repairs: number; writer: number } | undefined;
  let repairs = 0;
  const reader = coalescedReader(async () => {
    const { cache, sessionEpoch: session } = connection;
    const { cacheRevision: revision, bots, status } = connection.state;
    const traySession = directoryTraySession(connection, windowsTray);
    const before = previous, repair = repairs, writer = cache.directoryWriterEpoch;
    // A failed read must never advance the reusable revision.
    previous = undefined;
    const id = before && status === "online" && !connection.state.syncProgress && before.session === session
      && before.repairs === repair && before.writer === writer && before.value.bots === bots && before.value.traySession === traySession
      ? connection.directoryStreamSince(before.revision) : undefined;
    let value: HostDirectory | undefined;
    let reusable = true;
    if (id && before && Object.hasOwn(before.value.activity, id) && before.value.conversations.some(chat => chat.id === id)) {
      const row = await cache.streamActivity(id);
      // A sibling can update pins and hand the writer back before this
      // transaction returns. Its row alone cannot refresh that directory.
      if (row && writer === cache.directoryWriterEpoch) value = { ...before.value, activity: { ...before.value.activity, [id]: row } };
    }
    if (!value) {
      const [conversations, activity, pins, saved, globalPins] = await Promise.all([
        cache.conversations(), cache.activity(), cache.pins(), cache.botNames(), cache.pins("global"),
      ]);
      // An unfinished legacy projection still needs the full reader's retry behavior.
      reusable = !Object.values(activity).some(row => row.lastMessageAt === undefined || row.sortTimeBackfill);
      value = { conversations, activity, pins, globalPins, traySession,
        bots: bots.length || status === "online" ? bots : saved.filter(bot => !bot.deletedAt).map(bot => ({ engine: "", model: "", effort: "", ...bot, online: 0 })),
      };
    }
    if (traySession !== undefined) {
      const authors: TrayReplyAuthors = before?.session === session ? before.value.trayAuthors ?? Object.create(null) : Object.create(null);
      value.trayAuthors = await readTrayReplyAuthors(connection, value.conversations, value.activity, authors).catch(() => undefined);
    }
    if (reusable) previous = { value, revision, session, writer, repairs: repair };
    return value;
  }, publish);
  const unsubscribe = connection.cache.subscribeSortTimeBackfill(() => { repairs++; reader.request(); });
  return { request: reader.request, close() { unsubscribe(); reader.close(); } };
}
