import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  ISOLATED_MESSAGE_CHARS, ISOLATED_PAYLOAD_BYTES, ISOLATED_REPLY_CHARS, isolatedPayloadBytes,
  type IsolatedAnswerFailure, type IsolatedAnswerReply, type IsolatedAnswerRequest, type IsolatedExchange,
} from "../../client-protocol/isolated-answer.js";
import { WEIXIN_REQUEST_LIMIT, weixinViewSchema, type WeixinBotState, type WeixinCommand, type WeixinProblem, type WeixinView } from "../../client-protocol/weixin.js";
import { hostT } from "../../locales/index.js";
import { raceAbort } from "../../runtime/abort-race.js";
import { HubError } from "../store.js";
import { ILINK_HOST, ILINK_SESSION_EXPIRED, IlinkClient, IlinkError, type IlinkCredentials, type IlinkMessage, type IlinkUpdates } from "./ilink.js";
import { COPIED_NAME_CHARS, copiesMaterial, grantFolder, listMaterials, MaterialError, readMaterial, saveResult, WEIXIN_RESULTS_DIR, type FolderGrant, type MaterialFile } from "./materials.js";
import { emptyInbox, rememberSeen, WeixinStateStore, weixinMessageKey, type WeixinInbox, type WeixinItem, type WeixinLink, type WeixinRequest } from "./state.js";

const QR_LIFETIME_MS = 8 * 60_000;
const QR_REFRESHES = 3;
const CONFIRM_LIFETIME_MS = 10 * 60_000;
const CONFIRM_ATTEMPTS = 5;
const EXPIRED_RETRY_MS = 60 * 60_000;
const OFFLINE_AFTER_FAILURES = 3;
const MAX_BACKOFF_MS = 30_000;
const MESSAGE_LIFETIME_MS = 24 * 60 * 60_000;
const REQUEST_LIFETIME_MS = 24 * 60 * 60_000;
/** Waits between attempts to take expired requests off the disk. */
const EXPIRY_RETRY_MS = [250, 500];
const BOT_START_MS = 45_000;
const QUEUE_LIMIT = 20;
const HISTORY_EXCHANGES = 12;
const HISTORY_IDLE_MS = 2 * 60 * 60_000;
const CHUNK_CHARS = 3_800;
/** One short message once a file was read: conclusions, not its content. */
const MATERIAL_REPLY_CHARS = 1_200;
const STOP_NOTICE_MS = 3_000;
/** A folder in a cloud or network drive may take long, or never answer. */
const DISK_WAIT_MS = 60_000;

export type WeixinBot = { id: string; state: WeixinBotState };
export interface HubWeixinOptions {
  stateDir: string;
  version: string | (() => Promise<string>);
  /** Bots of this Host only. */
  bots(): Promise<WeixinBot[]>;
  answer(botId: string, request: IsolatedAnswerRequest): Promise<IsolatedAnswerReply>;
  cancelAnswer(botId: string, requestId: string): void;
  onWarning?(code: string): void;
  client?: IlinkClient;
  grantFolder?(folder: string): Promise<FolderGrant>;
  /** Wait between polls and retries; tests shorten it. */
  pause?(ms: number, signal: AbortSignal): Promise<void>;
}

type Attempt = {
  id: string; controller: AbortController; botId: string; locale: WeixinLink["locale"]; requirePin: boolean;
  step: NonNullable<WeixinView["connecting"]>["step"]; qr?: string; code?: string; pin?: string; pinRejected?: boolean; pinArrived?: () => void; done?: Promise<void>;
};
/** One uninterrupted authorization. Changing the Bot, the folder or the link
 * ends it, and nothing it started can reach WeChat, a file or a request after. */
type Session = {
  controller: AbortController; link: WeixinLink; inbox: WeixinInbox; history: IsolatedExchange[]; historyAt: number;
  failures: number; expired: boolean; wake?: () => void; done?: Promise<unknown>;
  /** The last request could not be kept. Shown until the next message, also when
   * the inbox itself can be saved again. */
  requestUnsaved: boolean;
};

