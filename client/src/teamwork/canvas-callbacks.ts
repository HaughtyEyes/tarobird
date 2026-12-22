import type { RefObject } from "react";
import { TEAMWORK_STOPPED, type TeamworkEdge, type TeamworkNode, type TeamworkNodeRuntimeStatus, type TeamworkRun, type TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { NODE_HEIGHT, NODE_WIDTH } from "./geometry.js";
import { pickNextWaitingNodeId, type TeamworkPendingCardState, type TeamworkWaitingNode } from "./inline-questions.js";
import { isParticipantRun } from "./participant.js";
import type { TeamworkCrossHostPermissionCheck } from "./permissions.js";
import type { TeamworkFrozenFocusSession } from "./TeamworkInlineQuestionsDrawer.js";

// Memoized Team work canvas functions that can be replaced independently of the
// others live here, outside the component; ../workspace-callbacks.ts explains
// why. Host updates, the eight-second permission check, moving a node, zooming
// and saving each replace a different set. Functions nobody compares or
// subscribes to are plain functions instead.

/** Runs an action now, or after the owner has settled the unsaved changes. */
export const createUnsavedGuard = (dirty: boolean, ask: (pending: { run: () => void }) => void) => (action: () => void) => {
  if (dirty) ask({ run: action });
  else action();
};

/** Moves the canvas so a waiting node stays visible above its question card. */
export const createFocusWaitingNode = ({ phoneView, focusPhoneNode, configRef, stageRef, focusCardWrapRef, commandBarRef, setViewport, zoom: currentZoom }: {
  phoneView: boolean; focusPhoneNode: (nodeId: string) => void; configRef: RefObject<TeamworkWorkflowConfig>; stageRef: RefObject<HTMLElement | null>;
  focusCardWrapRef: RefObject<HTMLElement | null>; commandBarRef: RefObject<HTMLElement | null>; setViewport: (viewport: { x: number; y: number; zoom: number }) => void; zoom: number;
}) => (nodeId: string) => {
  if (phoneView) return focusPhoneNode(nodeId);
  const allNodes = configRef.current.nodes;
  const node = allNodes.find(item => item.id === nodeId);
  const stageRect = stageRef.current?.getBoundingClientRect();
  if (!node || !stageRect || stageRect.width < 200 || stageRect.height < 180) return;
  const isNarrow = stageRect.width <= 760;
  const cardHeight = focusCardWrapRef.current?.offsetHeight ?? (isNarrow ? Math.min(stageRect.height * 0.58, 460) : 284);
  const cmdHeight = isNarrow ? 0 : (commandBarRef.current?.offsetHeight ?? 88) + 38;
  const bottomOcclusion = isNarrow
    ? Math.min(stageRect.height * 0.62, Math.max(cardHeight, 340))
    : cardHeight + cmdHeight;
  const topSafe = isNarrow ? 54 : 52;
  const visibleTopHeight = Math.max(150, stageRect.height - bottomOcclusion);
  const usableBandHeight = Math.max(110, visibleTopHeight - topSafe);

  if (!isNarrow && allNodes.length > 0 && allNodes.length <= 6) {
    const minX = Math.min(...allNodes.map(n => n.x)) - 44;
    const minY = Math.min(...allNodes.map(n => n.y)) - 14;
    const maxX = Math.max(...allNodes.map(n => n.x + NODE_WIDTH)) + 44;
    const maxY = Math.max(...allNodes.map(n => n.y + NODE_HEIGHT + 56)) + 14;
    const bw = Math.max(260, maxX - minX);
    const bh = Math.max(160, maxY - minY);
    const fitZoom = Math.min(0.96, Math.min(stageRect.width / bw, usableBandHeight / bh));
    if (fitZoom >= 0.62) {
      const zoom = Number(fitZoom.toFixed(2));
      const x = Math.round((stageRect.width - bw * zoom) / 2 - minX * zoom);
      const y = Math.round(topSafe + (usableBandHeight - bh * zoom) / 2 - minY * zoom);
      setViewport({ x, y, zoom });
      return;
    }
  }

  const zoom = isNarrow
    ? Number(Math.min(0.84, Math.max(0.68, stageRect.width / (NODE_WIDTH * 1.44))).toFixed(2))
    : currentZoom;
  setViewport({
    zoom,
    x: Math.round(stageRect.width / 2 - (node.x + NODE_WIDTH / 2) * zoom),
    y: Math.round(topSafe + usableBandHeight / 2 - (node.y + NODE_HEIGHT / 2) * zoom),
  });
};

/** Opens the question card of a node, or of the next one that waits. */
export const createWaitingNodeOpener = ({ waitingNodes, cardStates, focusedNodeId, focusNode, setSelectedEdgeId, setSelectedNodeId, setTransitionNotice, setFrozenFocusSession,
  setCollapsedByUser, setPanelOpen, setPaletteOpen, setFocusedNodeId }: {
  waitingNodes: readonly TeamworkWaitingNode[]; cardStates: Readonly<Record<string, TeamworkPendingCardState>>; focusedNodeId: string | undefined; focusNode: (nodeId: string) => void;
  setSelectedEdgeId: (id: string | undefined) => void; setSelectedNodeId: (id: string | undefined) => void; setTransitionNotice: (notice: string) => void;
  setFrozenFocusSession: (session: TeamworkFrozenFocusSession | undefined) => void; setCollapsedByUser: (collapsed: boolean) => void; setPanelOpen: (open: boolean) => void;
  setPaletteOpen: (open: boolean) => void; setFocusedNodeId: (id: string) => void;
}) => (nodeId?: string) => {
  const targetId = nodeId ?? pickNextWaitingNodeId(waitingNodes, cardStates, focusedNodeId) ?? waitingNodes[0]?.node.id;
  setSelectedEdgeId(undefined);
  setSelectedNodeId(undefined);
  setTransitionNotice("");
  setFrozenFocusSession(undefined);
  setCollapsedByUser(false);
  setPanelOpen(true);
  if (typeof window !== "undefined" && window.innerWidth <= 760) setPaletteOpen(false);
  if (targetId) {
    setFocusedNodeId(targetId);
    // Reframe after the focus card mounts so the upper canvas band stays completely unobstructed.
    window.requestAnimationFrame(() => {
      focusNode(targetId);
      window.requestAnimationFrame(() => focusNode(targetId));
    });
  }
};

export type NodeDisplayStatus = TeamworkNodeRuntimeStatus | "stopped" | "not_started";

export function nodeSnapshotStatus(run: TeamworkRun | undefined, nodeId: string): NodeDisplayStatus | undefined {
  const node = run?.nodeStates[nodeId];
  if (run?.status === "stopped" && node?.status === "idle") {
    return node.error === TEAMWORK_STOPPED ? "stopped" : "not_started";
  }
  return node?.status;
}

/** What a node shows: its place in the run, its connection, or a missing permission. */
export const createNodeStatus = ({ hosts, activeRun, edges, permissions }: {
  hosts: readonly AdhdHost[]; activeRun: TeamworkRun | undefined; edges: readonly TeamworkEdge[]; permissions: ReadonlyMap<string, TeamworkCrossHostPermissionCheck>;
}) => (node: TeamworkNode): NodeDisplayStatus => {
  const runState = nodeSnapshotStatus(activeRun, node.id);
  if (runState && (activeRun?.status === "stopped" || runState === "completed" || runState === "failed"
    || (activeRun && isParticipantRun(activeRun)))) return runState;
  const host = hosts.find(h => h.host.publicKey === node.hostPublicKey) ?? hosts.find(h => h.host.id === node.hostId);
  const online = !!host?.connection && !host.blocked && host.connection.state.status === "online";
  if (!online) return "disconnected";
  if (runState) return runState;
  const blocked = edges.some(e => e.toNodeId === node.id && permissions.get(e.id)?.status && permissions.get(e.id)!.status !== "allowed");
  return blocked ? "blocked" : "idle";
};
