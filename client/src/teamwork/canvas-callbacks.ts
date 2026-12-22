import type { RefObject } from "react";
import type { TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import { NODE_HEIGHT, NODE_WIDTH } from "./geometry.js";

// Memoized Team work canvas functions that change on their own schedule live
// here, outside the component; ../workspace-callbacks.ts explains why.
// Functions nobody compares or subscribes to are plain functions instead.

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
