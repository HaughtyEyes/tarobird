import { z } from "zod";

export const PROJECTS_CAPABILITY = "github-projects.v1";
export const PROJECTS_LIMIT = 200;
export const PROJECT_ITEMS_LIMIT = 1000;

/** `owner/name` on github.com. GitHub treats both parts as case-insensitive. */
export const repositoryNameSchema = z.string().max(140).regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/);
export const sameRepository = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const timestamp = z.number().int().nonnegative().safe();

/** One conversation, group or Teamwork on one Host. `host` is the Host's public key,
 * so the same project reads the same on every Host and device. */
export const projectItemSchema = z.object({
  host: z.string().min(1).max(256),
  kind: z.enum(["conversation", "teamwork"]),
  id: idSchema,
}).strict();
export type ProjectItem = z.infer<typeof projectItemSchema>;

export const projectSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(80),
  repositories: z.array(repositoryNameSchema).max(50),
  pinned: z.boolean(),
  /** Added by hand. */
  items: z.array(projectItemSchema).max(PROJECT_ITEMS_LIMIT),
  /** Taken out by hand although the workspace belongs to one of the repositories. */
  excluded: z.array(projectItemSchema).max(PROJECT_ITEMS_LIMIT),
  updatedAt: timestamp,
}).strict();
export type Project = z.infer<typeof projectSchema>;

/** A removal must reach Hosts that were offline, so it stays as a marker. */
export const removedProjectSchema = z.object({ id: idSchema, removed: z.literal(true), updatedAt: timestamp }).strict();
export const projectRecordSchema = z.union([removedProjectSchema, projectSchema]);
export type ProjectRecord = z.infer<typeof projectRecordSchema>;

export const projectsStateSchema = z.object({ version: z.literal(1), projects: z.array(projectRecordSchema).max(PROJECTS_LIMIT * 2) });
export type ProjectsState = z.infer<typeof projectsStateSchema>;
export const projectsChangeSchema = z.object({ projects: z.array(projectRecordSchema).min(1).max(PROJECTS_LIMIT * 2) }).strict();

export const emptyProjectsState = (): ProjectsState => ({ version: 1, projects: [] });
export const isProject = (record: ProjectRecord): record is Project => !("removed" in record);

/** The same bytes for the same content, whatever order the keys arrived in. */
function canonical(record: ProjectRecord): string {
  const items = (list: ProjectItem[]) => list.map(item => [item.host, item.kind, item.id]);
  return JSON.stringify(isProject(record)
    ? [record.name, record.repositories, record.pinned, items(record.items), items(record.excluded)]
    : ["", "removed"]);
}

/** Whether `next` replaces `known`. Equal times fall back to the content, so every side picks the same one. */
export function supersedesProject(known: ProjectRecord | undefined, next: ProjectRecord): boolean {
  if (!known || known.updatedAt !== next.updatedAt) return !known || known.updatedAt < next.updatedAt;
  return canonical(known) < canonical(next);
}

/** Every Host and device keeps the newest version of each project. The result does not
 * depend on the order in which versions arrive, so all of them end up equal. */
export function mergeProjects(current: readonly ProjectRecord[], incoming: readonly ProjectRecord[]): { projects: ProjectRecord[]; changed: boolean } {
  const byId = new Map(current.map(record => [record.id, record]));
  let changed = false;
  for (const record of incoming) {
    if (!supersedesProject(byId.get(record.id), record)) continue;
    byId.set(record.id, record);
    changed = true;
  }
  if (!changed) return { projects: [...current], changed };
  const projects = [...byId.values()];
  // Old removal markers go first when the list is full; living projects are never dropped here.
  const removed = projects.filter(record => !isProject(record)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, PROJECTS_LIMIT);
  const kept = new Set(removed.map(record => record.id));
  return { projects: projects.filter(record => isProject(record) || kept.has(record.id)), changed };
}

export const projectRepositorySchema = z.object({
  name: repositoryNameSchema,
  fork: z.boolean(),
  archived: z.boolean(),
  private: z.boolean(),
  /** 0 when GitHub reports no push. */
  pushedAt: timestamp,
});
export type ProjectRepository = z.infer<typeof projectRepositorySchema>;

export const projectRepositoriesSchema = z.object({
  login: z.string().max(80),
  repositories: z.array(projectRepositorySchema).max(2000),
  /** More repositories exist than the Host reads at once. */
  truncated: z.boolean(),
});
export type ProjectRepositories = z.infer<typeof projectRepositoriesSchema>;

/** Which GitHub repositories the workspaces of this Host's conversations belong to. */
export const projectWorkspacesSchema = z.object({ conversations: z.record(z.string(), z.array(repositoryNameSchema).max(32)) });
export type ProjectWorkspaces = z.infer<typeof projectWorkspacesSchema>;
