import { useContext, useEffect, useRef, useState } from "react";
import { Star, X } from "lucide-react";
import type { Message } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import type { UserReply } from "./user-reply-status.js";
import { BotMessageHostsContext, LocalHostKeyContext } from "./bot-message-hosts.js";
import { t } from "./i18n.js";
import { alreadyOffered, eligibleAfterReply, invitationReceipt, reserveInvitation } from "./project-invitation.js";
import { ProjectStar } from "./ProjectStar.js";
import "./project-invitation.css";

type Chat = {
  connection: HubConnection;
  messages: readonly Message[];
  replies: ReadonlyMap<string, UserReply[]>;
  idle: boolean;
};

// Only a send from this desktop and a confirmed successful foreground reply
// count. Reopening a long history (including after upgrade) contributes zero.
export function ChatInvitation({ connection, messages, replies, idle }: Chat) {
  const [eligible, setEligible] = useState(() => eligibleAfterReply());
  const sent = useRef(new Set<string>());
  useEffect(() => {
    if (eligible || alreadyOffered()) return;
    const ids = sent.current;
    const unsubscribe = connection.subscribeOutboxQueued(frame => {
      if (frame.type !== "message.send" || alreadyOffered()) return;
      if (ids.size >= 32) ids.delete(ids.values().next().value!);
      ids.add(frame.clientMsgId);
    });
    return () => { unsubscribe(); ids.clear(); };
  }, [connection, eligible]);
  useEffect(() => {
    if (!sent.current.size || eligible) return;
    for (const m of messages) {
      if (m.authorType !== "user" || !m.clientMsgId || !sent.current.has(m.clientMsgId)) continue;
      const answer = replies.get(m.id);
      if (answer?.length !== 1 || answer[0]?.state !== "done") continue;
      sent.current.delete(m.clientMsgId);
      if (eligibleAfterReply(new Date())) { setEligible(true); break; }
    }
  }, [messages, replies, eligible]);
  return eligible && idle ? <ProjectInvitation/> : null;
}

function hasOverlay() {
  return Array.from(document.querySelectorAll('[role="dialog"], [role="menu"], dialog[open], .desktop-update-toast'))
    .some(element => element.getClientRects().length);
}

function foreground() {
  return !document.hidden && document.hasFocus() && !hasOverlay() && !document.querySelector(".first-chat-setup");
}

export function ProjectInvitation({ placement = "idle" }: { placement?: "welcome" | "first" | "idle" }) {
  const idle = placement === "idle";
  const hosts = useContext(BotMessageHostsContext);
  const latest = useRef(hosts);
  latest.current = hosts;
  const localKey = useContext(LocalHostKeyContext);
  const [visible, setVisible] = useState(false);
  const close = () => setVisible(false);
  useEffect(() => {
    if (!localKey || alreadyOffered()) return;
    let alive = true, generation = 0;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      const attempt = ++generation;
      timer = setTimeout(async () => {
        if (idle && !foreground()) return;
        const granted = await reserveInvitation(latest.current, localKey);
        if (alive && granted && generation === attempt && (!idle || foreground())) setVisible(true);
      }, idle ? 30_000 : 0);
    };
    const events = ["keydown", "pointerdown", "wheel", "input", "focus", "blur", "visibilitychange"];
    const reset = () => {
      if (!alreadyOffered()) schedule();
      else { generation++; clearTimeout(timer); }
    };
    schedule();
    if (idle) for (const event of events) window.addEventListener(event, reset, true);
    return () => {
      alive = false;
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, reset, true);
    };
  }, [idle, localKey]);
  useEffect(() => {
    if (!visible) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !hasOverlay()) close();
    };
    const sync = (event: StorageEvent) => { if (event.key === invitationReceipt) close(); };
    const timeout = idle ? setTimeout(close, 20_000) : undefined;
    window.addEventListener("keydown", escape, true);
    window.addEventListener("storage", sync);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("storage", sync);
    };
  }, [visible, idle]);
  if (!visible) return null;
  return <div className={`project-invite is-${placement}`}>
    {idle && <>
      <Star className="project-invite-mark" size={22} aria-hidden="true"/>
      <span><strong>{t("喜欢 TaroBird 吗？")}</strong>{t("在 GitHub 上给项目加颗星，帮更多人发现它。")}</span>
    </>}
    <ProjectStar dismiss={close} showStar={!idle}/>
    <button type="button" className="project-dismiss" onClick={close} aria-label={t("不再提醒加星")} title={t("不再提醒加星")}>
      {idle && t("不再提醒")}<X size={14} aria-hidden="true"/>
    </button>
  </div>;
}
