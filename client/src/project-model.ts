import { isProject, PROJECT_ITEMS_LIMIT, PROJECT_WORK_LIMIT, sameRepository, type Project, type ProjectItem, type ProjectLink, type ProjectPull } from '../../src/client-protocol/projects.js';
import type { TeamworkWorkflow } from '../../src/client-protocol/teamwork.js';
import type { AgentState } from './agent-state.js';
import { buildConversationRows, type InboxHost, type InboxRow } from './conversation-inbox.js';
import { overviewGroup } from './conversation-overview-groups.js';
import type { InboxFilter } from './conversation-unread.js';
import type { ProjectSnapshot } from './project-store.js';
import type { WorkSnapshot } from './project-work.js';
import type { TeamworkListSource } from './teamwork/TeamworkList.js';
import type { TeamworkSidebarStatus } from './teamwork/sidebar-status.js';

export type ProjectHost = InboxHost & { publicKey: string };
export type ProjectWorkflow = { source: TeamworkListSource; workflow: TeamworkWorkflow; status: TeamworkSidebarStatus };

/** One line of a project: a conversation, a group with its topics, or a Teamwork. */
export type ProjectEntry = {
  key: string;
  item: ProjectItem;
  kind: 'direct' | 'group' | 'teamwork';
  hostId: string;
  hostName: string;
  online: boolean;
  title: string;
  state: AgentState;
  at: number;
  row?: InboxRow;
  teamwork?: ProjectWorkflow;
};
export type ProjectView = Project & { entries: ProjectEntry[]; asking: number; working: number; at: number };

export const projectItemKey = (item: ProjectItem): string => JSON.stringify([item.host, item.kind, item.id]);
const RANK: Record<AgentState, number> = { ask: 0, failed: 1, working: 2, done: 3, idle: 4 };
const TEAMWORK_STATE: Record<TeamworkSidebarStatus['kind'], AgentState> = { pending: 'ask', failed: 'failed', disconnected: 'working', running: 'working', completed: 'done', idle: 'idle' };
export const INACTIVE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** Everything that can belong to a project, on every listed Host. */
export function projectCandidates(hosts: readonly ProjectHost[], workflows: readonly ProjectWorkflow[]): ProjectEntry[] {
  const byId = new Map(hosts.map(host => [host.id, host]));
  // Projects only list group roots. A pinned topic still contributes its unread
  // messages, open requests and navigation target to its group here.
  const entries = buildConversationRows(hosts.map(host => ({ ...host, globalPins: [] }))).map((row): ProjectEntry => {
    const host = byId.get(row.hostId)!, item: ProjectItem = { host: host.publicKey, kind: 'conversation', id: row.conversation.id };
    return { key: projectItemKey(item), item, kind: row.conversation.type, hostId: host.id, hostName: host.name, online: host.connection.state.status === 'online',
      title: row.conversation.title, state: row.agent.state, at: row.sortAt, row };
  });
  for (const teamwork of workflows) {
    const host = byId.get(teamwork.source.hostId);
    if (!host) continue;
    const { workflow } = teamwork, item: ProjectItem = { host: host.publicKey, kind: 'teamwork', id: workflow.id };
    entries.push({ key: projectItemKey(item), item, kind: 'teamwork', hostId: host.id, hostName: host.name, online: host.connection.state.status === 'online',
      title: workflow.name, state: TEAMWORK_STATE[teamwork.status.kind], at: Math.max(workflow.updatedAt, workflow.latestRun?.startedAt ?? 0, workflow.latestRun?.finishedAt ?? 0), teamwork });
  }
  return entries;
}

/** A conversation belongs to a project when its workspace is a checkout of one of the
 * project's repositories, or when it was added by hand. A group's topics count for the group. */
