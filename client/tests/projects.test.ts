import { beforeEach, expect, it, vi } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { Project, ProjectRecord } from "../../src/client-protocol/projects.js";
import { addToProject, buildProjects, filterProjects, INACTIVE_AFTER_MS, projectCandidates, projectSections, takeFromProject, usedRepositories, type ProjectHost, type ProjectWorkflow } from "../src/project-model.js";
import { acceptProjects, changeProject, ProjectSync, readProjects, removeProject, resetProjects, saveProject, type ProjectConnection } from "../src/project-store.js";

const now = Date.now();
function chat(id: string, fields: Partial<Conversation> = {}): Conversation {
  return { id, title: id, createdAt: now - 1000, ownerId: "owner", type: "direct", botIds: ["writer"], archived: false, ...fields };
}
function host(id: string, conversations: Conversation[]): ProjectHost {
  return {
    id, publicKey: `key-${id}`, name: id, conversations, activity: {}, pins: [],
    bots: [{ id: "writer", name: "Writer", online: 1 }] as ProjectHost["bots"],
    connection: { state: { status: "online" } } as ProjectHost["connection"],
  };
}
const project = (id: string, fields: Partial<Project> = {}): Project => ({ id, name: id, repositories: ["octo/demo"], pinned: false, items: [], excluded: [], updatedAt: now, ...fields });
const workflow = (hostId: string, id: string): ProjectWorkflow => ({
  source: { hostId, hostName: hostId } as ProjectWorkflow["source"], status: { kind: "pending" } as ProjectWorkflow["status"],
  workflow: { id, name: `Flow ${id}`, updatedAt: now, nodes: [], edges: [] } as unknown as ProjectWorkflow["workflow"],
});

it("collects conversations from every Host by repository, groups through their topics, and what was added by hand", () => {
  const a = host("a", [chat("same"), chat("loose"), chat("room", { type: "group" }), chat("topic", { type: "group", parentId: "room" })]), b = host("b", [chat("same"), chat("other")]);
  const candidates = projectCandidates([a, b], [workflow("b", "w1"), workflow("gone", "w2")]);
  // Topics belong to their group, and a Teamwork needs a listed Host.
  expect(candidates.map(entry => `${entry.hostId}:${entry.item.id}`).sort()).toEqual(["a:loose", "a:room", "a:same", "b:other", "b:same", "b:w1"]);
  const workspaces = { "key-a": { same: ["Octo/Demo"], topic: ["octo/demo"] }, "key-b": { same: ["octo/other"], other: ["octo/demo"] } };
  const demo = project("demo", { items: [{ host: "key-b", kind: "teamwork", id: "w1" }, { host: "key-a", kind: "conversation", id: "missing" }], excluded: [{ host: "key-b", kind: "conversation", id: "other" }] });
  const [view] = buildProjects({ projects: [demo, { id: "old", removed: true, updatedAt: 1 }], workspaces }, candidates, [a, b]);
  expect(view!.entries.map(entry => `${entry.hostName}:${entry.item.id}:${entry.kind}`).sort()).toEqual(["a:room:group", "a:same:direct", "b:w1:teamwork"]);
  // What needs the owner comes first.
  expect(view!.entries[0]!.item.id).toBe("w1");
  expect([view!.asking, view!.working]).toEqual([1, 0]);
  expect([...usedRepositories({ projects: [], workspaces }, [a, b])].map(([name, use]) => [name, use.count])).toEqual([["octo/demo", 2], ["octo/other", 1]]);
});

it("adds, removes and adds again", () => {
  const item = { host: "key-a", kind: "conversation", id: "same" } as const;
  const taken = takeFromProject(project("demo", { items: [item] }), item);
  expect([taken.items, taken.excluded]).toEqual([[], [item]]);
  const again = addToProject(taken, [item]);
  expect([again.items, again.excluded]).toEqual([[item], []]);
  expect(addToProject(again, [item]).items).toEqual([item]);
});

