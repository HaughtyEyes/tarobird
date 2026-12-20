import readline from "node:readline";

const input = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const trace = (type, value) => process.send({ type, value });
let main;
let parentContext;
const sideQuestions = new Map();
let nextSideId = 0;
let pendingSide;

const finishMain = () => {
  const turn = main;
  main = undefined;
  emit({ type: "message_end", messageId: turn.id,
    message: { role: "assistant", content: [{ type: "text", text: "Fixture main turn finished" }], stopReason: "stop" } });
  emit({ type: "prompt_result", id: turn.id, agentInvoked: true, status: "completed", sessionSettled: true });
  emit({ type: "session_settled" });
};

process.on("message", message => { if (message === "finish-main" && main) finishMain(); });
input.on("close", () => process.disconnect?.());
emit({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
for await (const line of input) {
  const command = JSON.parse(line);
  const reply = data => emit({ id: command.id, type: "response", command: command.type, success: true, data });
  switch (command.type) {
    case "negotiate_protocol": reply({ protocolVersion: 2 }); break;
    case "get_state": reply({
      thinkingLevel: "medium", sessionId: "omp-native-fixture", isStreaming: !!main, isCompacting: false,
      isSettled: !main, hasPendingAsyncWork: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
      interruptMode: "immediate", autoCompactionEnabled: true, messageCount: parentContext ? 2 : 0, pendingMessageCount: 0,
    }); break;
    case "get_entries": reply({ entries: [], leafId: null }); break;
    case "get_available_commands": reply({ commands: [] }); break;
    case "prompt": {
      trace("prompt", command.message);
      main = command;
      reply();
      emit({ type: "agent_start" });
      if (command.message.includes("PARENT-MARKER-73")) parentContext = "PARENT-MARKER-73";
      if (!command.message.includes("hold-main")) finishMain();
      break;
    }
    case "btw": {
      const id = command.recordId ?? `fixture-side-${++nextSideId}`;
      const previous = sideQuestions.get(id);
      const question = command.question;
      const record = { id, question, answer: "", status: "running", createdAt: 1, updatedAt: 1 };
      trace("btw", { id, question, previous, duringMain: !!main });
      reply({ record });
      if (question.includes("hold-side")) { pendingSide = record; break; }
      const answer = previous ? `Previous side question: ${previous}` : `Context: ${parentContext ?? "missing"}`;
      sideQuestions.set(id, question);
      emit({ type: "btw_delta", recordId: id, delta: answer });
      emit({ type: "btw_record", record: { ...record, answer, status: "complete", updatedAt: 2 } });
      break;
    }
    case "btw_cancel":
      trace("btw_cancel", command.recordId);
      reply({ cancelled: true });
      if (pendingSide?.id === command.recordId) {
        emit({ type: "btw_record", record: { ...pendingSide, status: "cancelled", updatedAt: 2 } });
        pendingSide = undefined;
      }
      break;
    default:
      if (["abort", "steer", "follow_up", "switch_session", "new_session"].includes(command.type)) trace(command.type, command.message);
      reply({});
  }
}
