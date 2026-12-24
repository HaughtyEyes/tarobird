import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import type { TeamworkNode, TeamworkRun, TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import { TEAMWORK_PARTICIPANT_CAPABILITY } from "../../src/client-protocol/teamwork-participant.js";
import { TeamworkParticipants } from "../src/teamwork/participant-runtime.js";
import type { HubConnection } from "../src/connection.js";
import { TeamworkList, useTeamworkSidebarLists, type TeamworkListSource } from "../src/teamwork/TeamworkList.js";
import { teamworkRuntime } from "../src/teamwork/runtime-manager.js";
import { useMobileTeamworks } from "../src/teamwork/MobileTeamworkList.js";
import { notifyTeamworksChanged } from "../src/teamwork/storage.js";
import { latestTeamworkRun } from "../src/teamwork/run-attention.js";
import { forgetSidebarReminders, rememberReminders, sidebarReminders } from "../src/teamwork/sidebar-reminders.js";
import { summarizeTeamworkSidebar, teamworkSidebarStatus } from "../src/teamwork/sidebar-status.js";

function node(id: string): TeamworkNode {
  return {
    id,
    kind: "conversation",
    hostId: "remote",
    hostPublicKey: "remote-key",
    hostName: "Remote",
    botId: "bot",
    botName: "Planner",
    conversationId: `conv-${id}`,
    conversationTitle: `Room ${id}`,
    role: "",
    x: 0,
    y: 0,
  };
}

function run(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: "run-first",
    workflowId: "workflow",
    triggerMode: "manual",
    questionPolicy: "pause_branch",
    goal: "",
    startedAt: 100,
    status: "running",
    snapshotSequence: 4,
    nodeStates: {},
    edgeStates: {},
    resolvedQuestions: [],
    ...overrides,
  };
}

describe("Teamwork sidebar snapshot states", () => {
  it("lets a newer stored run supersede stale live attention and chooses the newer sequence within one run", () => {
    const pending = run({
      snapshotSequence: 8,
      nodeStates: { a: { status: "blocked", pendingApproval: { messageId: "first-card" }, roundsCompleted: 0 } },
    });
    const completed = run({ id: "run-second", startedAt: 200, status: "completed", snapshotSequence: 2 });
    expect(latestTeamworkRun(completed, pending)).toBe(completed);
    const resumed = run({ snapshotSequence: 9, nodeStates: { a: { status: "running", roundsCompleted: 0 } } });
    expect(latestTeamworkRun(resumed, pending)).toBe(resumed);
    expect(latestTeamworkRun(pending, resumed)).toBe(resumed);
    expect(teamworkSidebarStatus([node("a")], latestTeamworkRun(resumed, pending))).toEqual({ kind: "running", node: node("a") });
  });

  it("discards late progress after a stop and accepts a newer retry of a failed run", () => {
    const stopped = run({ status: "stopped", finishedAt: 150 });
    const lateProgress = run({ snapshotSequence: 6 });
    expect(latestTeamworkRun(stopped, lateProgress)).toBe(stopped);
    expect(latestTeamworkRun(lateProgress, stopped)).toBe(stopped);
    const failed = run({ status: "failed", finishedAt: 151 });
    const retry = run({ snapshotSequence: 5, cancellationAttempt: "retry-new" });
    expect(latestTeamworkRun(failed, retry)).toBe(retry);
    const unsequencedActive = run({ snapshotSequence: undefined });
    const unsequencedDone = run({ snapshotSequence: undefined, status: "completed", finishedAt: 151 });
    expect(latestTeamworkRun(unsequencedDone, unsequencedActive)).toBe(unsequencedDone);
    expect(latestTeamworkRun(unsequencedActive, unsequencedDone)).toBe(unsequencedDone);
  });

  it("counts active pending nodes, presents reconnection and failure, and clears stale node state on stop or completion", () => {
    const states: TeamworkRun["nodeStates"] = {
      a: { status: "running", roundsCompleted: 0 },
      b: { status: "blocked", pendingApproval: { messageId: "text", kind: "text_reply" }, roundsCompleted: 0 },
      c: { status: "blocked", pendingApproval: { messageId: "card" }, roundsCompleted: 0 },
      d: { status: "failed", pendingApproval: { messageId: "stale" }, roundsCompleted: 0 },
      e: { status: "disconnected", pendingApproval: { messageId: "offline" }, roundsCompleted: 0 },
    };
    const nodes = ["a", "b", "c", "d", "e"].map(node);
    const waiting = teamworkSidebarStatus(nodes, run({ status: "watching", nodeStates: states }));
    const failed = teamworkSidebarStatus(nodes, run({ nodeStates: { a: states.a!, d: states.d! } }));
    const reconnecting = teamworkSidebarStatus(nodes, run({ nodeStates: { a: states.a!, e: states.e! } }));
    const stopped = teamworkSidebarStatus(nodes, run({ status: "stopped", nodeStates: states }));
    const done = teamworkSidebarStatus(nodes, run({ status: "completed", nodeStates: states }));
    expect(waiting).toEqual({ kind: "pending", pendingCount: 2, node: node("b"), approval: states.b!.pendingApproval });
    expect(failed).toEqual({ kind: "failed", node: node("d") });
    expect(reconnecting).toEqual({ kind: "disconnected", node: node("e") });
    expect(stopped).toEqual({ kind: "idle" });
    expect(done).toEqual({ kind: "completed" });
    expect(summarizeTeamworkSidebar([waiting, failed, reconnecting, stopped, done, { kind: "running" }])).toEqual({
      kind: "pending",
      counts: { pending: 2, failed: 1, disconnected: 1, idle: 1, completed: 1, running: 1 },
    });
  });
});

