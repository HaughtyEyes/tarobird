import type { TeamworkNode, TeamworkPendingApproval, TeamworkRun } from "../../../src/client-protocol/teamwork.js";
import { isActiveTeamworkRun, pendingTeamworkApproval } from "./run-attention.js";

const statusOrder = ["pending", "failed", "disconnected", "running", "completed", "idle"] as const;
export type TeamworkSidebarStatusKind = typeof statusOrder[number];
export type TeamworkSidebarStatus =
  | { kind: "pending"; node: TeamworkNode; approval: TeamworkPendingApproval; pendingCount: number }
  | { kind: Exclude<TeamworkSidebarStatusKind, "pending">; node?: TeamworkNode };

export function teamworkSidebarStatus(nodes: readonly TeamworkNode[], run: TeamworkRun | undefined): TeamworkSidebarStatus {
  if (!run || run.status === "idle" || run.status === "stopped") return { kind: "idle" };
  if (run.status === "completed") return { kind: "completed" };
  const failed = nodes.find(node => run.nodeStates[node.id]?.status === "failed");
  const disconnected = nodes.find(node => run.nodeStates[node.id]?.status === "disconnected");
  if (!isActiveTeamworkRun(run)) return { kind: "failed", node: failed ?? disconnected };

  const waiting = nodes.flatMap(node => {
    const state = run.nodeStates[node.id];
    // A disconnected branch cannot receive the owner's response until it reconnects.
    const approval = state?.status === "disconnected" ? undefined : pendingTeamworkApproval(state);
    return approval ? [{ node, approval }] : [];
  });
  const first = waiting[0];
  if (first) return { kind: "pending", ...first, pendingCount: waiting.length };
  if (failed) return { kind: "failed", node: failed };
  if (disconnected || Object.values(run.edgeStates).some(edge => edge.status === "disconnected")) {
    return { kind: "disconnected", node: disconnected };
  }
  const running = nodes.find(node => run.nodeStates[node.id]?.status === "running");
  return { kind: "running", node: running };
}

export function summarizeTeamworkSidebar(statuses: readonly TeamworkSidebarStatus[]) {
  const counts: Record<TeamworkSidebarStatusKind, number> = {
    pending: 0,
    failed: 0,
    disconnected: 0,
    running: 0,
    completed: 0,
    idle: 0,
  };
  for (const state of statuses) {
    counts[state.kind] += state.kind === "pending" ? state.pendingCount : 1;
  }
  return { kind: statusOrder.find(kind => counts[kind] > 0) ?? "idle", counts };
}
