import { expect, type Page } from "@playwright/test";
import ts from "typescript-api";
import type { Plugin } from "vite";

type Scopes = { rendered: Record<string, number>; refs: Record<string, WeakRef<object>[]>; hold: boolean; held: (() => unknown)[] };
export type ScopeSample = { rendered: number; live: number; nodes: number };
const scopesOf = "((window as any).__renderScopes ??= { rendered: {}, refs: {}, hold: false, held: [] })";

/** Marks every render of the named components, so a test can count how many of
 * those renders are still reachable. `components` maps a source path to a name. */
export function renderScopeProbe(components: Record<string, string>): Plugin {
  return { name: "render-scope-probe", enforce: "pre", transform(code, id) {
    const file = Object.keys(components).find(path => id.endsWith(path));
    if (!file) return;
    const name = components[file]!, source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const component = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!component?.body) throw new Error(`${name} not found in ${file}`);
    const at = component.body.getStart(source) + 1, key = JSON.stringify(name);
    // The unused closure places the token in the scope shared by every function
    // of this render, so the token lives exactly as long as that scope. The held
    // function never names the token: it can only keep it through that scope.
    return `${code.slice(0, at)} const __scope = {}, __neighbour = {}; void (() => __scope); { const all = ${scopesOf}; all.rendered[${key}] = (all.rendered[${key}] ?? 0) + 1; (all.refs[${key}] ??= []).push(new WeakRef(__scope)); if (all.hold) all.held.push(() => __neighbour); }${code.slice(at)}`;
  } };
}

/** Renders of a component so far, and how many are still reachable after a full collection. */
export async function sampleScopes(page: Page, name: string): Promise<ScopeSample> {
  const inspector = await page.context().newCDPSession(page);
  // A WeakRef read in this turn keeps its target until the turn ends.
  for (let i = 0; i < 2; i++) { await inspector.send("HeapProfiler.collectGarbage"); await page.waitForTimeout(100); }
  const result = await page.evaluate(name => {
    const scopes = (window as unknown as { __renderScopes: Scopes }).__renderScopes;
    return { rendered: scopes.rendered[name] ?? 0, live: (scopes.refs[name] ?? []).filter(ref => ref.deref()).length };
  }, name);
  const { nodes } = await inspector.send("Memory.getDOMCounters");
  await inspector.detach();
  return { ...result, nodes };
}

/** Proves the probe can see a leak: functions kept from different renders must
 * keep those renders reachable, and dropping them must release them again. */
export async function expectProbeSeesRetention(page: Page, name: string, update: () => Promise<void>, limit: number) {
  const hold = (value: boolean) => page.evaluate(value => {
    const scopes = (window as unknown as { __renderScopes: Scopes }).__renderScopes;
    scopes.hold = value; if (!value) scopes.held.length = 0;
  }, value);
  await hold(true); await update();
  const kept = await page.evaluate(() => (window as unknown as { __renderScopes: Scopes }).__renderScopes.held.length), held = await sampleScopes(page, name);
  expect(kept).toBeGreaterThan(limit);
  expect(held.live).toBeGreaterThanOrEqual(kept);
  await hold(false); await update(); const released = await sampleScopes(page, name);
  expect(released.live).toBeLessThanOrEqual(limit);
}