describe("Teamwork sidebar reminder lifetime", () => {
  const day = 86_400_000;
  const now = 1_800_000_000_000;
  const flow = { id: "workflow", nodes: [node("a"), node("b")] };
  const waiting = (messageId: string) => ({
    status: "blocked" as const, roundsCompleted: 0, pendingApproval: { messageId, title: "Private title" },
  });
  const storage = new Map<string, string>();
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { Event }));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["completed", "failed"] as const)("retires %s at 24 hours and after viewing, without mutating run history", status => {
    const terminal = run({ status, finishedAt: now, goal: "Private goal" });
    const before = structuredClone(terminal);
    const get = (time: number) => sidebarReminders("scope", flow, terminal, time);
    expect(get(now + day - 1).status.kind).toBe(status);
    expect(get(now + day).status.kind).toBe("idle");
    rememberReminders(get(now), true);
    expect(get(now + 1).status.kind).toBe("idle");
    expect(sidebarReminders("other", flow, terminal, now).status.kind).toBe(status);
    expect(sidebarReminders("scope", flow, { ...terminal, id: "next" }, now).status.kind).toBe(status);
    expect(sidebarReminders("scope", flow, { ...terminal, cancellationAttempt: "retry" }, now).status.kind).toBe(status);
    expect(terminal).toEqual(before);
    expect([...storage.values()].join("")).not.toContain("Private");
    forgetSidebarReminders("scope", flow.id);
    expect(storage.size).toBe(0);
  });

  it("dates new questions from observation, not a long run's start, and never refreshes on heartbeat", () => {
    const first = run({ nodeStates: { a: waiting("first") } });
    const at = (time: number) => sidebarReminders("owner", flow, first, time);
    const snapshot = at(now);
    expect(snapshot.status.kind).toBe("pending");
    rememberReminders(snapshot);
    first.snapshotSequence = 99;
    rememberReminders(at(now + day - 1));
    expect(at(now + day - 1).nextExpiry).toBe(now + day);
    expect(at(now + day).status.kind).toBe("idle");
    first.nodeStates.b = waiting("second");
    expect(at(now + day).status).toMatchObject({ kind: "pending", node: node("b"), pendingCount: 1 });
    rememberReminders(at(now + day), true);
    rememberReminders(snapshot);
    expect(at(now + day + 1).status.kind).toBe("idle");
    first.nodeStates.b = waiting("third");
    expect(at(now + day + 1).status.kind).toBe("pending");
    expect([...storage.values()].join("")).not.toContain("Private");
  });

  it("leaves running siblings and reconnecting branches visible, and re-arms on completion", () => {
    const active = run({ nodeStates: { a: waiting("question"), b: { status: "running", roundsCompleted: 0 } } });
    const check = () => sidebarReminders("visible", flow, active, now);
    rememberReminders(check(), true);
    expect(check().status).toMatchObject({ kind: "running", node: node("b") });
    active.nodeStates.b!.status = "disconnected";
    expect(check().status.kind).toBe("disconnected");
    active.nodeStates.b!.status = "failed";
    expect(check().status.kind).toBe("failed");
    rememberReminders(check(), true);
    expect(check().status.kind).toBe("idle");
    active.status = "completed";
    expect(check().status.kind).toBe("completed");
  });
});

