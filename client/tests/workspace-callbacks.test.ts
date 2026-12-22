import { readFileSync } from "node:fs";
import ts from "typescript-api";
import { describe, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import { createCloseWorkspace, createFilePreviewOpener, createNativeContext, createOpenWorkbench, createRightModeSetter, createRowAnchor,
  createToggleWorkspace, createWorkbenchErrorReporter, createWorkspaceToolOpener, type CoveredMode, type RightMode } from "../src/workspace-callbacks.js";

/** Memoized functions written inside a component that is rebuilt on every
 * update. Each one keeps its whole render alive while it is memoized. */
function retainedScopes(source: string): string[] {
  const file = ts.createSourceFile("App.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), found: string[] = [];
  const isFunction = (node: ts.Node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node);
  const escapes = (root: ts.Node): boolean => {
    let result = false;
    const visit = (node: ts.Node) => {
      if (node !== root && isFunction(node)) {
        // A function handed to a call inside the factory (map, filter) is not
        // the memoized value. One that is returned or stored on it is.
        let parent = node.parent;
        while (parent !== root && !ts.isCallExpression(parent)) parent = parent.parent;
        if (parent === root) result = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
    return result;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const [value, deps] = node.arguments, hook = node.expression.text;
      const changes = !deps || !ts.isArrayLiteralExpression(deps) || deps.elements.length > 0;
      if (value && isFunction(value) && changes && (hook === "useCallback" || hook === "useMemo" && escapes(value)))
        found.push(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.parent.getText(file).slice(0, 70)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("render scope retention", () => {
  it("recognizes memoized functions that keep a render alive", () => {
    expect(retainedScopes("const a = useCallback(() => x, [x]);")).toHaveLength(1);
    expect(retainedScopes("const a = useMemo(() => () => x, [x]);")).toHaveLength(1);
    expect(retainedScopes("const a = useMemo(() => x ? { open: () => x } : undefined, [x]);")).toHaveLength(1);
    expect(retainedScopes("const a = useCallback(() => setX(1), []);")).toEqual([]);
    expect(retainedScopes("const a = useMemo(() => new Map(x.map(y => [y.id, y])), [x]);")).toEqual([]);
    expect(retainedScopes("const a = useMemo(() => createThing({ x }), [x]);")).toEqual([]);
  });
  it("keeps App.tsx free of them; create the function in workspace-callbacks.ts instead", () => {
    expect(retainedScopes(readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8"))).toEqual([]);
  });
});

const ref = <T,>(current: T) => ({ current });
const host = (userId = "owner") => ({ state: { user: { id: userId } }, isReadOnly: false }) as unknown as HubConnection;

describe("workspace functions", () => {
  it("prefers the steered reply over a background group for a row", () => {
    const anchor = createRowAnchor(new Map([["a", "steer"]]), new Map([["a", "group"], ["b", "group"]]));
    expect([anchor("a"), anchor("b"), anchor("c")]).toEqual(["steer", "group", "c"]);
  });
  it("writes the panel choice only to its own conversation", () => {
    let modes: ReadonlyMap<string, RightMode> = new Map([["other", "files"]]);
    const set = createRightModeSetter("mine", next => { modes = typeof next === "function" ? next(modes) : next; });
    set("workbench"); expect([...modes]).toEqual([["other", "files"], ["mine", "workbench"]]);
    const same = modes; set("workbench"); expect(modes).toBe(same);
    set("side"); expect([...modes]).toEqual([["other", "files"]]);
  });
  it("keeps a late workbench error in the conversation that asked for it", () => {
    const connection = host(), navigation = ref({ selected: "first", visible: true, connection }), setError = vi.fn();
    const report = createWorkbenchErrorReporter({ navigation, connection, selected: "first", userId: "owner", locale: "zh", setError });
    navigation.current = { selected: "second", visible: true, connection };
    report(new Error("workbench_unavailable")); expect(setError).not.toHaveBeenCalled();
    navigation.current = { selected: "first", visible: true, connection };
    report(new Error("workbench_unavailable")); expect(setError).toHaveBeenCalledOnce();
  });
  it("cancels a file preview when the user has moved to another conversation", async () => {
    const connection = host(), navigation = ref({ selected: "first", visible: true, connection }), reportError = vi.fn(), preview = vi.fn();
    const openWorkbench = vi.fn(async () => ({ openFilePreview: async (_file: unknown, check: () => void) => { check(); preview(); } }) as never);
    const open = createFilePreviewOpener({ navigation, connection, selected: "first", userId: "owner", openWorkbench, reportError });
    open({} as never); await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    navigation.current = { selected: "second", visible: true, connection };
    open({} as never); await new Promise(resolve => setTimeout(resolve, 0));
    expect(openWorkbench).toHaveBeenCalledOnce(); expect(preview).toHaveBeenCalledOnce(); expect(reportError).not.toHaveBeenCalled();
  });
  it("opens the workbench for the conversation it was created for", async () => {
    const calls: string[] = [], log = (name: string) => (value?: unknown) => { calls.push(value === undefined ? name : `${name}:${String(value)}`); };
    await createOpenWorkbench({ expandPane: log("expand"), setSidebar: log("sidebar"), setDetails: log("details"), closeSearch: log("search"),
      setRightMode: log("mode"), ensure: async home => { calls.push(`ensure:${String(home)}`); return {} as never; } })();
    expect(calls).toEqual(["expand", "sidebar:false", "details:false", "search", "mode:workbench", "ensure:false"]);
  });
  it("puts the rail in front of the open panel and shows that panel again", () => {
    const covers = ref(new Map<string, CoveredMode>()), setRightMode = vi.fn(), setOpen = vi.fn(), revokeDesign = vi.fn(), takesFocus = ref(false);
    const panels = { workbenchVisible: false, filesVisible: false, sideVisible: false, screenVisible: true, terminalVisible: false, pluginSideVisible: false };
    const close = (screenOpened: boolean) => createCloseWorkspace({ setOpen, covers, scope: "chat", rightMode: "workspace", screenOpened, filesEligible: true, terminalEligible: true, pluginEnabled: false, setRightMode });
    const toggle = createToggleWorkspace({ ...panels, workspaceVisible: false, closeWorkspace: close(true), details: false, setDetails: vi.fn(), revokeDesign, covers, scope: "chat", setRightMode, takesFocus, setOpen });
    toggle(); expect(covers.current.get("chat")).toBe("screen"); expect(setRightMode).toHaveBeenLastCalledWith("workspace");
    expect(takesFocus.current).toBe(true); expect(setOpen).toHaveBeenLastCalledWith(true); expect(revokeDesign).not.toHaveBeenCalled();
    close(true)(); expect(setRightMode).toHaveBeenLastCalledWith("screen"); expect(covers.current.size).toBe(0);
    toggle(); close(false)(); expect(setRightMode).toHaveBeenLastCalledWith("side");
  });
  it("offers the draft for native input until its send has cleared the composer", () => {
    const sent = { cleared: true, conversationId: "chat", version: 2, text: "sent" }, versions = new Map([["chat", 2]]), change = vi.fn();
    const deferred = ref(new Map()), sendBusy = ref(false), selected = ref("chat");
    const context = createNativeContext({ capability: undefined, editable: true, connection: host(), currentSelection: selected,
      state: ref({ draft: "typed", ready: true, archived: false, change }), directSend: ref(sent), draftVersions: ref(versions), sendBusy, deferred, composer: ref(null) });
    expect(context.draftText("chat")).toBe("sent"); versions.set("chat", 3); expect(context.draftText("chat")).toBe("typed"); expect(context.draftText("other")).toBeUndefined();
    const message = { id: "m", conversationId: "chat", blocks: [{ type: "text", text: "back" }] } as never;
    context.restore(message); expect(change).toHaveBeenCalledWith("back\n\ntyped");
    sendBusy.current = true; context.restore(message); expect(deferred.current.size).toBe(1); expect(change).toHaveBeenCalledOnce();
  });
  it("opens each workspace tool", () => {
    const calls: string[] = [], log = (name: string) => (value?: unknown) => { calls.push(`${name}:${String(value)}`); };
    const trigger = {} as HTMLButtonElement, resourcesReturnFocus = ref<HTMLElement | null>(null);
    const open = createWorkspaceToolOpener({ setSettingsFromMenu: log("menu"), setSettingsSection: log("section"), setSettings: log("settings"), setFileCenter: log("files"),
      setDetailBot: log("bot"), setCapabilities: log("capabilities"), setScheduledTasks: log("schedules"), setOperations: log("operations"), resourcesReturnFocus,
      workspaceTrigger: ref(trigger), setResourcesOpen: log("resources"), setArchives: log("archives"), openUsageOverview: () => calls.push("usage") });
    for (const tool of ["settings", "files", "capabilities", "schedules", "operations", "resources", "archives", "usage"] as const) open(tool);
    expect(calls).toEqual(["menu:false", "section:general", "settings:true", "files:true", "bot:undefined", "capabilities:true", "schedules:list", "operations:true", "resources:true", "archives:true", "usage"]);
    expect(resourcesReturnFocus.current).toBe(trigger);
  });
});
