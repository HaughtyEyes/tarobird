import { createHash } from "node:crypto";
import { explicitGroupQuestions } from "../client-protocol/group-handoff.js";
import { anyRun, RUN_FINAL_ANSWER_ELEMENT } from "../client-protocol/run.js";
import type { HubStore } from "./store.js";
import { parseStoredDeliveryTurnOutcome } from "../client-protocol/bot-messages.js";
import type { Block, HubEvent, Message } from "../client-protocol/index.js";
import type { HubDatabase } from "./database.js";
import type { HubGroupHandoffs } from "./group-handoffs.js";
import { roomTranscriptText } from "./group-room-context.js";

/** Enqueue in the same transaction that records a real delivery receipt or
 * remote answer. Only ordinary shared-room inputs are eligible. */
export async function retainGroupSettlement(db: HubDatabase, messageId: string, speakerKey: string): Promise<void> {
  await db.run(`INSERT OR IGNORE INTO group_handoff_pending(input_id,speaker_key)
    SELECT message_id,? FROM group_room_posts WHERE message_id=?`, [speakerKey, messageId]);
}

/** Bridges a crash after settlement but before hand-off reservation. Normal
 * delivery removes the row with the reservation transaction's turn marker. */
export async function recoverGroupSettlements(db: HubDatabase, handoffs: HubGroupHandoffs): Promise<void> {
  const pending = await db.serial(() => db.all<{
    input_id: string; speaker_key: string; conversation_id: string; bot_id: string | null;
    status: string | null; outcome_json: string | null; answer: string | null;
  }>(`SELECT p.input_id,p.speaker_key,m.conversation_id,d.bot_id,d.status,d.outcome_json,a.blocks_json AS answer
     FROM group_handoff_pending p JOIN messages m ON m.id=p.input_id
     LEFT JOIN deliveries d ON d.message_id=p.input_id AND p.speaker_key='local:'||d.bot_id
     LEFT JOIN group_remote_questions q ON q.conversation_id=m.conversation_id AND q.source_message_id=m.id
       AND q.member_key=p.speaker_key AND q.stopped_unanswered=0
     LEFT JOIN messages a ON a.id=q.answer_message_id AND a.status='complete'
     ORDER BY p.rowid LIMIT 64`));
  for (const row of pending) {
    if (row.bot_id && row.status === "accepted") {
      await handoffs.localTurnSettled(row.bot_id, row.input_id, parseStoredDeliveryTurnOutcome(row.outcome_json));
    } else if (row.bot_id && row.status === "failed") {
      await handoffs.localTurnFailed(row.bot_id, row.input_id, "failed");
    } else if (row.answer) {
      await handoffs.remoteAnswered({ conversationId: row.conversation_id, memberKey: row.speaker_key,
        sourceMessageId: row.input_id, text: roomTranscriptText(JSON.parse(row.answer) as Block[]) });
    }
    // An archived room or removed member may no longer create a turn marker.
    await db.serial(() => db.run("DELETE FROM group_handoff_pending WHERE input_id=? AND speaker_key=?", [row.input_id, row.speaker_key]));
  }
}

/** Caller holds the publication transaction. A scoped result is never a
 * room input. A foreground result arriving after settlement cannot re-open
 * the turn either. Report these cases without creating a new delivery. */
export async function lateQuestionNotice(store: HubStore, message: Message, previous?: Message): Promise<HubEvent | undefined> {
  if (message.status !== "complete" || !message.replyTo || message.authorType !== "bot") return;
  const background = message.blocks.some(block => block.type === "card" && block.extra?.scopedRun !== undefined
    && anyRun(block)?.phase === "done" && block.elements.some(element => element.type === "markdown"
      && element.name === RUN_FINAL_ANSWER_ELEMENT && explicitGroupQuestions(element.text ?? "").length));
  if (!background) {
    if (!explicitGroupQuestions(roomTranscriptText(message.blocks)).length) return;
    // Journal and metadata refreshes may re-publish the already routed card.
    if (previous?.status === "complete" && explicitGroupQuestions(roomTranscriptText(previous.blocks)).length) return;
  }
  const row = await store.db.get<{ settled: number }>(`
    SELECT t.input_message_id IS NOT NULL AS settled FROM group_room_posts p
    JOIN messages m ON m.id=p.message_id AND m.conversation_id=? AND m.status!='deleted'
    JOIN deliveries d ON d.message_id=p.message_id AND d.bot_id=?
    LEFT JOIN group_handoff_turns t ON t.input_message_id=p.message_id AND t.speaker_key='local:'||d.bot_id
    WHERE p.message_id=?`, [message.conversationId, message.authorId, message.replyTo]);
  if (!row || (!background && !row.settled)) return;
  const clientMsgId = "gh_notice_" + createHash("sha256").update(message.id).digest("hex");
  if (await store.db.get("SELECT 1 FROM messages WHERE author_id='system' AND client_msg_id=?", [clientMsgId])) return;
  const text = background ? "提问未派发，后台回复不会触发提问。 · Question not sent. Background replies cannot ask members."
    : "提问未派发，原回合已结束。 · Question not sent. The original turn has ended.";
  return (await store.insertGroupHandoffLineInTransaction({
    conversationId: message.conversationId, clientMsgId, roomPost: false, mentions: [], recipientKeys: [], text,
  })).event;
}