function cardMessage(id: string, kind: "question" | "approval"): Message {
  return {
    id,
    authorType: "bot",
    authorId: "bot",
    conversationId: `conv-${id}`,
    createdAt: 100,
    status: "complete",
    version: 1,
    blocks: [{
      type: "card",
      elements: [{
        type: "button",
        text: "Submit",
        actionId: `submit-${id}`,
        value: kind === "question"
          ? { cctb_lark: "ask_user_question", action: "form_submit", requestId: id }
          : { cctb_lark: "approval", decision: "allow_once", requestId: id },
      }],
    }],
  };
}

function workflow(id: string, pending?: "question" | "approval" | "text_reply"): TeamworkWorkflow {
  const associatedRun = run({
    workflowId: id,
    status: pending ? "running" : "stopped",
    nodeStates: pending ? {
      [id]: {
        status: "blocked",
        roundsCompleted: 0,
        pendingApproval: { messageId: id, ...(pending === "text_reply" ? { kind: pending } : {}) },
      },
    } : {},
  });
  return {
    id,
    name: `Flow ${id}`,
    description: "",
    revision: "rev",
    triggerMode: "manual",
    questionPolicy: "pause_branch",
    layoutPreset: "free",
    nodes: [node(id)],
    edges: [],
    createdAt: 0,
    updatedAt: 0,
    latestRun: associatedRun,
  };
}

