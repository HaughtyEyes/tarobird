import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { OperationsPanel } from "../src/OperationsPanel.js";
import type { HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";

// React detects input support when react-dom/client first loads.
vi.hoisted(() => {
  const document = { createElement: () => ({ style: {} }), oninput: null };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

vi.mock("../src/Avatar.js", () => ({ AvatarEditor: () => null }));

it("keeps the result of a phone Bot action visible when search hides that Bot", async () => {
  const { document, window } = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", window.HTMLElement);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  setLocale("zh");

  let finish!: (value: { text: string }) => void;
  const pending = new Promise<{ text: string }>(resolve => { finish = resolve; });
  const http = vi.fn((url: string) => {
    if (url === "/api/bots/alpha/service-status") return pending;
    if (url !== "/api/ops") throw new Error(`Unexpected endpoint ${url}`);
    return Promise.resolve({
      hub: { uptimeSeconds: 60, memoryBytes: 1024, clients: 1 },
      instances: [{ id: "alpha", name: "Alpha", online: 1 }, { id: "beta", name: "Beta", online: 1 }],
    });
  });
  const connection = { http, state: {} } as unknown as HubConnection;
  const container = document.querySelector("main")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OperationsPanel connection={connection} close={() => {}}/>));
    const alpha = container.querySelector(".operation-bot")!;
    await act(async () => alpha.querySelector<HTMLButtonElement>(".op-toggle")!.click());
    await act(async () => [...alpha.querySelectorAll("button")].find(button => button.textContent === "服务详情")!.click());
    expect(http).toHaveBeenCalledWith("/api/bots/alpha/service-status");
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="搜索 Bot 名称或模型"]')!.click());
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
      if (setter) setter.call(input, "Beta");
      else input.value = "Beta";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(alpha.hasAttribute("hidden")).toBe(true);
    await act(async () => finish({ text: "Alpha service details" }));
    const result = container.querySelector(".operation-log")!;
    expect(result.textContent).toBe("Alpha service details");
    expect(result.closest("[hidden]")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="取消"]')!.click());
    expect(alpha.querySelector(".operation-log")?.textContent).toBe("Alpha service details");
    expect(container.querySelectorAll(".operation-log")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
