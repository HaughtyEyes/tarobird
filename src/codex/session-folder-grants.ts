import { createHash } from "node:crypto";
import path from "node:path";
import { JsonStore } from "../state/json-store.js";

/** Extra folders ever given to a native Antigravity conversation. The CLI keeps an `--add-dir` folder
 * in the conversation itself: neither session/resume nor session/load drops it, and no request lists
 * it. This record is how a later turn with fewer folders knows that it must not resume there.
 * One file per conversation, and none for a conversation that never had an extra folder. */
export class SessionFolderGrants {
  constructor(private readonly directory: string | undefined) {}

  /** `undefined` when a record exists but cannot be read: treat every folder as possibly granted. */
  async read(sessionId: string): Promise<readonly string[] | undefined> {
    try {
      const { folders } = await this.store(sessionId).read({ folders: [] });
      return Array.isArray(folders) && folders.every(folder => typeof folder === "string") ? folders : undefined;
    } catch { return undefined; }
  }

  /** Call before the folders can take effect. A failed write must fail the turn. */
  async add(sessionId: string, folders: readonly string[]): Promise<void> {
    if (!folders.length) return;
    const known = await this.read(sessionId);
    // An unreadable record stays: replacing it would forget folders it may name.
    if (!known || folders.every(folder => known.includes(folder))) return;
    await this.store(sessionId).write({ folders: [...new Set([...known, ...folders])] });
  }

  private readonly unsaved = new Map<string, { folders: string[] }>();
  private store(sessionId: string): Pick<JsonStore<{ folders: string[] }>, "read" | "write"> {
    // Without a Bot state folder (embedded use) the record lives as long as the adapter.
    if (!this.directory) return {
      read: async fallback => this.unsaved.get(sessionId) ?? fallback,
      write: async value => { this.unsaved.set(sessionId, value); },
    };
    return new JsonStore(path.join(this.directory, `${createHash("sha256").update(sessionId).digest("hex")}.json`));
  }
}

export const sessionFolderGrants = (configPath: string | undefined): SessionFolderGrants =>
  new SessionFolderGrants(configPath ? path.join(path.dirname(configPath), "antigravity-session-folders") : undefined);