it("shows a host prefix and typed actionable rows, and keeps the pending count when folded", async () => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Node", dom.Node);
  const container = dom.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  const cacheRead = vi.fn(async (id: string) => [cardMessage(id.slice(5), id === "conv-question" ? "question" : "approval")]);
  const remote = {
    identity: { hubPublicKey: "remote-key" },
    state: { status: "online", user: { role: "owner", id: "owner" } },
    cache: { messages: cacheRead },
    subscribeConversationHistory: () => () => {},
  } as unknown as HubConnection;
  const source: TeamworkListSource = { hostId: "origin", hostName: "Origin", target: { key: "origin-key" } };
  const remoteSource: TeamworkListSource = {
    hostId: "remote", hostName: "Remote", target: { connection: remote, key: JSON.stringify(["remote-key", "owner"]) },
  };
  const open = vi.fn();
  const render = (workflows: TeamworkWorkflow[]) => act(async () => {
    root.render(createElement(TeamworkList, {
      sources: [source],
      attentionSources: [source, remoteSource],
      data: { lists: { "origin-key": { connection: undefined, workflows } }, update: vi.fn() },
      showHosts: true,
      visible: true,
      open,
    }));
  });

  try {
    const rows = [workflow("question", "question"), workflow("approval", "approval"), workflow("reply", "text_reply"), workflow("idle")];
    await render(rows);
    const label = (id: string) => container.querySelector(`[aria-label="打开 Team work：Flow ${id} · Origin"]`);
    expect(label("question")?.getAttribute("aria-description")).toBe("Room question · 等你回答");
    expect(label("approval")?.getAttribute("aria-description")).toBe("Room approval · 待你确认");
    expect(label("reply")?.getAttribute("aria-description")).toBe("Room reply · 等你回复");
    expect(label("idle")?.textContent).toContain("1 个节点 · 按次运行");
    expect(label("idle")?.querySelector(".teamwork-sidebar-indicator")).toBeNull();
    expect(label("question")?.querySelector('.teamwork-sidebar-indicator[data-state="pending"]')).not.toBeNull();
    expect(label("question")?.querySelector(".teamwork-sidebar-detail")?.textContent).toContain("Origin·Room question·等你回答");
    expect(cacheRead.mock.calls.map(([conversationId]) => conversationId).sort()).toEqual(["conv-approval", "conv-question"]);
    await act(async () => { (label("reply") as HTMLButtonElement).click(); });
    expect(open).toHaveBeenCalledWith(source, "reply");

    const toggle = container.querySelector<HTMLButtonElement>(".agent-bus-list-toggle")!;
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(dom.document.getElementById(toggle.getAttribute("aria-controls")!)?.hasAttribute("hidden")).toBe(true);
    expect(toggle.getAttribute("aria-description")).toBe("3 项待处理");
    expect(toggle.querySelector(".teamwork-sidebar-pending-count")?.textContent).toBe("3");
    await render(rows.map(item => ({
      ...item,
      latestRun: { ...item.latestRun!, status: "stopped", snapshotSequence: 5 },
    })));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector(".teamwork-sidebar-pending-count")).toBeNull();
    expect(toggle.querySelector(".teamwork-sidebar-aggregate")).toBeNull();

    // The heading tracks unread completions even when collapsed.
    vi.useFakeTimers();
    const completed = rows.slice(0, 2).map(item => ({
      ...item, latestRun: run({ workflowId: item.id, status: "completed", finishedAt: Date.now() - 86_399_000 }),
    }));
    await render(completed);
    expect(toggle.getAttribute("aria-description")).toBe("2 个工作流已完成");
    const viewed = completed[0]!;
    await act(async () => {
      rememberReminders(sidebarReminders(source.target.key, viewed, viewed.latestRun), true);
    });
    expect(toggle.getAttribute("aria-description")).toBe("1 个工作流已完成");
    expect(toggle.querySelector('[data-state="completed"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(toggle.querySelector(".teamwork-sidebar-aggregate")).toBeNull();
    expect(container.querySelector('[data-state="completed"]')).toBeNull();
    vi.useRealTimers();
    await act(async () => { toggle.click(); });
  } finally {
    vi.useRealTimers();
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});

describe("Teamwork sidebar list refresh", () => {
  function host(id: string) {
    const http = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>().mockResolvedValue({ items: [workflow(id)] });
    const connection = {
      identity: { hubPublicKey: id }, sessionEpoch: 1, http,
      state: { status: "online", user: { role: "owner", id: "owner" }, hostCapabilities: [TEAMWORK_PARTICIPANT_CAPABILITY] },
    };
    const source = (name = id): TeamworkListSource => ({
      hostId: id, hostName: name,
      target: {
        connection: connection as unknown as HubConnection, remote: true,
        key: JSON.stringify([id, connection.state.user.id]),
      },
    });
    return { connection, source, http };
  }

  let root: ReturnType<typeof createRoot>;
  let lists: ReturnType<typeof useTeamworkSidebarLists>["lists"];
  function Probe({ sources, visible, network }: { sources: TeamworkListSource[]; visible: boolean; network: TeamworkListSource[] }) {
    lists = useTeamworkSidebarLists(sources, visible, { network }).lists;
    return null;
  }
  const show = (sources: TeamworkListSource[], visible = true, network = sources) =>
    act(async () => root.render(createElement(Probe, { sources, visible, network })));

  beforeEach(() => {
    const dom = parseHTML("<html><body><div id='root'></div></body></html>");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("Event", dom.window.Event);
    root = createRoot(dom.document.getElementById("root") as HTMLElement);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("refreshes only the reconnected host without delaying polls or explicit updates", async () => {
    const a = host("a"), b = host("b");
    const counts = () => [a.http.mock.calls.length, b.http.mock.calls.length];
    await show([a.source(), b.source()]);
    await act(async () => { vi.advanceTimersByTime(7000); });
    await show([b.source("Renamed"), a.source()]);
    expect(counts()).toEqual([1, 1]);
    b.connection.state.status = "offline";
    await show([a.source(), b.source()]);
    expect(lists[b.source().target.key]?.unavailable).toBe(true);
    b.connection.state.status = "online";
    b.connection.sessionEpoch++;
    await show([a.source(), b.source()]);
    expect(counts()).toEqual([1, 2]);
    expect(lists[b.source().target.key]?.unavailable).toBe(false);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(counts()).toEqual([2, 3]);
    await act(async () => notifyTeamworksChanged());
    expect(counts()).toEqual([3, 4]);
    await show([a.source()]);
    await act(async () => notifyTeamworksChanged());
    expect(counts()).toEqual([4, 4]);
    await show([a.source(), b.source()], false);
    await act(async () => { notifyTeamworksChanged(); vi.advanceTimersByTime(8000); });
    expect(counts()).toEqual([4, 4]);
    await show([a.source(), b.source()]);
    expect(counts()).toEqual([5, 5]);
  });

  it("rechecks a live run when its coordinator reconnects outside the host filter", async () => {
    const origin = host("origin"), coordinator = host("remote-key");
    const active = workflow("active");
    active.latestRun = run({ workflowId: active.id, id: "twp_" + "a".repeat(32) });
    const complete = { ...active.latestRun, status: "completed", finishedAt: 150, snapshotSequence: 5 };
    origin.http.mockImplementation(async (path, init) => path.endsWith("/runs")
      ? JSON.parse(String(init?.body)).run : { items: [active, workflow("finished")] });
    coordinator.http.mockResolvedValue({ detail: { workflow: active, runs: [complete] } });
    const publish = vi.fn();
    const participants = new TeamworkParticipants(() => [origin, coordinator].map(({ source }) => {
      const { hostId: id, target: { connection } } = source();
      return { connection, host: { id, name: id, publicKey: id, deviceId: id, databaseName: id, registrationId: id, createdAt: 0, state: "ready" } };
    }), publish);
    const reconcile = vi.spyOn(teamworkRuntime, "reconcileListedRun").mockImplementation(participants.reconcileListedRun.bind(participants));
    const visible = [origin.source()];
    const render = () => show(visible, true, [...visible, coordinator.source()]);
    try {
      coordinator.connection.state.status = "offline";
      await render();
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(coordinator.http).not.toHaveBeenCalled();
      coordinator.connection.state.status = "online";
      coordinator.connection.sessionEpoch++;
      await render();
      await render();
      expect(reconcile).toHaveBeenCalledTimes(2);
      const [, row, current] = reconcile.mock.calls[1]!;
      expect(row.id).toBe(active.id);
      expect(current()).toBe(true);
      expect(origin.http.mock.calls.map(([path]) => path)).toEqual(["/api/teamworks", "/api/teamworks/active/runs"]);
      expect(coordinator.http.mock.calls.map(([path]) => path)).toEqual([expect.stringMatching(/^\/api\/teamworks\/participant\?/u)]);
      expect(publish).toHaveBeenCalledWith(visible[0]!.target, expect.objectContaining({ status: "completed" }));
      await show([]);
      expect(current()).toBe(false);
    } finally {
      reconcile.mockRestore();
    }
  });

  it("discards late results after reauthentication and reads a replacement connection or account", async () => {
    const a = host("a"), b = host("b"), replacement = host("a");
    let release!: () => void;
    a.http.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { items: [workflow("old")] };
    });
    const key = a.source().target.key;
    await show([a.source(), b.source()]);
    a.connection.sessionEpoch++;
    await show([a.source(), b.source()]);
    await act(async () => release());
    expect(lists[key]?.workflows[0]?.id).toBe("a");
    await show([replacement.source(), b.source()]);
    expect(lists[key]?.connection).toBe(replacement.connection);
    replacement.connection.state.user.id = "other";
    await show([replacement.source(), b.source()]);
    expect(lists[replacement.source().target.key]?.workflows[0]?.id).toBe("a");
    expect(replacement.http).toHaveBeenCalledTimes(2);
    expect(b.http).toHaveBeenCalledTimes(1);
  });
});

it("refreshes once when changes arrive during a mobile status read, without waiting for a poll", async () => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("Event", dom.window.Event);
  const container = dom.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const http = vi.fn(async () => ({ items: [workflow("next", "text_reply")] }))
    .mockImplementationOnce(async () => { await gate; return { items: [] }; });
  const connection = {
    identity: { hubPublicKey: "remote-key" }, sessionEpoch: 1, http,
    state: { status: "online", user: { role: "owner", id: "owner" } },
  } as unknown as HubConnection;
  const sources = [{
    hostId: "remote", hostName: "Remote", target: { connection, key: JSON.stringify(["remote-key", "owner"]), remote: true },
  }];
  function Badge() {
    return createElement("span", null, useMobileTeamworks(sources, true, false).counts.pending);
  }
  try {
    await act(async () => { root.render(createElement(Badge)); });
    await act(async () => { notifyTeamworksChanged(); notifyTeamworksChanged(); });
    expect(http).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    expect(http).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("1");
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});

it("does not flash back to running on a phone when an older summary arrives again", async () => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("Event", dom.window.Event);
  const container = dom.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  const old = run({ id: "twp_" + "1".repeat(32), workflowId: "flow" });
  const row = { ...workflow("flow"), latestRun: old };
  const live = { ...old, status: "completed" as const, snapshotSequence: 5, finishedAt: 500 };
  const http = vi.fn().mockResolvedValue({ items: [row] });
  const connection = {
    identity: { hubPublicKey: "remote-key" }, sessionEpoch: 1, http,
    state: { status: "online", user: { role: "owner", id: "owner" } },
  } as unknown as HubConnection;
  const sources = [{
    hostId: "remote", hostName: "Remote", target: { connection, key: JSON.stringify(["remote-key", "owner"]), remote: true },
  }];
  const observe = vi.spyOn(teamworkRuntime, "observeSavedDetail")
    .mockResolvedValueOnce({ workflow: row, runs: [live] }).mockResolvedValue(undefined);
  function Badge() {
    return createElement("span", null, useMobileTeamworks(sources, true, false).rows[0]?.workflow.latestRun?.status);
  }
  try {
    await act(async () => { root.render(createElement(Badge)); });
    expect(container.textContent).toBe("completed");
    await act(async () => { notifyTeamworksChanged(); });
    expect(observe).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("completed");
    http.mockResolvedValue({ items: [{ ...row, latestRun: { ...old, cancellationAttempt: "retry" } }] });
    await act(async () => { notifyTeamworksChanged(); });
    expect(container.textContent).toBe("running");
  } finally {
    observe.mockRestore();
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});
