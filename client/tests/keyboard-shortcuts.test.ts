import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  KEYBOARD_SHORTCUTS_STORAGE_KEY,
  SCREEN_EMERGENCY_STOP_BINDING,
  SHORTCUT_DEFINITIONS,
  findGlobalFallbackConflict,
  findShortcutConflict,
  formatShortcut,
  getGlobalShortcutRuntimeState,
  getKeyboardShortcuts,
  matchesShortcut,
  normalizeShortcut,
  reloadKeyboardShortcutsFromStorage,
  resetAllKeyboardShortcuts,
  resetBootSyncForTests,
  resetKeyboardShortcut,
  retryGlobalShortcutRegistration,
  shortcutAriaKey,
  shortcutFromKeyboardEvent,
  supportsDesktopQuickShortcuts,
  syncDesktopGlobalShortcutsOnBoot,
  toDesktopAccelerator,
  updateKeyboardShortcut,
  validateShortcutBinding,
} from "../src/keyboard-shortcuts.js";

function installMemoryStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return storage;
}

function installDesktopShortcutWindow(platform: "darwin" | "win32" | "linux") {
  const invoke = vi.fn(async () => null);
  vi.stubGlobal("window", {
    tarobotDesktop: {
      version: 1,
      engine: "electron",
      platform,
      invoke,
      openSocket: vi.fn(),
      on: vi.fn(),
    },
  });
  return invoke;
}

