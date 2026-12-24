import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceProps } from "../src/HostApp.js";
import { HIDDEN_WORKSPACE_REFRESH_MS, RetainedWorkspace, workspaceUpdateIsUrgent } from "../src/RetainedWorkspace.js";

const connection = {} as WorkspaceProps["connection"], forget = async () => {};
const props = (shell: Record<string, unknown>) => ({ connection, forget, shell: shell as unknown as WorkspaceProps["shell"] });
let root: Root;
beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("window", dom.window); vi.stubGlobal("document", dom.document);
  root = createRoot(dom.document.getElementById("root") as unknown as HTMLElement);
  vi.useFakeTimers();
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("lets a hidden workspace wait only for displayed values and rebuilt callbacks", () => {
  const before = { active: false, unreadCount: 1, select: () => 1, adhdBlocked: false };
  const urgent = (after: Record<string, unknown>) => workspaceUpdateIsUrgent(props(before), props(after));
  expect(urgent({ ...before, unreadCount: 2, select: () => 2 })).toBe(false);
  expect(urgent({ ...before, active: true })).toBe(true);
  expect(urgent({ ...before, command: { serial: 1 } })).toBe(true);
  expect(urgent({ ...before, adhdBlocked: true })).toBe(true);
  expect(urgent({ active: false, unreadCount: 1, adhdBlocked: false })).toBe(true);
  // Anything this list does not know yet applies at once.
  expect(urgent({ ...before, somethingNew: 1 })).toBe(true);
  expect(workspaceUpdateIsUrgent(props(before), { ...props(before), connection: {} as WorkspaceProps["connection"] })).toBe(true);
});

it("draws the visible workspace every time, a hidden one once per interval, and current values before showing it", async () => {
  const drawn: unknown[] = [];
  const Workspace = ({ shell }: WorkspaceProps) => { drawn.push(shell!.unreadCount); return null; };
  const show = (shell: Record<string, unknown>) => act(async () => root.render(<RetainedWorkspace Workspace={Workspace} {...props(shell)}/>));

  await show({ active: true, unreadCount: 1 }); await show({ active: true, unreadCount: 2 });
  expect(drawn).toEqual([1, 2]);
  await show({ active: false, unreadCount: 2 });
  drawn.length = 0;
  for (let count = 3; count < 9; count++) await show({ active: false, unreadCount: count });
  expect(drawn).toEqual([]);
  await act(async () => { vi.advanceTimersByTime(HIDDEN_WORKSPACE_REFRESH_MS); });
  expect(drawn).toEqual([8]);
  // Nothing is scheduled while nothing is behind.
  await act(async () => { vi.advanceTimersByTime(HIDDEN_WORKSPACE_REFRESH_MS * 5); });
  expect(drawn).toEqual([8]);
  await show({ active: false, unreadCount: 9 }); await show({ active: true, unreadCount: 9 });
  expect(drawn).toEqual([8, 9]);
});