export class HubWeixin {
  private readonly client: IlinkClient;
  private readonly store: WeixinStateStore;
  private link?: WeixinLink;
  private session?: Session;
  private attempt?: Attempt;
  /** What the disk holds, so expired ones too until they are gone there.
   * Everything that shows or uses requests goes through `openRequests`. */
  private requests: WeixinRequest[] = [];
  private clearing?: Promise<void>;
  private problem?: WeixinProblem;
  private lastMessageAt?: number;
  private lastReplyAt?: number;
  private readonly stopping = new AbortController();
  private get closed(): boolean { return this.stopping.signal.aborted; }
  private commands: Promise<unknown> = Promise.resolve();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: HubWeixinOptions) {
    this.client = options.client ?? new IlinkClient({ version: options.version });
    this.store = new WeixinStateStore(options.stateDir);
  }

  /** Contacts nobody unless this computer was linked before. */
  async start(): Promise<void> {
    try {
      const saved = await this.store.load();
      if (!saved || this.closed) return;
      this.link = saved.link; this.requests = saved.requests;
      if (!saved.link.paused) this.open(saved.link, saved.inbox);
      await this.clearExpiredRequests();
    } catch {
      // Unreadable state links nothing. It is kept until the owner disconnects.
      this.problem = "storage";
      this.options.onWarning?.("weixin_state_unreadable");
    }
  }

  async close(): Promise<void> {
    this.stopping.abort();
    this.attempt?.controller.abort();
    this.session?.controller.abort();
    await Promise.allSettled([this.commands, this.attempt?.done, this.session?.done, this.clearing]);
    await this.writes.catch(() => undefined);
  }

  async view(manageable: boolean): Promise<WeixinView> {
    const bots = await this.options.bots();
    void this.clearExpiredRequests();
    const { attempt, link, session } = this;
    const botReady = !link || bots.find((bot) => bot.id === link.botId)?.state === "ready";
    const problem = this.problem ?? (session?.requestUnsaved ? "storage" as const : link && !link.paused && !botReady ? "bot_unavailable" as const : undefined);
    return weixinViewSchema.parse({
      v: 1, manageable,
      phase: attempt ? "connecting" : !link ? "off" : link.paused ? "paused" : session?.expired ? "expired" : (session?.failures ?? 0) >= OFFLINE_AFTER_FAILURES ? "offline" : "active",
      ...(attempt ? { connecting: { attemptId: attempt.id, step: attempt.step, ...(manageable && attempt.qr ? { qr: attempt.qr } : {}), ...(manageable && attempt.code ? { code: attempt.code } : {}), ...(attempt.pinRejected ? { pinRejected: true } : {}) } } : {}),
      ...(link ? { mode: link.mode, botId: link.botId, linkedAt: link.linkedAt, ...(link.folder ? { folder: manageable ? { path: link.folder.path } : {} } : {}) } : attempt ? { botId: attempt.botId } : {}),
      ...(problem ? { problem } : {}),
      ...(this.lastMessageAt ? { lastMessageAt: this.lastMessageAt } : {}), ...(this.lastReplyAt ? { lastReplyAt: this.lastReplyAt } : {}),
      requests: manageable ? this.openRequests() : [], waiting: session?.inbox.items.length ?? 0, bots,
    });
  }

  /** `authorize` consumes the signed proof; nothing changes before it passes. */
  execute(command: WeixinCommand, authorize: () => Promise<void>): Promise<void> {
    return this.serialize(async () => {
      if (this.closed) throw new HubError("hub_stopping", 503);
      switch (command.action) {
        case "connect": {
          if (this.link && !this.session?.expired) throw new HubError("weixin_already_linked", 409);
          await this.requireReadyBot(command.botId);
          await authorize();
          await this.endAttempt();
          this.problem = undefined;
          this.beginAttempt(command.botId, command.locale, command.requirePin ?? false);
          return;
        }
        case "verify": {
          const attempt = this.attempt;
          if (attempt?.id !== command.attemptId || attempt.step !== "pin") throw new HubError("weixin_attempt_ended", 409);
          await authorize();
          attempt.pin = command.pin; attempt.pinRejected = undefined; attempt.step = "scanned"; attempt.pinArrived?.();
          return;
        }
        case "cancel": {
          if (this.attempt?.id !== command.attemptId) throw new HubError("weixin_attempt_ended", 409);
          await authorize();
          await this.endAttempt();
          return;
        }
        case "select-bot": {
          this.requireLink(); await this.requireReadyBot(command.botId);
          await authorize();
          await this.reauthorize({ botId: command.botId });
          return;
        }
        case "select-folder": {
          this.requireLink();
          await authorize();
          const { folder: chosen } = command, grant = this.options.grantFolder ?? ((value) => grantFolder(value, { hostDir: this.options.stateDir }));
          // Opened once now: the system may ask for access while somebody is here to answer.
          const folder = chosen === null ? undefined : await this.onDisk(this.stopping.signal, async () => { const granted = await grant(chosen); await listMaterials(granted); return granted; })
            .catch((error: unknown) => { throw new HubError(error instanceof MaterialError && error.code === "folder_not_allowed" ? "weixin_folder_not_allowed" : "weixin_folder_unavailable", 409); });
          await this.reauthorize({ folder });
          return;
        }
        case "close-request": {
          const link = this.requireLink();
          void this.clearExpiredRequests();
          if (!this.openRequests().some((item) => item.id === command.requestId)) throw new HubError("weixin_request_ended", 409);
          await authorize();
          await this.updateRequests(link.id, (items) => {
            // It may have run out since.
            if (!items.some((item) => item.id === command.requestId)) throw new HubError("weixin_request_ended", 409);
            return items.filter((item) => item.id !== command.requestId);
          });
          return;
        }
        case "pause": case "resume": {
          const link = this.requireLink(), paused = command.action === "pause";
          await authorize();
          if (link.paused !== paused) await this.reauthorize({ paused });
          return;
        }
        case "disconnect": {
          if (!this.link && this.problem !== "storage") throw new HubError("weixin_not_linked", 409);
          await authorize();
          await this.disconnect();
          return;
        }
      }
    });
  }

  // --- Authorization -------------------------------------------------------

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.commands.then(work, work);
    this.commands = next.catch(() => undefined);
    return next;
  }
  private write(work: () => Promise<void>): Promise<void> {
    const next = this.writes.then(work, work);
    this.writes = next.catch(() => undefined);
    return next;
  }
  private requireLink(): WeixinLink { if (!this.link) throw new HubError("weixin_not_linked", 409); return this.link; }
  private async requireReadyBot(botId: string): Promise<void> {
    if ((await this.options.bots()).find((bot) => bot.id === botId)?.state !== "ready") throw new HubError("weixin_bot_unavailable", 409);
  }

  /** Every change starts over: work in progress ends, what waited is dropped,
   * and only messages written from now on count. */
  private async reauthorize(change: Partial<Pick<WeixinLink, "botId" | "paused">> & { folder?: FolderGrant }): Promise<void> {
    const previous = this.requireLink(), items = await this.endSession();
    const link: WeixinLink = { ...previous, ...change, acceptAfter: this.client.serverNow() };
    if (!link.folder) delete link.folder;
    const saved = (await this.store.load())?.inbox ?? emptyInbox(link.id);
    const dropped = items.filter((item) => item.phase !== "sending").at(-1);
    const inbox: WeixinInbox = { ...saved, items: dropped && !link.paused ? [{ key: dropped.key, kind: "changed", contextToken: dropped.contextToken, phase: "queued" }] : [] };
    if (link.paused) void this.notifyStop(previous.credentials);
    await this.write(async () => {
      await this.store.saveInbox(inbox);
      // A request was made to the Bot that was authorized then.
      if (link.botId !== previous.botId) { await this.store.saveRequests(link.id, []); this.requests = []; }
      await this.store.saveLink(link);
    }).catch((error: unknown) => {
      // The old authorization has ended either way; only the owner starts it again.
      this.problem = "storage"; this.link = { ...previous, paused: true };
      throw error;
    });
    this.link = link; this.problem = undefined;
    if (!link.paused) this.open(link, inbox);
  }

  private async disconnect(): Promise<void> {
    const link = this.link, credentials = link?.credentials;
    await this.endAttempt();
    await this.endSession();
    // From here no other write finds a link to save anything for.
    this.link = undefined;
    // Waits for a write already under way, so it cannot bring a file back.
    try { await this.write(() => this.store.remove()); }
    catch { this.link = link && { ...link, paused: true }; this.problem = "storage"; throw new HubError("weixin_storage_failed", 500); }
    this.requests = []; this.problem = undefined; this.lastMessageAt = undefined; this.lastReplyAt = undefined;
    if (credentials) void this.notifyStop(credentials);
  }
  private async notifyStop(credentials: IlinkCredentials): Promise<void> {
    await this.client.notify(credentials, "stop", AbortSignal.timeout(STOP_NOTICE_MS)).catch(() => undefined);
  }

  /** Returns what was still waiting. */
  private async endSession(): Promise<WeixinItem[]> {
    const session = this.session;
    if (!session) return [];
    session.controller.abort();
    this.session = undefined;
    await session.done;
    await this.writes;
    return session.inbox.items;
  }
  private async endAttempt(): Promise<void> {
    const attempt = this.attempt;
    if (!attempt) return;
    attempt.controller.abort();
    this.attempt = undefined;
  }

  // --- Linking -------------------------------------------------------------

  private pause(ms: number, signal: AbortSignal): Promise<void> {
    return this.options.pause ? this.options.pause(ms, signal) : delay(ms, undefined, { signal });
  }

  /** Stopping never waits for a drive that does not answer. */
  private async onDisk<T>(stopped: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(DISK_WAIT_MS)]);
    const done = await raceAbort<{ value: T } | undefined>(async () => ({ value: await work(signal) }), signal, () => undefined);
    stopped.throwIfAborted();
    if (!done) throw new MaterialError("unavailable");
    return done.value;
  }

  private beginAttempt(botId: string, locale: WeixinLink["locale"], requirePin: boolean): void {
    const attempt: Attempt = { id: randomUUID(), controller: new AbortController(), botId, locale, requirePin, step: "starting" };
    this.attempt = attempt;
    attempt.done = this.runAttempt(attempt).catch((error: unknown) => {
      if (this.attempt !== attempt) return;
      this.attempt = undefined;
      if (!attempt.controller.signal.aborted) this.problem = error instanceof AttemptError ? error.problem : ilinkProblem(error);
    });
  }

  private async runAttempt(attempt: Attempt): Promise<void> {
    const signal = attempt.controller.signal, deadline = Date.now() + QR_LIFETIME_MS;
    const newCode = async () => {
      attempt.step = "starting"; attempt.qr = undefined; attempt.pin = undefined; attempt.pinRejected = undefined;
      const qr = await this.client.createQr({ requirePin: attempt.requirePin, signal });
      signal.throwIfAborted();
      attempt.qr = qr.content; attempt.step = "scan";
      return qr.id;
    };
    let id = await newCode(), origin = ILINK_HOST, refreshes = 0, proven = false;
    for (;;) {
      if (Date.now() >= deadline) throw new AttemptError("qr_expired");
      const sentPin = attempt.pin;
      let result;
      try { result = await this.client.readQr({ origin, id, pin: sentPin, signal }); }
      catch (error) {
        signal.throwIfAborted();
        // The server holds this request open; an interrupted wait says nothing about the code.
        if (error instanceof IlinkError && (error.kind === "timeout" || error.passing)) { await this.pause(1_000, signal); continue; }
        throw error;
      }
      // Cancelling also covers a confirmation that was already on its way.
      signal.throwIfAborted();
      // Only an answer other than "type the number" to a poll that carried it accepts the number.
      if (sentPin && (result.status === "scanned" || result.status === "confirmed")) { proven = true; attempt.pin = undefined; }
      if (result.status === "confirmed") {
        const { credentials } = result;
        // An attempt that ends here leaves WeChat waiting for nobody.
        return this.confirm(attempt, credentials, proven).finally(() => { if (this.link?.credentials !== credentials && !this.closed) void this.notifyStop(credentials); });
      }
      if (result.status === "scanned") { attempt.step = "scanned"; attempt.qr = undefined; }
      else if (result.status === "redirect") { origin = result.origin; attempt.step = "scanned"; attempt.qr = undefined; }
      else if (result.status === "pin_required") {
        attempt.pinRejected = sentPin ? true : undefined; attempt.pin = undefined; attempt.qr = undefined; attempt.step = "pin";
        await this.waitForPin(attempt, deadline);
        continue;
      } else if (result.status === "already_linked") throw new AttemptError("already_linked");
      else if (result.status === "expired" || result.status === "pin_blocked") {
        if (++refreshes >= QR_REFRESHES) throw new AttemptError(result.status === "expired" ? "qr_expired" : "pin_blocked");
        origin = ILINK_HOST; id = await newCode();
      }
      await this.pause(1_000, signal);
    }
  }

  private async waitForPin(attempt: Attempt, deadline: number): Promise<void> {
    const signal = attempt.controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrived = await raceAbort(() => new Promise<boolean>((resolve) => {
      attempt.pinArrived = () => resolve(true);
      timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); timer.unref();
      if (attempt.pin) resolve(true);
    }), signal, () => false);
    clearTimeout(timer); attempt.pinArrived = undefined;
    signal.throwIfAborted();
    if (!arrived) throw new AttemptError("qr_expired");
  }

  /** WeChat only says that somebody scanned. Typing WeChat's number here, or
   * sending this computer's number from WeChat, shows it is the same person. */
  private async confirm(attempt: Attempt, credentials: IlinkCredentials, proven: boolean): Promise<void> {
    if (proven) return this.activate(attempt, credentials, { cursor: "" });
    const signal = attempt.controller.signal, deadline = Date.now() + CONFIRM_LIFETIME_MS, shownAt = this.client.serverNow();
    attempt.qr = undefined; attempt.code = String(randomInt(100_000, 1_000_000)); attempt.step = "confirm";
    let cursor = "", wrong = 0;
    await this.client.notify(credentials, "start", signal).catch(() => undefined);
    for (;;) {
      if (Date.now() >= deadline) throw new AttemptError("confirm_expired");
      let updates: IlinkUpdates;
      try { updates = await this.client.getUpdates(credentials, { cursor, signal }); }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof IlinkError && error.passing) { await this.pause(1_000, signal); continue; }
        throw error;
      }
      signal.throwIfAborted();
      cursor = updates.cursor ?? cursor;
      if (updates.unreadable) this.problem = "service_changed";
      for (const [index, message] of updates.messages.entries()) {
        if (message.createdAt < shownAt - 2_000) continue;
        // What the person wrote right after the number already counts.
        const typed = message.text.replace(/\s/g, "");
        if (typed === attempt.code) return this.activate(attempt, credentials, { cursor, number: message, following: updates.messages.slice(index + 1) });
        // Only another such number is a guess; ordinary words, also resent ones, are not.
        if (/^\d{6}$/.test(typed) && ++wrong >= CONFIRM_ATTEMPTS) throw new AttemptError("confirm_attempts");
      }
      if (!updates.messages.length) await this.pause(1_000, signal);
    }
  }

  private activate(attempt: Attempt, credentials: IlinkCredentials, from: { cursor: string; number?: IlinkMessage; following?: IlinkMessage[] }): Promise<void> {
    return this.serialize(async () => {
      // A cancel or shutdown that came first wins.
      if (this.attempt !== attempt || attempt.controller.signal.aborted || this.closed) return;
      await this.endSession();
      const link: WeixinLink = { id: randomUUID(), mode: "scoped", botId: attempt.botId, locale: attempt.locale, paused: false, linkedAt: Date.now(), acceptAfter: from.number?.createdAt ?? this.client.serverNow(), credentials };
      const inbox: WeixinInbox = { ...emptyInbox(link.id), cursor: from.cursor, seen: from.number ? [weixinMessageKey(from.number)] : [], items: from.number?.contextToken ? [{ key: "connected", kind: "connected", contextToken: from.number.contextToken, phase: "queued" }] : [] };
      this.link = undefined; this.requests = [];
      try { await this.write(async () => { await this.store.remove(); await this.store.create(link, inbox); }); }
      catch (error) { await this.store.remove().catch(() => undefined); throw new AttemptError("storage", error); }
      this.attempt = undefined; this.link = link; this.problem = undefined; this.lastMessageAt = undefined; this.lastReplyAt = undefined;
      this.open(link, inbox, from.following);
    });
  }

  // --- Receiving -----------------------------------------------------------

  private open(link: WeixinLink, inbox: WeixinInbox, received: IlinkMessage[] = []): void {
    const session: Session = { controller: new AbortController(), link, inbox: structuredClone(inbox), history: [], historyAt: 0, failures: 0, expired: false, requestUnsaved: false };
    this.session = session;
    session.done = Promise.allSettled([this.receive(session, received), this.work(session)]);
  }
  /** Written before it takes effect, and never by an ended session. */
  private save(session: Session): Promise<void> {
    return this.write(async () => {
      session.controller.signal.throwIfAborted();
      await this.store.saveInbox(session.inbox);
      if (this.problem === "storage") this.problem = undefined;
    });
  }

  private async receive(session: Session, received: IlinkMessage[]): Promise<void> {
    const { signal } = session.controller, { credentials } = session.link;
    if (received.length) await this.accept(session, { messages: received, unreadable: 0 }).catch(() => { if (!signal.aborted) this.problem = "storage"; });
    await this.client.notify(credentials, "start", signal).catch(() => undefined);
    let timeoutMs: number | undefined;
    while (!signal.aborted) {
      const startedAt = Date.now();
      let wait = 0;
      try {
        const updates = await this.client.getUpdates(credentials, { cursor: session.inbox.cursor, timeoutMs, signal });
        signal.throwIfAborted();
        const recovered = session.failures > 0 || session.expired;
        session.failures = 0; session.expired = false;
        // A message nobody could read stays visible until one can be read again.
        if (this.problem === "service_changed" ? recovered || updates.messages.length : this.problem && ["network", "service_refused", "untrusted_address", "session_expired"].includes(this.problem)) this.problem = undefined;
        if (updates.unreadable) this.problem = "service_changed";
        if (updates.pollTimeoutMs) timeoutMs = Math.min(60_000, Math.max(5_000, updates.pollTimeoutMs)) + 5_000;
        await this.accept(session, updates);
        if (!updates.messages.length && Date.now() - startedAt < 1_000) wait = 1_000;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof IlinkError && error.code === ILINK_SESSION_EXPIRED) {
          session.expired = true; this.problem = "session_expired"; wait = EXPIRED_RETRY_MS;
        } else {
          session.failures++; this.problem = error instanceof IlinkError ? ilinkProblem(error) : "storage";
          wait = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(session.failures, 6));
        }
      }
      if (wait) await this.pause(wait, signal).catch(() => undefined);
    }
  }

  /** Position, seen numbers and new messages are stored in one write, so a
   * restart neither loses nor repeats any of them. */
  private async accept(session: Session, updates: IlinkUpdates): Promise<void> {
    const { inbox, link } = session, added: WeixinItem[] = [], seen = [...inbox.seen], known = new Set(seen);
    const oldest = Math.max(link.acceptAfter, this.client.serverNow() - MESSAGE_LIFETIME_MS);
    let changed = false;
    for (const message of updates.messages) {
      const key = weixinMessageKey(message);
      if (known.has(key)) continue;
      known.add(key); rememberSeen(seen, key); changed = true;
      if (message.createdAt < oldest) continue;
      this.lastMessageAt = Date.now();
      // A full queue comes first: whatever else arrives, it only grows by one notice.
      const kind = inbox.items.length + added.length >= QUEUE_LIMIT ? "overflow" : !message.text ? "unsupported" : message.text.length > ISOLATED_MESSAGE_CHARS ? "too_long" : "text";
      const last = added.at(-1) ?? inbox.items.at(-1);
      // One notice for several of a kind in a row.
      if (kind !== "text" && last?.kind === kind && last.phase === "queued") { last.contextToken = message.contextToken; continue; }
      added.push({ key, kind, phase: "queued", contextToken: message.contextToken, ...(kind === "text" ? { text: message.text, ...(message.quotes ? { quotes: true } : {}) } : {}) });
    }
    const cursor = updates.cursor ?? inbox.cursor;
    if (cursor === inbox.cursor && !changed) return;
    const previous = { cursor: inbox.cursor, seen: inbox.seen };
    inbox.cursor = cursor; inbox.seen = seen; inbox.items.push(...added);
    try { await this.save(session); }
    catch (error) {
      // Not stored, so not taken: the server sends them again from the old position.
      Object.assign(inbox, previous); inbox.items = inbox.items.filter((item) => !added.includes(item));
      throw error;
    }
    if (added.length) session.wake?.();
  }

  // --- Answering -----------------------------------------------------------

  private async work(session: Session): Promise<void> {
    const { signal } = session.controller, { inbox } = session;
    // Left over from a stopped Host. An answer is not made twice, and a reply
    // that may have arrived is not sent twice.
    for (const item of [...inbox.items]) {
      if (item.phase === "sending") { inbox.items = inbox.items.filter((entry) => entry !== item); this.problem = "reply_unconfirmed"; }
      else if (item.phase === "running") { item.phase = "queued"; item.kind = "changed"; delete item.text; }
    }
    while (!signal.aborted) {
      const item = inbox.items[0];
      if (!item) {
        await raceAbort(() => new Promise<void>((resolve) => { session.wake = resolve; if (inbox.items.length) resolve(); }), signal, () => undefined);
        continue;
      }
      try {
        // Also waits until the message itself is safely stored.
        item.phase = item.kind === "text" ? "running" : "sending";
        await this.save(session);
      } catch {
        if (signal.aborted) return;
        // Nothing has started, so it can still be answered once.
        item.phase = "queued"; this.problem = "storage";
        await this.pause(MAX_BACKOFF_MS, signal).catch(() => undefined);
        continue;
      }
      // Taken back: it could not be stored, and the server sends it again.
      if (!inbox.items.includes(item)) continue;
      try {
        const text = item.kind === "text" ? await this.turn(session, item) : this.notice(session, item.kind);
        signal.throwIfAborted();
        if (item.phase !== "sending") { item.phase = "sending"; await this.save(session); }
        await this.reply(session, item, text);
      } catch (error) {
        if (signal.aborted) return;
        this.problem = error instanceof IlinkError ? error.code === ILINK_SESSION_EXPIRED ? "session_expired" : "reply_unconfirmed" : "storage";
      }
      if (signal.aborted) return;
      inbox.items = inbox.items.filter((entry) => entry !== item);
      await this.save(session).catch(() => { if (!signal.aborted) this.problem = "storage"; });
    }
  }

  private async reply(session: Session, item: WeixinItem, text: string): Promise<void> {
    const { signal } = session.controller;
    for (const part of splitReply(text, hostT(session.link.locale, "（内容过长，后面已省略。）"))) {
      const clientId = `tarobird-${randomUUID()}`;
      for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        try { await this.client.sendText(session.link.credentials, { text: part, contextToken: item.contextToken, clientId, signal }); break; }
        catch (error) {
          signal.throwIfAborted();
          // Only when no connection was made is it certain that nothing arrived.
          if (!(error instanceof IlinkError) || error.kind !== "unreachable" || attempt >= 4) throw error;
          await this.pause(2_000 * attempt, signal);
        }
      }
    }
    this.lastReplyAt = Date.now();
    if (this.problem === "reply_unconfirmed") this.problem = undefined;
  }

  private notice(session: Session, kind: Exclude<WeixinItem["kind"], "text">): string {
    const locale = session.link.locale;
    switch (kind) {
      case "connected": return hostT(locale, "已连接 TaroBird。现在可以直接在微信里聊天、安排任务了。要让我读资料或写报告，请先在电脑上的「设置 → 微信」授权一个资料文件夹。");
      case "unsupported": return hostT(locale, "目前只能处理文字消息。");
      case "too_long": return hostT(locale, "这条消息太长，请分成几条发送。");
      case "overflow": return hostT(locale, "消息太多，请等前面的回复后再发。");
      case "changed": return hostT(locale, "刚才的消息没有处理完，如仍需要请重新发送。");
    }
  }

  private failure(session: Session, error: IsolatedAnswerFailure): string {
    const locale = session.link.locale;
    switch (error) {
      case "auth": return hostT(locale, "这个 Bot 的模型登录已失效，请在电脑上处理后再试。");
      case "limit": return hostT(locale, "模型额度暂时用完了，请稍后再试。");
      case "budget": return hostT(locale, "这个 Bot 的预算已用完，请在电脑上调整后再试。");
      case "timeout": return hostT(locale, "这次回答超时了，请稍后再试。");
      case "unsupported": case "engine_outdated": case "isolation_failed": return hostT(locale, "这个 Bot 现在不能安全地回答微信消息，请在电脑上的 TaroBird 里查看。");
      case "unavailable": case "busy": return hostT(locale, "电脑上的 Bot 暂时不可用，请稍后再试。");
      case "cancelled": case "failed": return hostT(locale, "这次没能完成，请稍后再试。");
    }
  }

  private async ask(session: Session, input: Omit<IsolatedAnswerRequest, "requestId">): Promise<IsolatedAnswerReply> {
    const { signal } = session.controller, { botId } = session.link;
    // Never another Bot: one that is gone or changed engine answers nothing.
    const state = async () => (await this.options.bots()).find((bot) => bot.id === botId)?.state;
    let bot = await state();
    // A worker that is starting or being updated is back within moments.
    for (let waited = 0; bot === "offline" && waited < BOT_START_MS; waited += 1_000) { await this.pause(1_000, signal); bot = await state(); }
    signal.throwIfAborted();
    if (bot !== "ready") return { ok: false, error: bot === "offline" ? "unavailable" : "unsupported" };
    const requestId = randomUUID(), cancel = () => this.options.cancelAnswer(botId, requestId);
    signal.addEventListener("abort", cancel, { once: true });
    try { return await raceAbort<IsolatedAnswerReply>(() => this.options.answer(botId, { requestId, ...input }).catch(() => ({ ok: false as const, error: "unavailable" as const })), signal, () => ({ ok: false, error: "cancelled" })); }
    finally { signal.removeEventListener("abort", cancel); signal.throwIfAborted(); }
  }

  private async turn(session: Session, item: WeixinItem): Promise<string> {
    const { signal } = session.controller, { link } = session, { locale, folder } = link, message = item.text!;
    session.requestUnsaved = false;
    if (Date.now() - session.historyAt > HISTORY_IDLE_MS) session.history = [];
    let files: MaterialFile[] | undefined;
    if (folder) {
      files = await this.onDisk(signal, () => listMaterials(folder)).catch(() => undefined);
      signal.throwIfAborted();
      if (!files) this.problem = "folder_unavailable"; else if (this.problem === "folder_unavailable") this.problem = undefined;
    }
    const base = { message, ...(item.quotes ? { quotes: true } : {}), ...(files?.length ? { files } : {}), canSave: !!files };
    let input: Omit<IsolatedAnswerRequest, "requestId"> = { ...base, earlier: fitHistory(session.history, base) };
    let answer = await this.ask(session, input);
    const sources: string[] = [];
    if (folder && files && answer.ok && answer.result.type === "open") {
      const opened: NonNullable<IsolatedAnswerRequest["opened"]> = [], unread: NonNullable<IsolatedAnswerRequest["unread"]> = [];
      for (const id of new Set(answer.result.files)) {
        const file = files.find((entry) => entry.id === id);
        if (!file) continue;
        signal.throwIfAborted();
        try {
          const text = await this.onDisk(signal, () => readMaterial(folder, file.name)), next = { id, name: file.name, text };
          // A file goes in whole or not at all.
          if (isolatedPayloadBytes({ ...base, earlier: [], opened: [...opened, next], unread }) + 4_096 > ISOLATED_PAYLOAD_BYTES) unread.push({ name: file.name, reason: "over_limit" });
          else { opened.push(next); sources.push(text); }
        } catch (error) { unread.push({ name: file.name, reason: error instanceof MaterialError && (error.code === "too_large" || error.code === "not_text") ? error.code : "unavailable" }); }
      }
      signal.throwIfAborted();
      const read = { ...base, opened, ...(unread.length ? { unread } : {}) };
      input = { ...read, earlier: fitHistory(session.history, read) };
      answer = await this.ask(session, input);
    }
    if (!answer.ok) return this.failure(session, answer.error);
    const { result } = answer;
    let reply: string;
    if (result.type === "reply") {
      reply = sources.length ? shorten(result.text, MATERIAL_REPLY_CHARS, hostT(locale, "（内容较长，已省略。可以让我存成一份新文件。）")) : result.text;
      if (copiesMaterial(reply, sources)) reply = hostT(locale, "资料原文不会发到微信。需要全文的话，可以让我存成一份新文件，在电脑上查看。");
    }
    else if (result.type === "document" && folder) {
      const used = (input.opened ?? []).map((file) => file.name);
      const origin = [hostT(locale, "由微信发起，TaroBird 于 {0} 生成。", new Date().toLocaleString(locale)), ...(used.length ? [hostT(locale, "依据的资料：{0}", used.join(locale === "en" ? ", " : "、"))] : [])].join("\n");
      signal.throwIfAborted();
      try {
        // The name is shown in WeChat, so it may not carry a sentence from a file either.
        const title = copiesMaterial(result.title, sources, COPIED_NAME_CHARS) ? "" : result.title;
        const name = await this.onDisk(signal, (stopped) => saveResult(folder, { title, content: `# ${result.title.replace(/\s+/g, " ")}\n\n${result.body}\n\n---\n\n${origin}\n`, signal: stopped }));
        const summary = shorten(result.summary, MATERIAL_REPLY_CHARS, "…");
        // What was done comes first; a summary that cannot be sent must not
        // read as if the file still had to be saved.
        reply = `${hostT(locale, "已存为新文件：{0}（在资料文件夹的「{1}」里）", name, WEIXIN_RESULTS_DIR)}\n\n${copiesMaterial(summary, sources) ? hostT(locale, "内容已整理好，全文请在电脑上查看。摘要和原文太接近，没有发到微信。") : summary}`;
      } catch { return hostT(locale, "内容写好了，但没能存成文件。请在电脑上检查资料文件夹后再试。"); }
    } else if (result.type === "outside") return this.request(session, message);
    else return this.failure(session, "failed");
    signal.throwIfAborted();
    session.history = [...session.history, { message, reply: shorten(reply, ISOLATED_REPLY_CHARS, "") }].slice(-HISTORY_EXCHANGES);
    session.historyAt = Date.now();
    return reply;
  }

  /** Keeps the person's own words for the App. The model's text is not used,
   * so nothing it read in a file can put words into a request. */
  private async request(session: Session, text: string): Promise<string> {
    const { link } = session, locale = link.locale, now = Date.now();
    if (this.openRequests().length >= WEIXIN_REQUEST_LIMIT) return hostT(locale, "这件事要在电脑上确认，但待确认的请求已满，请先在电脑上的 TaroBird 里处理。");
    try { await this.updateRequests(link.id, (items) => [...items, { id: randomUUID(), text, botId: link.botId, createdAt: now, expiresAt: now + REQUEST_LIFETIME_MS }], session.controller.signal); }
    catch (error) {
      session.controller.signal.throwIfAborted();
      if (this.session !== session) throw error;
      session.requestUnsaved = true;
      return hostT(locale, "这件事没有执行，待确认的请求也没能保存。请在电脑上的 TaroBird 里查看。");
    }
    return hostT(locale, "这件事超出了微信的授权范围，没有执行。我在电脑上的 TaroBird 里留了一条待确认的请求：设置 → 微信。24 小时内有效。");
  }
  /** Computed when it is written, so two changes at once cannot undo each other. */
  private updateRequests(linkId: string, change: (items: WeixinRequest[]) => WeixinRequest[], signal?: AbortSignal): Promise<void> {
    return this.write(async () => {
      signal?.throwIfAborted();
      if (this.link?.id !== linkId) return;
      const next = change(this.openRequests());
      await this.store.saveRequests(linkId, next);
      // Unlinking may have begun meanwhile; the next link starts without them.
      if (this.link?.id === linkId) this.requests = next;
    });
  }
  private openRequests(): WeixinRequest[] { return this.requests.filter((item) => item.expiresAt > Date.now()); }
  /** The text of expired requests does not stay on disk either. A write that
   * keeps failing is left for the next time; it never fails anything else. */
  private clearExpiredRequests(): Promise<void> {
    const linkId = this.link?.id;
    if (!linkId || this.openRequests().length === this.requests.length) return Promise.resolve();
    return this.clearing ??= this.clearExpired(linkId).finally(() => { this.clearing = undefined; });
  }
  private async clearExpired(linkId: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      // Another write, a new link or a stop may have settled it meanwhile.
      if (this.closed || this.link?.id !== linkId || this.openRequests().length === this.requests.length) return;
      try { return await this.updateRequests(linkId, (items) => items); }
      catch { if (attempt >= EXPIRY_RETRY_MS.length) return; }
      await this.pause(EXPIRY_RETRY_MS[attempt]!, this.stopping.signal).catch(() => undefined);
    }
  }
}

