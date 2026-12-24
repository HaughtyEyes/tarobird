// Run separately from the regular test suite with Node 24:
// node --expose-gc client/scripts/check-conversation-retention.mjs
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { changedActivity } from "../src/conversation-list-changes.ts";

assert.ok(global.gc, "Run this check with --expose-gc");
function updateStream() {
  const previous = [];
  let latest = { chat: { at: 0 } };
  for (let at = 1; at <= 1500; at++) {
    const next = { chat: { at } };
    previous.push(new WeakRef(latest));
    assert.ok(changedActivity(latest, next).has("chat"));
    latest = next;
  }
  return { previous, latest };
}

const { previous, latest } = updateStream();
// WeakRef keeps targets alive until the end of the current job. Keep the
// latest snapshot reachable while collecting the rest, as a mounted row does.
for (let i = 0; i < 5; i++) {
  await setImmediate();
  global.gc();
}
const retained = previous.filter(ref => ref.deref()).length;
assert.equal(latest.chat.at, previous.length);
assert.equal(retained, 0, `${retained} old activity snapshots still reachable`);
console.log(`Released all ${previous.length} earlier conversation activity snapshots`);