it("filters by state and words, and moves projects that rest into their own section", () => {
  const a = host("a", [chat("Fix login"), chat("Docs", { createdAt: now - INACTIVE_AFTER_MS - 1000 })]);
  const candidates = projectCandidates([a], [workflow("a", "w1")]);
  const views = buildProjects({ projects: [
    project("site", { items: [{ host: "key-a", kind: "conversation", id: "Fix login" }, { host: "key-a", kind: "teamwork", id: "w1" }] }),
    project("docs", { repositories: ["octo/docs"], items: [{ host: "key-a", kind: "conversation", id: "Docs" }] }),
    project("new", { repositories: ["octo/new"] }), project("pinned", { repositories: ["octo/x"], pinned: true, updatedAt: 1 }),
  ], workspaces: {} }, candidates, [a]);
  const names = (list: typeof views) => list.map(view => view.name).sort();
  expect(names(filterProjects(views, "asking", ""))).toEqual(["site"]);
  expect(filterProjects(views, "asking", "")[0]!.entries.map(entry => entry.item.id)).toEqual(["w1"]);
  expect(filterProjects(views, undefined, "login")[0]!.entries.map(entry => entry.item.id)).toEqual(["Fix login"]);
  expect(names(filterProjects(views, undefined, "octo/docs"))).toEqual(["docs"]);
  const sections = projectSections(views, now);
  expect([names(sections.pinned), names(sections.recent), names(sections.inactive)]).toEqual([["pinned"], ["new", "site"], ["docs"]]);
});

class FakeHost {
  records: ProjectRecord[] = [];
  projectsAvailable = true; sessionEpoch = 1; saves = 0;
  identity = { hubPublicKey: "key" };
  private changed = new Set<() => void>(); private pushed = new Set<(state: { version: 1; projects: ProjectRecord[] }) => void>();
  projects = async () => { if (!this.projectsAvailable) throw new Error("offline"); return { version: 1 as const, projects: this.records }; };
  saveProjects = async (projects: readonly ProjectRecord[]) => {
    if (!this.projectsAvailable) throw new Error("offline");
    this.saves++;
    const known = new Map(this.records.map(record => [record.id, record]));
    for (const record of projects) if ((known.get(record.id)?.updatedAt ?? -1) < record.updatedAt) known.set(record.id, record);
    this.records = [...known.values()];
    return { version: 1 as const, projects: this.records };
  };
  projectWorkspaces = async () => ({});
  subscribe = (listener: () => void) => { this.changed.add(listener); return () => { this.changed.delete(listener); }; };
  subscribeProjects = (listener: (state: { version: 1; projects: ProjectRecord[] }) => void) => { this.pushed.add(listener); return () => { this.pushed.delete(listener); }; };
  online(value: boolean) { this.projectsAvailable = value; if (value) this.sessionEpoch++; for (const listener of this.changed) listener(); }
  push() { for (const listener of this.pushed) listener({ version: 1, projects: this.records }); }
}
beforeEach(() => { vi.stubGlobal("localStorage", undefined); resetProjects(); });
const names = (records: readonly ProjectRecord[]) => records.map(record => "removed" in record ? `-${record.id}` : record.name).sort();

it("brings every Host to the newest version, also one that was away", async () => {
  const a = new FakeHost(), b = new FakeHost();
  a.records = [project("one", { updatedAt: 10, name: "from a" })];
  b.records = [project("one", { updatedAt: 12, name: "from b" }), project("two", { updatedAt: 5 })];
  b.projectsAvailable = false;
  const sync = new ProjectSync([a, b] as unknown as ProjectConnection[]);
  await vi.waitFor(() => expect(names(readProjects().projects)).toEqual(["from a"]));
  saveProject({ id: "three", name: "made here", repositories: [], pinned: false, items: [], excluded: [] });
  await vi.waitFor(() => expect(names(a.records)).toEqual(["from a", "made here"]));
  b.online(true);
  await vi.waitFor(() => expect(names(b.records)).toEqual(["from b", "made here", "two"]));
  await vi.waitFor(() => expect(names(a.records)).toEqual(["from b", "made here", "two"]));
  // A device whose clock runs behind can still change and remove what another one saved.
  a.records = a.records.map(record => record.id === "two" ? { ...record, updatedAt: now + 60_000_000 } : record); a.push();
  changeProject("two", old => ({ ...old, name: "renamed" }));
  await vi.waitFor(() => expect(names(b.records)).toEqual(["from b", "made here", "renamed"]));
  removeProject("two");
  await vi.waitFor(() => expect(names(a.records)).toEqual(["-two", "from b", "made here"]));
  const saves = a.saves + b.saves;
  acceptProjects(a.records);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(a.saves + b.saves).toBe(saves);
  sync.close();
});
