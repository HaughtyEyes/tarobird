import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import type { BotCatalog } from "../../src/client-protocol/bots.js";
import type { HubConnection } from "../src/connection.js";
import { HubHttpError } from "../src/http-error.js";
import { setLocale } from "../src/i18n.js";
import { NewBot } from "../src/NewBot.js";

vi.mock("../src/CreationDialog.js", () => ({
  CreationDialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("zh");
});

it("waits for an online Hub to load the New Bot catalog and cancels obsolete reads", async () => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  setLocale("zh");
  const container = dom.document.getElementById("root")!;
  const root = createRoot(container);
  const catalog: BotCatalog = {
    engines: [{ id: "codex", available: true, defaultModel: "", defaultEffort: "", models: [{ id: "", efforts: [""] }] }],
  };
  const reads: { signal?: AbortSignal | null; resolve: (value: BotCatalog) => void }[] = [];
  const listeners = new Set<() => void>();
  let state: Pick<HubConnection["state"], "status" | "bots"> = { status: "offline", bots: [] };
  const http = vi.fn((_route: string, init?: RequestInit) => state.status === "online"
    ? new Promise<BotCatalog>(resolve => reads.push({ signal: init?.signal, resolve }))
    : Promise.reject(new HubHttpError(0, "offline")));
  const connection = {
    get state() { return state; },
    http,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as HubConnection;
  const changeStatus = (status: typeof state.status) => act(async () => {
    state = { ...state, status };
    for (const listener of listeners) listener();
  });

  try {
    await act(async () => root.render(<NewBot connection={connection} close={() => {}} chat={() => {}}/>));
    expect(http).not.toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")?.textContent).toContain("连接中断，恢复后会自动重新读取可用引擎。");

    await changeStatus("online");
    expect(http).toHaveBeenCalledOnce();
    expect(reads[0]?.signal?.aborted).toBe(false);
    await changeStatus("connecting");
    expect(reads[0]?.signal?.aborted).toBe(true);
    expect(http).toHaveBeenCalledOnce();

    // Even if an aborted transport resolves, its old response cannot settle the new read.
    await changeStatus("online");
    await act(async () => reads[0]!.resolve({ engines: [] }));
    expect(http).toHaveBeenCalledTimes(2);
    expect(container.querySelector("select[aria-label='引擎'] option")).toBeNull();
    await act(async () => reads[1]!.resolve(catalog));
    expect(container.querySelector("select[aria-label='引擎'] option")?.getAttribute("value")).toBe("codex");

    await act(async () => root.render(<NewBot key="reopened" connection={connection} close={() => {}} chat={() => {}}/>));
    expect(http).toHaveBeenCalledTimes(3);
    expect(reads[2]?.signal?.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(reads[2]?.signal?.aborted).toBe(true);
  } finally { await act(async () => root.unmount()); }
});