export function buildProjects(snapshot: ProjectSnapshot, candidates: readonly ProjectEntry[], hosts: readonly ProjectHost[]): ProjectView[] {
  const topics = new Map<string, string[]>();
  for (const host of hosts) for (const chat of host.conversations) {
    if (!chat.parentId || chat.archived) continue;
    const key = projectItemKey({ host: host.publicKey, kind: 'conversation', id: chat.parentId });
    topics.set(key, [...topics.get(key) ?? [], chat.id]);
  }
  const used = new Map(candidates.map(entry => {
    const repositories = snapshot.workspaces[entry.item.host];
    return [entry.key, entry.kind === 'teamwork' || !repositories ? [] : [entry.item.id, ...topics.get(entry.key) ?? []].flatMap(id => repositories[id] ?? [])];
  }));
  return snapshot.projects.filter(isProject).map(project => {
    const added = new Set(project.items.map(projectItemKey)), excluded = new Set(project.excluded.map(projectItemKey));
    const entries = candidates.filter(entry => added.has(entry.key)
      || !excluded.has(entry.key) && used.get(entry.key)!.some(name => project.repositories.some(repository => sameRepository(repository, name))));
    entries.sort((a, b) => RANK[a.state] - RANK[b.state] || b.at - a.at || a.key.localeCompare(b.key));
    return { ...project, entries, asking: entries.filter(entry => entry.state === 'ask').length, working: entries.filter(entry => entry.state === 'working').length,
      at: Math.max(0, ...entries.map(entry => entry.at)) };
  }).sort((a, b) => b.at - a.at || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function projectFilterCount(entry: ProjectEntry, filter: InboxFilter): number {
  if (filter === 'unread') return entry.row?.unread ?? 0;
  if (filter === 'pending') {
    const status = entry.teamwork?.status;
    return status?.kind === 'pending' ? status.pendingCount : entry.row?.attention.length ?? 0;
  }
  return overviewGroup(entry.state) === 'working' ? 1 : 0;
}

/** Count each linked item once, even when two projects share a conversation.
 * Candidates already respect the Host selector. Search and folding do not affect badges. */
export function projectFilterTotals(projects: readonly ProjectView[]) {
  const seen = new Set<string>();
  let unreadCount = 0, pendingCount = 0, workingCount = 0;
  for (const project of projects) for (const entry of project.entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    unreadCount += projectFilterCount(entry, 'unread');
    pendingCount += projectFilterCount(entry, 'pending');
    workingCount += projectFilterCount(entry, 'working');
  }
  return { unreadCount, pendingCount, workingCount };
}

/** The sidebar list: the chosen filter and words narrow both the projects and what is listed under them. */
export function filterProjects(projects: readonly ProjectView[], filter: InboxFilter | undefined, query: string): ProjectView[] {
  const words = query.trim().toLocaleLowerCase();
  const has = (text: string) => text.toLocaleLowerCase().includes(words);
  return projects.flatMap(project => {
    let entries = project.entries;
    if (filter) entries = entries.filter(entry => projectFilterCount(entry, filter) > 0);
    if (words && !has(project.name) && !project.repositories.some(has)) entries = entries.filter(entry => has(entry.title) || has(entry.hostName) || !!entry.row?.botNames.some(has));
    else if (!filter) return [project];
    return entries.length ? [{ ...project, entries }] : [];
  });
}

export function projectSections(projects: readonly ProjectView[], now: number = Date.now()): { pinned: ProjectView[]; recent: ProjectView[]; inactive: ProjectView[] } {
  const pinned = projects.filter(project => project.pinned), others = projects.filter(project => !project.pinned);
  // A project that was just added has nothing in it yet; it is not an old one.
  const active = (project: ProjectView) => Math.max(project.at, project.entries.length ? 0 : project.updatedAt) > now - INACTIVE_AFTER_MS;
  return { pinned, recent: others.filter(active), inactive: others.filter(project => !active(project)) };
}

/** Repositories that conversations already work in, with the number of conversations. */
export function usedRepositories(snapshot: ProjectSnapshot, hosts: readonly ProjectHost[]): Map<string, { name: string; count: number; at: number }> {
  const found = new Map<string, { name: string; count: number; at: number }>();
  for (const host of hosts) {
    const repositories = snapshot.workspaces[host.publicKey] ?? {};
    for (const row of buildConversationRows([host])) for (const name of repositories[row.conversation.id] ?? []) {
      const known = found.get(name.toLowerCase()) ?? { name, count: 0, at: 0 };
      found.set(name.toLowerCase(), { name: known.name, count: known.count + 1, at: Math.max(known.at, row.sortAt) });
    }
  }
  return found;
}

const without = (items: readonly ProjectItem[], keys: ReadonlySet<string>) => items.filter(item => !keys.has(projectItemKey(item)));
export function addToProject(project: Project, items: readonly ProjectItem[]): Project | undefined {
  const added = new Map(items.map(item => [projectItemKey(item), item]));
  if (!added.size) return project;
  const keys = new Set(added.keys());
  const next = [...without(project.items, keys), ...added.values()];
  if (next.length > PROJECT_ITEMS_LIMIT) return undefined;
  return { ...project, items: next, excluded: without(project.excluded, keys) };
}
/** Conversations that belong through their workspace stay out until they are added again. */
export function takeFromProject(project: Project, item: ProjectItem): Project | undefined {
  const keys = new Set([projectItemKey(item)]);
  const excluded = [...without(project.excluded, keys), item];
  if (excluded.length > PROJECT_ITEMS_LIMIT) return undefined;
  return { ...project, items: without(project.items, keys), excluded };
}

/** Reapply the dialog's changes to the current project, including edits received while it was open. */
export function editProjectRepositories(current: readonly string[], initial: readonly string[], chosen: readonly string[]): string[] {
  const names = (repositories: readonly string[]) => new Set(repositories.map(name => name.toLowerCase()));
  const initialNames = names(initial), chosenNames = names(chosen);
  const removed = names(initial.filter(name => !chosenNames.has(name.toLowerCase())));
  const retained = current.filter(name => !removed.has(name.toLowerCase()));
  const retainedNames = names(retained);
  return [...retained, ...chosen.filter(name => !initialNames.has(name.toLowerCase()) && !retainedNames.has(name.toLowerCase()))];
}

/** A conversation on one of the Hosts. A topic is shown with the picture of its group. */
export type WorkOwner = { host: ProjectHost; id: string; title: string; picture: InboxHost['conversations'][number]; item: string };
export type WorkRow = { key: string; repository: string; number: number; title: string; url: string; updatedAt: number; owner?: WorkOwner };
export type PullRow = WorkRow & { state: ProjectPull['state'] };
export type OpenWork = {
  pulls: PullRow[];
  issues: WorkRow[];
  /** A repository has more open than the Host reads. */
  morePulls: boolean;
  moreIssues: boolean;
};

/** Everything open in the project's repositories. A pull request belongs to the conversation, on
 * whichever Host, that named it first; an Issue to the one it was handed to last. */
export function openWork(repositories: readonly string[], snapshot: WorkSnapshot, hosts: readonly ProjectHost[]): OpenWork {
  const work: OpenWork = { pulls: [], issues: [], morePulls: false, moreIssues: false };
  for (const repository of repositories) {
    const known = snapshot[repository.toLowerCase()];
    if (!known?.work) continue;
    const owner = (kind: 'pulls' | 'issues', number: number): WorkOwner | undefined => {
      let found: { host: string; link: ProjectLink } | undefined;
      for (const [host, links] of Object.entries(known.links)) for (const link of links[kind]) {
        if (link.number === number && (!found || (kind === 'pulls' ? link.at < found.link.at : link.at > found.link.at))) found = { host, link };
      }
      const host = found && hosts.find(host => host.publicKey === found.host);
      const chat = host?.conversations.find(chat => chat.id === found!.link.conversation);
      if (!host || !chat || chat.archived) return undefined;
      const picture = chat.parentId ? host.conversations.find(parent => parent.id === chat.parentId) ?? chat : chat;
      return { host, id: chat.id, title: chat.title, picture, item: projectItemKey({ host: host.publicKey, kind: 'conversation', id: picture.id }) };
    };
    const row = (kind: 'pulls' | 'issues', { number, title, updatedAt }: { number: number; title: string; updatedAt: number }): WorkRow => ({
      key: `${repository.toLowerCase()}#${number}`, repository, number, title, updatedAt, url: `https://github.com/${repository}/${kind === 'pulls' ? 'pull' : 'issues'}/${number}`, owner: owner(kind, number) });
    work.pulls.push(...known.work.pulls.map(pull => ({ ...row('pulls', pull), state: pull.state })));
    work.issues.push(...known.work.issues.map(issue => row('issues', issue)));
    work.morePulls ||= known.work.pulls.length >= PROJECT_WORK_LIMIT;
    work.moreIssues ||= known.work.issues.length >= PROJECT_WORK_LIMIT;
  }
  const newest = (a: WorkRow, b: WorkRow) => b.updatedAt - a.updatedAt || b.number - a.number || a.key.localeCompare(b.key);
  // A conflict is what needs somebody, so it is not hidden behind 查看全部.
  work.pulls.sort((a, b) => Number(b.state === 'conflict') - Number(a.state === 'conflict') || newest(a, b));
  work.issues.sort(newest);
  return work;
}
