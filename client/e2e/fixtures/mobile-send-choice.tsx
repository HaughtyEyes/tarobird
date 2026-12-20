import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ClaudeSendChoice } from "../../src/ClaudeSendChoice.js";
import type { HubConnection } from "../../src/connection.js";
import { EngineTasks } from "../../src/EngineTasks.js";
import { PromptQueue } from "../../src/PromptQueue.js";
import { setLocale } from "../../src/i18n.js";
import { installAppViewport } from "../../src/viewport.js";
import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/viewport.css";
import "../../src/mobile-shell.css";

const params = new URLSearchParams(location.search);
const lang = params.get("lang");
if (lang === "en" || lang === "ja" || lang === "zh") setLocale(lang);
const platform = params.get("platform");
if (platform !== "desktop") document.documentElement.dataset.platform = platform === "ios" ? "ios" : "android";
document.documentElement.dataset.theme = params.get("theme") ?? "light";
document.documentElement.dataset.palette = "mono";
installAppViewport(window, document, params.has("keyboardOverlay"));

const engines = ["Codex", "Claude", "Antigravity", "Pi", "OMP", "OpenCode"];
const initialQueue = [{ id: "queued_sample", text: "保留队列中的第一条消息" }];
const queues = new Map(engines.map(engine => [engine, [...initialQueue]]));
const connection = {
  identity: { hubPublicKey: "fixture_host" },
  state: { status: "online", user: { id: "owner", role: "owner" } },
  http: async (route: string) => {
    const [, pathname = ""] = route.split("/conversations/");
    const [conversationId] = pathname.split("/");
    const queue = queues.get(conversationId!) ?? [];
    if (route.includes("/tasks?")) return {
      supported: true,
      tasks: [{ id: "task", label: "检查样例", kind: "shell", mode: "foreground", status: "running", canStop: false, updatedAt: 1 }],
    };
    return {
      supported: true, revision: String(queue.length), botId: "bot", conversationId,
      capabilities: { reorder: false, edit: false, cancel: false },
      items: queue.map(({ id, text }) => ({
        state: "queued", canEdit: false, canCancel: false, canMove: false,
        message: { id, conversationId, authorId: "owner", authorType: "user", status: "complete", version: 1, createdAt: 1, blocks: [{ type: "text", text }] },
      })),
    };
  },
} as unknown as HubConnection;

function Fixture() {
  const [engine, setEngine] = useState(engines[0]!);
  const [choice, setChoice] = useState<Record<string, boolean>>({});
  const [draft, setDraft] = useState("");
  const [attachment, setAttachment] = useState(false);
  const [revision, setRevision] = useState(0);
  const [receipt, setReceipt] = useState("");
  const next = attachment || (choice[engine] ?? false);
  const send = () => {
    if (!draft.trim()) return;
    setReceipt(`${engine}: ${next ? "queue" : "supplement"} · ${draft}`);
    if (next) {
      queues.get(engine)?.push({ id: `queued_${revision}`, text: draft });
      setRevision(revision + 1);
    }
    setDraft("");
    setAttachment(false);
  };
  const phone = platform !== "desktop";
  return <div className="app-shell" style={{ position: "fixed", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
    <header style={{ padding: 12 }}>
      <label>Bot <select aria-label="Bot" value={engine} onChange={e => { setEngine(e.target.value); setReceipt(""); }}>
        {engines.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <p role="status">{receipt}</p>
    </header>
    <div className="composer-wrap">
      <div className={`composer-accessories is-compact ${phone ? "is-phone" : "is-capsule-row"}`}>
        {!params.has("noTasks") && <EngineTasks key={`tasks-${engine}`} connection={connection} conversationId={engine} botId="bot"
          available active online activity="replying" compactLabel/>}
        <PromptQueue key={`queue-${engine}`} connection={connection} conversationId={engine} botId="bot" phone={phone}
          available active online cacheRevision={revision} messageCount={revision} locate={() => {}}/>
        <ClaudeSendChoice key={`choice-${engine}`} compact next={next} lockedToNext={attachment} disabled={false}
          change={value => setChoice(prev => ({ ...prev, [engine]: value }))} explicitSteering={engine === "Codex"}/>
      </div>
      <div className="composer-input-row">
        <div className="composer">
          <textarea aria-label="消息" rows={1} value={draft} onChange={e => setDraft(e.target.value)}/>
          <div className="composer-toolbar">
            <label><input type="checkbox" checked={attachment} onChange={e => setAttachment(e.target.checked)}/>样例附件</label>
            <button type="button" onClick={send}>发送</button>
          </div>
        </div>
      </div>
    </div>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Fixture/>);