class AttemptError extends Error {
  constructor(readonly problem: WeixinProblem, cause?: unknown) { super(problem, { cause }); this.name = "AttemptError"; }
}
function ilinkProblem(error: unknown): WeixinProblem {
  if (!(error instanceof IlinkError)) return "storage";
  if (error.code === ILINK_SESSION_EXPIRED) return "session_expired";
  if (error.kind === "refused") return "service_refused";
  if (error.kind === "protocol") return "service_changed";
  return error.kind === "untrusted_address" ? "untrusted_address" : "network";
}

/** Drops whole exchanges from the oldest until the request fits one frame. The
 * message itself and the files that were read are never cut. */
export function fitHistory(history: IsolatedExchange[], rest: object): IsolatedExchange[] {
  const kept = [...history];
  while (kept.length && isolatedPayloadBytes({ ...rest, earlier: kept }) + 1_024 > ISOLATED_PAYLOAD_BYTES) kept.shift();
  return kept;
}
const cut = (text: string, length: number) => text.slice(0, /[\uD800-\uDBFF]/.test(text[length - 1] ?? "") ? length - 1 : length);
function shorten(text: string, limit: number, note: string): string {
  return text.length <= limit ? text : `${cut(text, limit - note.length)}${note}`;
}
export function splitReply(text: string, omitted: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > CHUNK_CHARS && parts.length < 4) {
    const at = Math.max(rest.lastIndexOf("\n", CHUNK_CHARS), rest.lastIndexOf("。", CHUNK_CHARS - 1) + 1, rest.lastIndexOf(" ", CHUNK_CHARS));
    const part = cut(rest, at > CHUNK_CHARS / 2 ? at : CHUNK_CHARS);
    parts.push(part.trimEnd()); rest = rest.slice(part.length).trimStart();
  }
  if (rest) parts.push(shorten(rest, CHUNK_CHARS, `\n${omitted}`));
  return parts;
}
