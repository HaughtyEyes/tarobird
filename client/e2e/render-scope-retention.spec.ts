import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { createServer } from "./fixtures/vite.js";

test.use({ trace: "off", serviceWorkers: "block" });

type Scopes = { rendered: number; refs: WeakRef<object>[] };
/** Renders of Workspace so far, and how many of their scopes are still
 * reachable after a full collection. Only the current and previous renders,
 * plus the few that created a permanent callback, may stay. */
async function liveScopes(page: Page) {
  const inspector = await page.context().newCDPSession(page);
  // A WeakRef read in this turn keeps its target until the turn ends.
  for (let i = 0; i < 2; i++) { await inspector.send("HeapProfiler.collectGarbage"); await page.waitForTimeout(100); }
  const result = await page.evaluate(() => {
    const scopes = (window as unknown as { __workspaceScopes: Scopes }).__workspaceScopes;
    return { rendered: scopes.rendered, live: scopes.refs.filter(ref => ref.deref()).length };
  });
  const { nodes } = await inspector.send("Memory.getDOMCounters");
  await inspector.detach();
  return { ...result, nodes };
}

for (const width of [1360, 390]) test(`earlier renders of a chat are released at ${width}px`, async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium", "Collection and node counts use the Chromium inspector");
  test.setTimeout(120_000);
  await page.setViewportSize({ width, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "render-scope-"));
  const entry = "export function Workspace({ connection, forget, shell, pane }: WorkspaceProps) {";
  const server = await createServer({ server: { port: 0, host: "127.0.0.1" }, plugins: [{
    name: "render-scope-probe", enforce: "pre", transform(code, id) {
      if (!id.endsWith("/src/App.tsx")) return;
      if (!code.includes(entry)) throw new Error("Workspace entry not found");
      // The unused closure places the token in the scope shared by every
      // function of this render, so the token lives exactly as long as it.
      return code.replace(entry, `${entry} const __scope = {}; void (() => __scope); { const all = (window as any).__workspaceScopes ??= { rendered: 0, refs: [] }; all.rendered++; all.refs.push(new WeakRef(__scope)); }`);
    },
  }] });
  await server.listen(); const url = server.resolvedUrls!.local[0]!;
  const hub = await HubServer.start({ stateDir: root, origins: [new URL(url).origin] });
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Retention','fixture')");
    const chats = [];
    for (let chat = 0; chat < 4; chat++) {
      const created = await hub.store.createConversation("owner", ["bot"], `Retention ${chat}`, `retention-${chat}`); chats.push(created);
      for (let i = 0; i < 12; i++) await hub.store.publishBotMessage("bot", { conversationId: created.id, blocks: [{ type: "text", text: `**Row ${i}**\n\n- one\n- two\n\n\`code\`` }], status: "complete" });
    }
    await page.goto(url); await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page); await showDisconnectedBots(page);
    const visit = async (rounds: number) => { for (let i = 0; i < rounds; i++) await selectConversation(page, chats[i % chats.length]!.title); };
    await visit(8); const warm = await liveScopes(page);
    await visit(24); const switched = await liveScopes(page);

    const live = await hub.store.publishBotMessage("bot", { conversationId: chats[3]!.id, blocks: [{ type: "text", text: "Update 0" }], status: "streaming" });
    for (let i = 1; i <= 40; i++) {
      await hub.store.publishBotMessage("bot", { id: live.id, conversationId: chats[3]!.id, blocks: [{ type: "text", text: `Update ${i}` }], status: "streaming" });
      await expect(page.getByText(`Update ${i}`, { exact: true }).last()).toBeAttached();
    }
    const streamed = await liveScopes(page);
    const report = { width, warm, switched, streamed };
    console.log("Render scope retention", JSON.stringify(report));
    await info.attach("render-scope-retention", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
    expect(switched.rendered - warm.rendered).toBeGreaterThan(24); expect(streamed.rendered - switched.rendered).toBeGreaterThanOrEqual(40);
    // Unfixed scopes grow by one or two for every switch and update (80 and 160 here).
    expect(switched.live).toBeLessThanOrEqual(24); expect(streamed.live).toBeLessThanOrEqual(24);
    expect(switched.nodes - warm.nodes).toBeLessThan(1_000);
    expect(errors).toEqual([]);
  } finally { await server.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
