import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDesktopRail } from "../src/use-desktop-rail.js";

const key = "tarobird.desktopRailCollapsed";
let root: Root;
const values = new Map<string, string>();
const fallback = vi.fn();
function Surface({ modern = true, previous = false }) {
  const el = useRef<HTMLDivElement>(null);
  const { railCollapsed, setRailCollapsed } = useDesktopRail(el, modern, previous, fallback);
  return <div ref={el}><button onClick={e => setRailCollapsed(!railCollapsed, e)}>{railCollapsed ? "closed" : "open"}</button></div>;
}
const buttons = () => [...document.querySelectorAll("button")].map(b => b.textContent);
const click = () => act(async () => document.querySelector("button")!.click());

beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("localStorage", { getItem: (id: string) => values.get(id) ?? null, setItem: (id: string, value: string) => values.set(id, value) });
  root = createRoot(document.getElementById("root")!);
  values.clear();
  fallback.mockClear();
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

it("uses the legacy choice until an explicit toggle and keeps hidden surfaces in sync", async () => {
  await act(async () => root.render(<><Surface previous/><Surface previous/><Surface modern={false} previous/></>));
  expect(buttons()).toEqual(["closed", "closed", "open"]);
  expect(values.size).toBe(0);
  await click();
  expect(values.get(key)).toBe("0");
  expect(buttons()).toEqual(["open", "open", "open"]);
  await click();
  expect(values.get(key)).toBe("1");
  expect(buttons()).toEqual(["closed", "closed", "open"]);
  expect(fallback).not.toHaveBeenCalled();
  values.set(key, "0");
  await act(async () => { window.dispatchEvent(Object.assign(new window.Event("storage"), { key })); });
  expect(buttons()).toEqual(["open", "open", "open"]);
});

it("still toggles and requests preference persistence when local storage is unavailable", async () => {
  vi.stubGlobal("localStorage", undefined);
  await act(async () => root.render(<Surface/>));
  expect(buttons()).toEqual(["open"]);
  await click();
  expect(buttons()).toEqual(["closed"]);
  expect(fallback).toHaveBeenCalledWith(true);
  await click();
  expect(buttons()).toEqual(["open"]);
  expect(fallback).toHaveBeenLastCalledWith(false);
});
