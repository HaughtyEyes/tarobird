import { emptyProjectsState, isProject, mergeProjects, PROJECTS_LIMIT, projectsChangeSchema, projectsStateSchema, type ProjectsState } from "../client-protocol/projects.js";
import type { Conversation } from "../client-protocol/index.js";
import type { HubDatabase } from "./database.js";
import { HubError } from "./store.js";
import { createWorkspaceGitRunner, resolveWorkspaceGit, type WorkspaceGitCommand } from "./workspace-diff.js";

/** The owner's projects. Every Host keeps the whole list, so it is there whichever
 * Host is online; clients pass newer versions on to the others. */
export class HubProjects {
  constructor(private readonly db: HubDatabase) {}

  private async load(userId: string): Promise<ProjectsState> {
    const row = await this.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`projects:${userId}`]);
    return row ? projectsStateSchema.parse(JSON.parse(row.value)) : emptyProjectsState();
  }

  read(userId: string, validate: () => Promise<unknown>): Promise<ProjectsState> {
    return this.db.serial(async () => { await validate(); return this.load(userId); });
  }

  change(userId: string, value: unknown, validate: () => Promise<unknown>): Promise<{ state: ProjectsState; changed: boolean }> {
    const input = projectsChangeSchema.parse(value);
    return this.db.transaction(async () => {
      await validate();
      const state = await this.load(userId);
      const { projects, changed } = mergeProjects(state.projects, input.projects);
      if (!changed) return { state, changed };
      if (projects.filter(isProject).length > PROJECTS_LIMIT) throw new HubError("projects_limit", 409);
      const next: ProjectsState = { version: 1, projects };
      await this.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [`projects:${userId}`, JSON.stringify(next)]);
      return { state: next, changed };
    });
  }
}

/** `owner/name` when a Git remote points at github.com. Everything else in the URL,
 * a user name or token included, is dropped here and never stored, logged or sent. */
export function githubRepository(remote: string): string | undefined {
  const match = /^(?:(?:https?|ssh|git|git\+ssh):\/\/(?:[^/@]*@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/|(?:[^/@:]+@)?github\.com:\/?)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(remote.trim());
  return match && !/^\.+$/.test(match[2]!) ? `${match[1]}/${match[2]}` : undefined;
}

const CACHE_MS = 60_000, CACHE_SIZE = 1000, DEADLINE_MS = 10_000, WORKERS = 6;

/** Which GitHub repositories the workspaces belong to, from each checkout's own remotes. */
export class WorkspaceRepositories {
  private readonly cache = new Map<string, { at: number; repositories: string[] }>();
  constructor(private readonly options: { env?: NodeJS.ProcessEnv; runGit?: WorkspaceGitCommand; now?: () => number } = {}) {}

  private async read(workspace: string, signal: AbortSignal): Promise<string[]> {
    const run = this.options.runGit ?? createWorkspaceGitRunner(await resolveWorkspaceGit(workspace, this.options.env, { signal }), this.options.env);
    const result = await run(workspace, ["config", "--local", "--null", "--get-regexp", "^remote\\..*\\.url$"], signal, 64 * 1024, true);
    if (result.code !== 0 && !result.limited) return [];
    const found = result.stdout.toString("utf8").split("\0").flatMap(record => githubRepository(record.slice(record.indexOf("\n") + 1)) ?? []);
    return [...new Map(found.map(name => [name.toLowerCase(), name])).values()].slice(0, 8);
  }

  async find(workspaces: Iterable<string>): Promise<Map<string, string[]>> {
    const now = this.options.now?.() ?? Date.now(), signal = AbortSignal.timeout(DEADLINE_MS);
    const found = new Map<string, string[]>(), queue: string[] = [];
    for (const workspace of new Set(workspaces)) {
      const cached = this.cache.get(workspace);
      // An older answer stands in when Git is too slow or the folder cannot be read right now.
      if (cached) found.set(workspace, cached.repositories);
      if (!cached || now - cached.at >= CACHE_MS) queue.push(workspace);
    }
    await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, async () => {
      for (let workspace = queue.shift(); workspace !== undefined && !signal.aborted; workspace = queue.shift()) {
        // A folder that is gone, is no checkout or belongs to somebody else has no repository here.
        const repositories = await this.read(workspace, signal).catch(() => undefined);
        if (!repositories) continue;
        if (this.cache.size >= CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(workspace, { at: now, repositories });
        found.set(workspace, repositories);
      }
    }));
    return found;
  }

  /** Conversation → repositories. A conversation without a folder of its own works in its Bot's default folder. */
  async conversations(conversations: readonly Conversation[], defaultWorkspace: (botId: string) => Promise<string | undefined>): Promise<Record<string, string[]>> {
    const defaults = new Map<string, Promise<string | undefined>>();
    const folders = new Map<string, string[]>();
    for (const conversation of conversations) {
      if (conversation.archived) continue;
      let own = conversation.ticket?.workspace ?? conversation.workspacePath;
      if (!own && conversation.type === "direct" && conversation.botIds[0]) {
        const bot = conversation.botIds[0];
        if (!defaults.has(bot)) defaults.set(bot, defaultWorkspace(bot).catch(() => undefined));
        own = await defaults.get(bot);
      }
      const all = [...(own ? [own] : []), ...(conversation.extraWorkspacePaths ?? [])];
      if (all.length) folders.set(conversation.id, all);
    }
    const repositories = await this.find([...folders.values()].flat());
    return Object.fromEntries([...folders].flatMap(([id, paths]) => {
      const names = [...new Map(paths.flatMap(path => repositories.get(path) ?? []).map(name => [name.toLowerCase(), name])).values()].slice(0, 32);
      return names.length ? [[id, names] as const] : [];
    }));
  }
}