describe("keyboard-shortcuts (#191)", () => {
  beforeEach(() => {
    installMemoryStorage();
    resetBootSyncForTests();
    if (typeof globalThis.window !== "undefined") {
      delete (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate;
    }
    reloadKeyboardShortcutsFromStorage();
  });

  afterEach(() => {
    resetBootSyncForTests();
    if (typeof globalThis.window !== "undefined") {
      delete (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate;
    }
    vi.unstubAllGlobals();
  });

  it.each(["darwin", "win32"] as const)("defines unique app-only quick shortcuts for %s (#1036)", platform => {
    installDesktopShortcutWindow(platform);
    const isMac = platform === "darwin";
    expect(supportsDesktopQuickShortcuts()).toBe(true);
    const definitions = SHORTCUT_DEFINITIONS.filter(def => def.desktopOnly);
    expect(definitions.map(({ id, defaultBinding, scope }) => [id, defaultBinding, scope])).toEqual([
      ["focus_sidebar_search", "Mod+K", "app"],
      ["new_conversation", "Mod+N", "app"],
      ["choose_model", "Mod+Shift+M", "app"],
      ["choose_host", "Mod+Shift+H", "app"],
      ["open_teamwork", "Mod+Shift+J", "app"],
    ]);
    for (const { id, defaultBinding } of definitions) {
      expect(validateShortcutBinding(defaultBinding, isMac)).toEqual({ ok: true, binding: defaultBinding });
      expect(findShortcutConflict(id, defaultBinding, DEFAULT_KEYBOARD_SHORTCUTS, isMac)).toBeNull();
    }
  });

  it("preserves Windows overrides for existing actions and disables only the occupied defaults (#1036)", async () => {
    const invoke = installDesktopShortcutWindow("win32");
    const legacyOverrides = {
      voice_message: "Ctrl+K",
      toggle_side: "Ctrl+N",
      search_conversation: "Ctrl+Shift+M",
      show_app: "Ctrl+Shift+H",
    };
    const stored = JSON.stringify(legacyOverrides);
    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, stored);

    expect(reloadKeyboardShortcutsFromStorage()).toEqual({
      voice_message: "Mod+K",
      toggle_side: "Mod+N",
      search_conversation: "Mod+Shift+M",
      show_app: "Mod+Shift+H",
      focus_sidebar_search: null,
      new_conversation: null,
      choose_model: null,
      choose_host: null,
      open_teamwork: "Mod+Shift+J",
    });
    expect(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)).toBe(stored);
    await syncDesktopGlobalShortcutsOnBoot();
    expect(invoke).toHaveBeenCalledWith("desktop_set_global_shortcut", {
      action: "show_app", accelerator: "CommandOrControl+Shift+H",
    });
    expect(getGlobalShortcutRuntimeState().activeBinding).toBe("Mod+Shift+H");
    const key = { key: "k", code: "KeyK", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, isComposing: false, keyCode: 75 };
    expect(matchesShortcut(key, getKeyboardShortcuts().voice_message, false)).toBe(true);
    expect(matchesShortcut(key, getKeyboardShortcuts().focus_sidebar_search, false)).toBe(false);

    expect(await updateKeyboardShortcut("focus_sidebar_search", "Ctrl+W", false)).toEqual({ ok: false, reason: "reserved" });
    expect(await updateKeyboardShortcut("focus_sidebar_search", "Ctrl+Shift+J", false))
      .toEqual({ ok: false, reason: "conflict", conflictWith: "open_teamwork" });
    expect((await updateKeyboardShortcut("focus_sidebar_search", "Alt+K", false)).ok).toBe(true);
    expect(await resetKeyboardShortcut("focus_sidebar_search"))
      .toEqual({ ok: false, reason: "conflict", conflictWith: "voice_message" });
    expect(reloadKeyboardShortcutsFromStorage().focus_sidebar_search).toBe("Alt+K");
    expect((await resetKeyboardShortcut("toggle_side")).ok).toBe(true);
    expect(getKeyboardShortcuts().new_conversation).toBe("Mod+N");
    expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!)).toEqual({
      voice_message: "Mod+K", search_conversation: "Mod+Shift+M", show_app: "Mod+Shift+H", focus_sidebar_search: "Alt+K",
    });

    expect(await resetAllKeyboardShortcuts()).toEqual({ ok: true, shortcuts: DEFAULT_KEYBOARD_SHORTCUTS });
    expect(reloadKeyboardShortcutsFromStorage()).toEqual(DEFAULT_KEYBOARD_SHORTCUTS);
    expect(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)).toBeNull();
  });

  it("preserves Mac custom bindings that use the same physical letter with different modifiers (#1036)", async () => {
    installDesktopShortcutWindow("darwin");
    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify({
      voice_message: "Ctrl+K",
      search_conversation: "Mod+Shift+J",
    }));

    expect(reloadKeyboardShortcutsFromStorage()).toMatchObject({
      voice_message: "Ctrl+K",
      search_conversation: "Mod+Shift+J",
      focus_sidebar_search: "Mod+K",
      open_teamwork: null,
    });
    expect(await updateKeyboardShortcut("show_app", "Mod+K"))
      .toEqual({ ok: false, reason: "conflict", conflictWith: "focus_sidebar_search" });
    expect((await resetKeyboardShortcut("search_conversation")).ok).toBe(true);
    expect(getKeyboardShortcuts().open_teamwork).toBe("Mod+Shift+J");
    expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!)).toEqual({ voice_message: "Ctrl+K" });
  });

  it.each(["darwin", "win32"] as const)("keeps Ctrl+Enter for composer sending on %s", async platform => {
    installDesktopShortcutWindow(platform);
    expect(await updateKeyboardShortcut("new_conversation", "Ctrl+Enter"))
      .toEqual({ ok: false, reason: "reserved" });
    expect(getKeyboardShortcuts().new_conversation).toBe("Mod+N");
    expect(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)).toBeNull();

    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify({ new_conversation: "Ctrl+Enter" }));
    expect(reloadKeyboardShortcutsFromStorage().new_conversation).toBe("Mod+N");

    const stored = JSON.stringify({ new_conversation: "Ctrl+Enter", choose_host: "Alt+H", voice_message: "Ctrl+Enter" });
    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, stored);
    expect(reloadKeyboardShortcutsFromStorage()).toMatchObject({
      new_conversation: "Mod+N",
      choose_host: "Alt+H",
      voice_message: platform === "darwin" ? "Ctrl+Enter" : "Mod+Enter",
    });
    expect(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)).toBe(stored);
  });

  it("allows existing shortcut actions on Linux and the browser to use the new desktop default keys (#1036)", async () => {
    installDesktopShortcutWindow("linux");
    expect(supportsDesktopQuickShortcuts()).toBe(false);
    expect((await updateKeyboardShortcut("toggle_side", "Mod+N")).ok).toBe(true);
    vi.stubGlobal("window", {});
    expect(supportsDesktopQuickShortcuts()).toBe(false);
    expect((await updateKeyboardShortcut("search_conversation", "Mod+K")).ok).toBe(true);
    expect(reloadKeyboardShortcutsFromStorage()).toMatchObject({
      toggle_side: "Mod+N", search_conversation: "Mod+K", new_conversation: null, focus_sidebar_search: null,
    });
  });

  it("reads shortcuts restored by desktop migration before registering the global shortcut once", async () => {
    expect(getKeyboardShortcuts()).toEqual(DEFAULT_KEYBOARD_SHORTCUTS);
    const calls: string[] = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        __tarobotGlobalShortcutUpdate: async (_action: string, accelerator: string) => {
          calls.push(accelerator);
          return { ok: true, registered: true, accelerator };
        },
      },
      configurable: true,
      writable: true,
    });
    const restored = { show_app: "Mod+Shift+U", toggle_side: "Alt+Shift+K" };
    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify(restored));

    await Promise.all([syncDesktopGlobalShortcutsOnBoot(), syncDesktopGlobalShortcutsOnBoot()]);

    expect(calls).toEqual(["CommandOrControl+Shift+U"]);
    expect(getKeyboardShortcuts()).toMatchObject(restored);
    expect(getGlobalShortcutRuntimeState()).toMatchObject({ status: "ok", activeBinding: restored.show_app });
    expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!)).toEqual(restored);
  });

  it("normalizes, formats, and converts shortcuts cleanly for macOS and Windows", () => {
    expect(DEFAULT_KEYBOARD_SHORTCUTS.voice_message).toBe("Alt+Shift+V");
    expect(normalizeShortcut("shift+commandorcontrol+v")).toBe("Mod+Shift+V");
    expect(normalizeShortcut("alt+f8")).toBe("Alt+F8");
    expect(normalizeShortcut("Option+Space")).toBe("Alt+Space");
    expect(formatShortcut("Alt+Shift+V", true)).toBe("Option + Shift + V");
    expect(formatShortcut("Alt+Shift+V", false)).toBe("Alt + Shift + V");
    expect(formatShortcut("Mod+Shift+T", true)).toBe("⌘ + Shift + T");
    expect(formatShortcut("Mod+Shift+T", false)).toBe("Ctrl + Shift + T");
    expect(shortcutAriaKey("Mod+Shift+V", true)).toBe("Meta+Shift+V");
    expect(shortcutAriaKey("Mod+Shift+V", false)).toBe("Control+Shift+V");
    expect(toDesktopAccelerator("Mod+Shift+T")).toBe("CommandOrControl+Shift+T");
    expect(toDesktopAccelerator("Ctrl+Alt+V")).toBe("Control+Alt+V");
  });

  it("enforces platform-aware reserved native edit shortcuts (including PasteAndMatchStyle) and emergency stop", () => {
    expect(validateShortcutBinding("a", true)).toEqual({ ok: false, reason: "modifier_required" });
    expect(validateShortcutBinding("Shift+A", true)).toEqual({ ok: false, reason: "modifier_required" });
    expect(validateShortcutBinding("Space", false)).toEqual({ ok: false, reason: "modifier_required" });
    expect(validateShortcutBinding("F8", false)).toEqual({ ok: true, binding: "F8" });
    expect(validateShortcutBinding("Mod+Q", true)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Mod+C", false)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Alt+F4", false)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding(SCREEN_EMERGENCY_STOP_BINDING, true)).toEqual({ ok: false, reason: "reserved" });

    // Windows/Linux: Ctrl+Shift+V is Chromium PasteAndMatchStyle -> reserved; Alt+Shift+V is valid.
    expect(validateShortcutBinding("Mod+Shift+V", false)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Ctrl+Shift+V", false)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Alt+Shift+V", false)).toEqual({ ok: true, binding: "Alt+Shift+V" });

    // macOS: Cmd+Option+Shift+V is PasteAndMatchStyle -> reserved; Cmd+Shift+V and Option+Shift+V are valid.
    expect(validateShortcutBinding("Mod+Alt+Shift+V", true)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Mod+Shift+V", true)).toEqual({ ok: true, binding: "Mod+Shift+V" });
    expect(validateShortcutBinding("Alt+Shift+V", true)).toEqual({ ok: true, binding: "Alt+Shift+V" });
  });

  it("captures events with strict platform modifier semantics and blocks IME/repeat/Escape", () => {
    expect(shortcutFromKeyboardEvent({ key: "Shift", code: "ShiftLeft", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 16 }, true))
      .toEqual({ kind: "ignore" });
    expect(shortcutFromKeyboardEvent({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: true, keyCode: 229 }, true))
      .toEqual({ kind: "ignore" });
    expect(shortcutFromKeyboardEvent({ key: "Escape", code: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 27 }, true))
      .toEqual({ kind: "cancel" });
    expect(shortcutFromKeyboardEvent({ key: "√", code: "KeyV", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, keyCode: 86 }, true))
      .toEqual({ kind: "ok", binding: "Alt+V" });
    expect(shortcutFromKeyboardEvent({ key: "m", code: "KeyM", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 77 }, false))
      .toEqual({ kind: "ok", binding: "Mod+Shift+M" });
    // Windows/Linux: Ctrl+Shift+V rejected as reserved native edit binding
    expect(shortcutFromKeyboardEvent({ key: "V", code: "KeyV", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, false))
      .toEqual({ kind: "invalid", reason: "reserved" });
    // Windows/Linux: Meta (Win key) rejected as reserved rather than silently treated as Ctrl
    expect(shortcutFromKeyboardEvent({ key: "m", code: "KeyM", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 77 }, false))
      .toEqual({ kind: "invalid", reason: "reserved" });
  });

  it("matches KeyboardEvents strictly per platform (Mac Control never triggers Mod; Windows Meta never triggers Mod)", () => {
    // macOS: Mod matches Command (metaKey) ONLY — Control (ctrlKey) MUST NOT match!
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", true)).toBe(true);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", true)).toBe(false);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Ctrl+Shift+V", true)).toBe(true);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Ctrl+Shift+V", true)).toBe(false);

    // Windows/Linux: Mod matches Control ONLY — Meta (Win key) MUST NOT match!
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", false)).toBe(true);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", false)).toBe(false);

    // Default Alt+Shift+V works on both macOS and Windows/Linux
    expect(matchesShortcut({ key: "◊", code: "KeyV", metaKey: false, ctrlKey: false, altKey: true, shiftKey: true, isComposing: false, keyCode: 86 }, "Alt+Shift+V", true)).toBe(true);
    expect(matchesShortcut({ key: "V", code: "KeyV", metaKey: false, ctrlKey: false, altKey: true, shiftKey: true, isComposing: false, keyCode: 86 }, "Alt+Shift+V", false)).toBe(true);

    // IME blocked
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: true, keyCode: 229 }, "Mod+Shift+V", true)).toBe(false);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 229 }, "Mod+Shift+V", true)).toBe(false);
  });

  it("detects platform-accurate conflicts, reconciles failed boot restores (saved and default), and serializes global updates", async () => {
    // On macOS, Ctrl+Shift+K is distinct from Cmd+Shift+K; on Windows/Linux they collide!
    expect(findShortcutConflict("voice_message", "Mod+Shift+K", DEFAULT_KEYBOARD_SHORTCUTS, true)).toBe("toggle_side");
    expect(findShortcutConflict("voice_message", "Ctrl+Shift+K", DEFAULT_KEYBOARD_SHORTCUTS, true)).toBeNull();
    expect(findShortcutConflict("voice_message", "Ctrl+Shift+K", DEFAULT_KEYBOARD_SHORTCUTS, false)).toBe("toggle_side");

    const conflict = await updateKeyboardShortcut("voice_message", "Mod+Shift+K", true);
    expect(conflict).toEqual({ ok: false, reason: "conflict", conflictWith: "toggle_side" });

    // 1. Boot restore failure with saved Mod+Shift+U while OS keeps default CommandOrControl+Shift+T:
    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify({ show_app: "Mod+Shift+U" }));
    reloadKeyboardShortcutsFromStorage();
    let allowU = false;
    const calls: Array<{ action: string; accelerator: string }> = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        addEventListener() {},
        __tarobotGlobalShortcutUpdate: async (action: string, accelerator: string) => {
          calls.push({ action, accelerator });
          if (accelerator === "CommandOrControl+Shift+U" && !allowU) {
            return { ok: false, registered: true, accelerator: "CommandOrControl+Shift+T" };
          }
          return { ok: true, registered: true, accelerator };
        },
      },
      configurable: true,
      writable: true,
    });

    await syncDesktopGlobalShortcutsOnBoot();
    expect(getGlobalShortcutRuntimeState()).toEqual({
      status: "failed",
      activeBinding: "Mod+Shift+T",
      failedBinding: "Mod+Shift+U",
    });

    // Re-selecting the same saved Mod+Shift+U must NOT short-circuit when registration previously failed!
    allowU = true;
    const retried = await retryGlobalShortcutRegistration();
    expect(retried.ok).toBe(true);
    expect(getGlobalShortcutRuntimeState()).toEqual({
      status: "ok",
      activeBinding: "Mod+Shift+U",
      failedBinding: null,
    });

    // 2. Boot restore failure when even the default shortcut cannot register: activeBinding is null!
    localStorage.clear();
    reloadKeyboardShortcutsFromStorage();
    resetBootSyncForTests();
    (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate = async () => ({
      ok: false,
      registered: false,
      accelerator: null,
    });
    await syncDesktopGlobalShortcutsOnBoot();
    expect(getGlobalShortcutRuntimeState()).toEqual({
      status: "failed",
      activeBinding: null,
      failedBinding: "Mod+Shift+T",
    });

    // 3. Serialized global shortcut updates guarantee second call cannot be overwritten by first slow ACK!
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
      order.push(`start:${accelerator}`);
      if (accelerator === "CommandOrControl+Shift+U") {
        await firstGate;
      }
      order.push(`done:${accelerator}`);
      return { ok: true, registered: true, accelerator };
    };

    const p1 = updateKeyboardShortcut("show_app", "Mod+Shift+U", true);
    const p2 = updateKeyboardShortcut("show_app", "Mod+Shift+I", true);
    // p2 does not even start until p1 finishes because mutations are serialized in FIFO order!
    await Promise.resolve();
    expect(order).toEqual(["start:CommandOrControl+Shift+U"]);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(order).toEqual([
      "start:CommandOrControl+Shift+U",
      "done:CommandOrControl+Shift+U",
      "start:CommandOrControl+Shift+I",
      "done:CommandOrControl+Shift+I",
    ]);
    expect(getKeyboardShortcuts().show_app).toBe("Mod+Shift+I");
    expect(getGlobalShortcutRuntimeState().activeBinding).toBe("Mod+Shift+I");
    expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!).show_app).toBe("Mod+Shift+I");

    // 3b. Slow pending boot restore failure MUST NOT be discarded when a conflicting edit is queued behind it!
    localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify({ show_app: "Mod+Shift+U" }));
    reloadKeyboardShortcutsFromStorage();
    resetBootSyncForTests();
    let releaseBoot!: () => void;
    const bootGate = new Promise<void>((resolve) => { releaseBoot = resolve; });
    (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
      if (accelerator === "CommandOrControl+Shift+U") {
        await bootGate;
        return { ok: false, registered: true, accelerator: "CommandOrControl+Shift+T" };
      }
      return { ok: true, registered: true, accelerator };
    };
    const bootPromise = syncDesktopGlobalShortcutsOnBoot();
    // While boot restore ack for saved U is still pending (and default T may remain active in OS),
    // assigning T to an in-app action MUST already be rejected as a conflict with show_app!
    const pendingFallbackConflict = await updateKeyboardShortcut("toggle_side", "Mod+Shift+T", true);
    expect(pendingFallbackConflict).toEqual({ ok: false, reason: "conflict", conflictWith: "show_app" });
    expect(getKeyboardShortcuts().toggle_side).toBe(DEFAULT_KEYBOARD_SHORTCUTS.toggle_side);
    // Queue a conflicting edit (Mod+Shift+K is used by side_chat) while boot restore is still pending:
    const conflictingQueued = updateKeyboardShortcut("show_app", "Mod+Shift+K", true);
    releaseBoot();
    await bootPromise;
    const conflictOutcome = await conflictingQueued;
    expect(conflictOutcome).toEqual({ ok: false, reason: "conflict", conflictWith: "toggle_side" });
    // Boot restore's real native failure state MUST be preserved (active=T, failed=U), NOT silently discarded!
    expect(getGlobalShortcutRuntimeState()).toEqual({
      status: "failed",
      activeBinding: "Mod+Shift+T",
      failedBinding: "Mod+Shift+U",
    });
    // While OS fallback binding T is actually active for show_app (even though saved is U),
    // assigning T to an in-app action MUST be rejected as a conflict with show_app!
    const fallbackConflict = await updateKeyboardShortcut("toggle_side", "Mod+Shift+T", true);
    expect(fallbackConflict).toEqual({ ok: false, reason: "conflict", conflictWith: "show_app" });
    expect(getKeyboardShortcuts().toggle_side).toBe(DEFAULT_KEYBOARD_SHORTCUTS.toggle_side);

    // 3c. In-app edit while global ack is pending MUST NOT be overwritten when global ack settles,
    //     and an in-app edit matching the in-flight global target is rejected as a conflict!
    let releaseGlobalU!: () => void;
    const globalUGate = new Promise<void>((resolve) => { releaseGlobalU = resolve; });
    (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
      if (accelerator === "CommandOrControl+Shift+U") {
        await globalUGate;
      }
      return { ok: true, registered: true, accelerator };
    };
    const pendingGlobalU = updateKeyboardShortcut("show_app", "Mod+Shift+U", true);
    await Promise.resolve();
    // Attempt to bind toggle_side to the same in-flight Mod+Shift+U -> must conflict!
    const inFlightConflict = await updateKeyboardShortcut("toggle_side", "Mod+Shift+U", true);
    expect(inFlightConflict).toEqual({ ok: false, reason: "conflict", conflictWith: "show_app" });
    // Bind toggle_side to a non-conflicting Mod+Shift+X while show_app=U is still pending:
    const inAppX = await updateKeyboardShortcut("toggle_side", "Mod+Shift+X", true);
    expect(inAppX.ok).toBe(true);
    expect(getKeyboardShortcuts().toggle_side).toBe("Mod+Shift+X");
    // Now release the pending global ack for U -> BOTH show_app=U and toggle_side=X MUST survive!
    releaseGlobalU();
    expect((await pendingGlobalU).ok).toBe(true);
    expect(getKeyboardShortcuts().show_app).toBe("Mod+Shift+U");
    expect(getKeyboardShortcuts().toggle_side).toBe("Mod+Shift+X");
    expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!)).toMatchObject({
      show_app: "Mod+Shift+U",
      toggle_side: "Mod+Shift+X",
    });

    // 4. Reset one & reset all
    const resetOne = await resetKeyboardShortcut("voice_message");
    expect(resetOne.ok).toBe(true);
    const resetAll = await resetAllKeyboardShortcuts();
    expect(resetAll.ok).toBe(true);
    expect(reloadKeyboardShortcutsFromStorage()).toEqual(DEFAULT_KEYBOARD_SHORTCUTS);
    expect(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)).toBeNull();
  });

  it.each(["local edit", "other window edit", "edit back to original", "edit that uses another default"] as const)(
    "preserves the %s during reset and resets compatible untouched fields",
    async source => {
      const inApp = { voice_message: "Alt+Shift+B", toggle_side: "Mod+Shift+Y", search_conversation: "Mod+Shift+J" };
      localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify({ ...inApp, show_app: "Mod+Shift+U" }));
      reloadKeyboardShortcutsFromStorage();
      let entered!: () => void;
      let release!: () => void;
      const nativeStarted = new Promise<void>(resolve => { entered = resolve; });
      const nativeAck = new Promise<void>(resolve => { release = resolve; });
      Object.defineProperty(globalThis, "window", {
        value: {
          __tarobotGlobalShortcutUpdate: async (_action: string, accelerator: string) => {
            entered();
            await nativeAck;
            return { ok: true, registered: true, accelerator };
          },
        },
        configurable: true,
        writable: true,
      });

      const resetting = resetAllKeyboardShortcuts();
      await nativeStarted;
      const expected = source === "edit back to original" ? inApp.toggle_side
        : source === "edit that uses another default" ? DEFAULT_KEYBOARD_SHORTCUTS.voice_message
        : "Mod+Shift+X";
      try {
        if (source === "other window edit") {
          // The renderer can receive the native reply before the storage event.
          localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify({
            ...inApp, show_app: "Mod+Shift+U", toggle_side: expected,
          }));
        } else {
          const binding = source === "edit back to original" ? "Mod+Shift+X" : expected;
          expect((await updateKeyboardShortcut("toggle_side", binding, true)).ok).toBe(true);
          if (source === "edit back to original") {
            expect((await updateKeyboardShortcut("toggle_side", expected, true)).ok).toBe(true);
          }
        }
      } finally {
        release();
      }
      const edited = { toggle_side: expected,
        ...(source === "edit that uses another default" ? { voice_message: inApp.voice_message } : {}),
      };
      const shortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS, ...edited };
      expect(await resetting).toEqual({ ok: true, shortcuts });
      expect(reloadKeyboardShortcutsFromStorage()).toEqual(shortcuts);
      expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!)).toEqual(edited);
      expect(getGlobalShortcutRuntimeState().activeBinding).toBe(DEFAULT_KEYBOARD_SHORTCUTS.show_app);
    },
  );

  it("detects runtime overlap when boot global fallback collides with a legally saved in-app shortcut (#191 R7)", () => {
    const saved = { ...DEFAULT_KEYBOARD_SHORTCUTS, show_app: "Mod+Shift+U", toggle_side: "Mod+Shift+T" };
    expect(findGlobalFallbackConflict(saved, { status: "failed", activeBinding: "Mod+Shift+T", failedBinding: "Mod+Shift+U" }, true)).toBe("toggle_side");
    expect(findGlobalFallbackConflict(saved, { status: "ok", activeBinding: "Mod+Shift+U", failedBinding: null }, true)).toBeNull();
    expect(findGlobalFallbackConflict(saved, { status: "failed", activeBinding: null, failedBinding: "Mod+Shift+U" }, true)).toBeNull();
    expect(findGlobalFallbackConflict({ ...saved, toggle_side: "Mod+Shift+K" }, { status: "failed", activeBinding: "Mod+Shift+T", failedBinding: "Mod+Shift+U" }, true)).toBeNull();
  });
});
