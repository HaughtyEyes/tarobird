import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { weixinModeSchema } from "../../client-protocol/weixin.js";
import { JsonStore } from "../../state/json-store.js";
import { trustedIlinkOrigin, type IlinkMessage } from "./ilink.js";

/** Kept apart from hub.sqlite, in owner-only files that backups leave out. */
export const WEIXIN_STATE_DIR = "weixin-clawbot";
const SEEN_LIMIT = 1_000;

const linkSchema = z.object({
  id: z.uuid(), mode: weixinModeSchema, botId: z.string().min(1).max(128), locale: z.enum(["zh", "en", "ja"]), paused: z.boolean(), linkedAt: z.number().int().nonnegative(),
  /** On Tencent's clock: nothing written before this authorization is answered. */
  acceptAfter: z.number().int().nonnegative(),
  folder: z.object({ path: z.string().min(1), dev: z.string(), ino: z.string() }).optional(),
  credentials: z.object({
    origin: z.string().refine((value) => { try { return trustedIlinkOrigin(value) === value; } catch { return false; } }),
    token: z.string().min(1), accountId: z.string().min(1), userId: z.string().min(1),
  }),
});
export type WeixinLink = z.infer<typeof linkSchema>;

/** queued: not started. running: an answer was being made. sending: a reply may
 * already have arrived, so it is never sent again. */
const itemSchema = z.object({
  key: z.string(), kind: z.enum(["text", "connected", "unsupported", "too_long", "overflow", "changed"]), text: z.string().optional(), quotes: z.boolean().optional(), contextToken: z.string().optional(),
  phase: z.enum(["queued", "running", "sending"]),
});
export type WeixinItem = z.infer<typeof itemSchema>;
const inboxSchema = z.object({ linkId: z.uuid(), cursor: z.string(), seen: z.array(z.string()).max(SEEN_LIMIT), items: z.array(itemSchema) });
export type WeixinInbox = z.infer<typeof inboxSchema>;

/** What the person asked for beyond this chat's authorization, in their own
 * words. It runs nothing: it waits to be read, edited and sent in the App. */
const requestSchema = z.object({ id: z.uuid(), text: z.string().min(1), botId: z.string().min(1).max(128), createdAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative() });
export type WeixinRequest = z.infer<typeof requestSchema>;
const requestsSchema = z.object({ linkId: z.uuid(), items: z.array(requestSchema) });

export function weixinMessageKey(message: IlinkMessage): string {
  return createHash("sha256").update(message.id).digest("hex").slice(0, 32);
}
export function rememberSeen(seen: string[], key: string): void {
  seen.push(key);
  if (seen.length > SEEN_LIMIT) seen.splice(0, seen.length - SEEN_LIMIT);
}

export class WeixinStateStore {
  private readonly directory: string;
  private readonly link: JsonStore<WeixinLink | undefined>;
  private readonly inbox: JsonStore<WeixinInbox | undefined>;
  private readonly requests: JsonStore<z.infer<typeof requestsSchema> | undefined>;
  constructor(stateDir: string) {
    this.directory = path.join(stateDir, WEIXIN_STATE_DIR);
    this.link = new JsonStore(path.join(this.directory, "link.json"), (value) => linkSchema.parse(value));
    this.inbox = new JsonStore(path.join(this.directory, "inbox.json"), (value) => inboxSchema.parse(value));
    this.requests = new JsonStore(path.join(this.directory, "requests.json"), (value) => requestsSchema.parse(value));
  }
  async load(): Promise<{ link: WeixinLink; inbox: WeixinInbox; requests: WeixinRequest[] } | undefined> {
    const link = await this.link.read(undefined);
    if (!link) return undefined;
    const inbox = await this.inbox.read(undefined), requests = await this.requests.read(undefined);
    // Nothing of an earlier link is ever answered through this one.
    return { link, inbox: inbox?.linkId === link.id ? inbox : emptyInbox(link.id), requests: requests?.linkId === link.id ? requests.items : [] };
  }
  /** The inbox goes first: a link on disk always has the position it starts from. */
  async create(link: WeixinLink, inbox: WeixinInbox): Promise<void> { await this.inbox.write(inbox); await this.link.write(link); }
  saveLink(link: WeixinLink): Promise<void> { return this.link.write(link); }
  saveInbox(inbox: WeixinInbox): Promise<void> { return this.inbox.write(inbox); }
  saveRequests(linkId: string, items: WeixinRequest[]): Promise<void> { return this.requests.write({ linkId, items }); }
  remove(): Promise<void> { return rm(this.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
export const emptyInbox = (linkId: string): WeixinInbox => ({ linkId, cursor: "", seen: [], items: [] });
