import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import type { ManagedWorkspace, WorkspaceProps } from "./HostApp.js";

/** How long a hidden Host may show an older list, count or callback. */
export const HIDDEN_WORKSPACE_REFRESH_MS = 1000;

/** Values HostApp builds again on every render, or that change with every
 * message. A hidden workspace only displays them. Anything not listed here
 * (visibility, commands, locks, preferences, connection) applies at once. */
const presentation = new Set<keyof ManagedWorkspace>([
  "directory", "teamworkDirectory", "projects", "mobileTeamwork", "networkNotice", "controls",
  "unreadCount", "pendingCount", "workingCount", "usageOverviewHosts", "hostSwitch", "hostFilterOptions",
  "shareHosts", "resourceHosts", "activeConversation",
]);

/** Whether a hidden workspace must not wait for its next refresh. */
export function workspaceUpdateIsUrgent(previous: WorkspaceProps, next: WorkspaceProps): boolean {
  if (previous.connection !== next.connection || previous.pane !== next.pane) return true;
  const before = previous.shell, after = next.shell;
  if (before === after) return false;
  if (!before || !after) return true;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof ManagedWorkspace>) {
    const from = before[key], to = after[key];
    if (Object.is(from, to)) continue;
    // A view that appears or disappears is a state change, not a refresh.
    if ((from === undefined) !== (to === undefined) && key !== "directory") return true;
    if (typeof from === "function" && typeof to === "function" || presentation.has(key)) continue;
    return true;
  }
  return false;
}

/** Every visited Host keeps its workspace mounted, so a message on any Host
 * used to draw the sidebar, header and composer of all of them. The visible
 * workspace still follows every render. A hidden one follows state changes at
 * once and catches up on the rest about once a second, in the background; it
 * always has the current values before it is shown. */
export function RetainedWorkspace({ Workspace, ...props }: WorkspaceProps & { Workspace: ComponentType<WorkspaceProps> }) {
  const [refresh, setRefresh] = useState(0);
  const applied = useRef({ props: props as WorkspaceProps, refresh });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const current = props.shell?.active !== false || refresh !== applied.current.refresh || workspaceUpdateIsUrgent(applied.current.props, props)
    ? { props: props as WorkspaceProps, refresh } : applied.current;
  useLayoutEffect(() => { applied.current = current; });
  const behind = current.props.shell !== props.shell;
  useEffect(() => {
    if (!behind || timer.current !== undefined) return;
    timer.current = setTimeout(() => { timer.current = undefined; startTransition(() => setRefresh(value => value + 1)); }, HIDDEN_WORKSPACE_REFRESH_MS);
  });
  useEffect(() => () => { clearTimeout(timer.current); timer.current = undefined; }, []);
  return useMemo(() => <Workspace {...current.props}/>, [Workspace, current]);
}
