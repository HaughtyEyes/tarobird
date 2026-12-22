import { isProject, mergeProjects, projectsStateSchema, supersedesProject, type Project, type ProjectRecord } from '../../src/client-protocol/projects.js';
import type { HubConnection } from './connection.js';

/** Projects on this device: a copy of what the Hosts keep, so the list shows at once and
 * edits made while a Host is away reach it later. `workspaces` is each Host's last answer
 * to "which repositories do these conversations work in". */
export type ProjectSnapshot = { projects: ProjectRecord[]; workspaces: Record<string, Record<string, string[]>> };

const PROJECTS_KEY = 'tarobird-projects-v1', WORKSPACES_KEY = 'tarobird-project-workspaces-v1', RETRY_MS = 15_000;
const listeners = new Set<() => void>();
let snapshot: ProjectSnapshot | undefined;

function readStored<T>(key: string, parse: (value: unknown) => T, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? parse(JSON.parse(raw)) : fallback;
  } catch { return fallback; }
}
function store(key: string, value: unknown): void {
  // The Hosts keep the projects; without local storage they are read from there each time.
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Not remembered on this device. */ }
}
function readWorkspaces(value: unknown): ProjectSnapshot['workspaces'] {
  const text = (list: unknown): list is string[] => Array.isArray(list) && list.every(name => typeof name === 'string');
  return Object.fromEntries(Object.entries(value as object).map(([host, conversations]) =>
    [host, Object.fromEntries(Object.entries(conversations as object).filter((entry): entry is [string, string[]] => text(entry[1])))]));
}

export function readProjects(): ProjectSnapshot {
  return snapshot ??= {
    projects: readStored(PROJECTS_KEY, value => projectsStateSchema.parse(value).projects, []),
    workspaces: readStored(WORKSPACES_KEY, readWorkspaces, {}),
  };
}
export function subscribeProjects(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function replace(next: ProjectSnapshot): void {
  const old = readProjects();
  snapshot = next;
  if (old.projects !== next.projects) store(PROJECTS_KEY, { version: 1, projects: next.projects });
  if (old.workspaces !== next.workspaces) store(WORKSPACES_KEY, next.workspaces);
  for (const listener of [...listeners]) listener();
}
export function acceptProjects(records: readonly ProjectRecord[]): void {
  const old = readProjects(), merged = mergeProjects(old.projects, records);
  if (merged.changed) replace({ ...old, projects: merged.projects });
}
export function acceptProjectWorkspaces(host: string, conversations: Record<string, string[]>): void {
  const old = readProjects();
  if (JSON.stringify(old.workspaces[host] ?? {}) !== JSON.stringify(conversations)) replace({ ...old, workspaces: { ...old.workspaces, [host]: conversations } });
}

/** A device whose clock runs behind must still be able to change what another one saved. */
const nextVersion = (id: string) => Math.max(Date.now(), (readProjects().projects.find(record => record.id === id)?.updatedAt ?? 0) + 1);
export function saveProject(project: Omit<Project, 'updatedAt'>): void { acceptProjects([{ ...project, updatedAt: nextVersion(project.id) }]); }
export function changeProject(id: string, change: (project: Project) => Project): void {
  const project = readProjects().projects.find(record => record.id === id);
  if (project && isProject(project)) saveProject(change(project));
}
export function removeProject(id: string): void { acceptProjects([{ id, removed: true, updatedAt: nextVersion(id) }]); }
/** Tests start each case on an empty device. */
export function resetProjects(): void { snapshot = undefined; }

export type ProjectConnection = Pick<HubConnection, 'projectsAvailable' | 'projects' | 'saveProjects' | 'projectWorkspaces' | 'subscribe' | 'subscribeProjects' | 'sessionEpoch'> & { identity: { hubPublicKey?: string } };

/** Keeps this device and every reachable Host on the newest version of each project. */
export class ProjectSync {
  private readonly links: { connection: ProjectConnection; known?: ProjectRecord[]; session?: number; busy?: Promise<void>; again?: boolean; off: (() => void)[] }[];
  private readonly off: () => void;
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(connections: readonly ProjectConnection[]) {
    this.links = connections.map(connection => ({ connection, off: [] }));
    for (const link of this.links) link.off.push(
      link.connection.subscribe(() => { if (link.connection.projectsAvailable && link.session !== link.connection.sessionEpoch) this.update(link); }),
      link.connection.subscribeProjects(state => { link.known = state.projects; acceptProjects(state.projects); }),
    );
    this.off = subscribeProjects(() => { for (const link of this.links) if (link.known && this.missing(link).length) this.update(link); });
    for (const link of this.links) this.update(link);
  }

  private missing(link: ProjectSync['links'][number]): ProjectRecord[] {
    const known = new Map((link.known ?? []).map(record => [record.id, record]));
    return readProjects().projects.filter(record => supersedesProject(known.get(record.id), record));
  }

  private update(link: ProjectSync['links'][number]): void {
    if (this.closed || !link.connection.projectsAvailable) return;
    if (link.busy) { link.again = true; return; }
    link.busy = this.run(link).catch(() => {
      // Kept on this device; try again while the list is in use.
      if (!this.closed) this.retry ??= setTimeout(() => { this.retry = undefined; for (const item of this.links) this.update(item); }, RETRY_MS);
    }).finally(() => {
      link.busy = undefined;
      if (link.again) { link.again = false; this.update(link); }
    });
  }

  private async run(link: ProjectSync['links'][number]): Promise<void> {
    const session = link.connection.sessionEpoch;
    if (!link.known || link.session !== session) {
      link.known = (await link.connection.projects()).projects;
      link.session = session;
      if (this.closed) return;
      acceptProjects(link.known);
    }
    const missing = this.missing(link);
    if (!missing.length) return;
    link.known = (await link.connection.saveProjects(missing)).projects;
    if (!this.closed) acceptProjects(link.known);
  }

  close(): void {
    this.closed = true;
    this.off();
    clearTimeout(this.retry);
    for (const link of this.links) for (const off of link.off) off();
  }
}
