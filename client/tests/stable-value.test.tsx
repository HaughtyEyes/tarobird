import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useStableActions, useStableValue } from "../src/stable-value.js";

let root: Root;
beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("window", dom.window); vi.stubGlobal("document", dom.document);
  root = createRoot(dom.document.getElementById("root") as unknown as HTMLElement);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

it("keeps a context value until a plain field changes, and always calls the latest function", async () => {
  type Value = { open: () => string; count: number; ids: string[]; extra?: string } | undefined;
  let kept: Value;
  function Probe({ value }: { value: Value }) { kept = useStableValue(value); return null; }
  const show = (value: Value) => act(async () => root.render(<Probe value={value}/>));

  await show({ open: () => "first", count: 1, ids: ["a"] });
  const first = kept!, open = first.open;
  await show({ open: () => "second", count: 1, ids: ["a"] });
  expect(kept).toBe(first); expect(open()).toBe("second");

  await show({ open: () => "third", count: 1, ids: ["a", "b"] });
  expect(kept).not.toBe(first); expect(kept!.ids).toEqual(["a", "b"]); expect(kept!.open()).toBe("third");
  const second = kept;
  await show({ open: () => "fourth", count: 1, ids: ["a", "b"], extra: "shown" });
  expect(kept).not.toBe(second); expect(kept!.extra).toBe("shown");
  await show(undefined);
  expect(kept).toBeUndefined();
  // A handler that outlives its value does nothing instead of running an old render.
  expect(open()).toBeUndefined();
});

it("gives event handlers one identity that runs the latest render", async () => {
  const seen: { press: () => number }[] = [];
  function Probe({ value }: { value: number }) { seen.push(useStableActions({ press: () => value })); return null; }
  await act(async () => root.render(<Probe value={1}/>)); await act(async () => root.render(<Probe value={2}/>));
  expect(new Set(seen).size).toBe(1); expect(seen[0]!.press()).toBe(2);
});
