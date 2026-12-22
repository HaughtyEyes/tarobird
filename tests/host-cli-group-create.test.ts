import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { GROUP_WORKSPACES_CAPABILITY } from "../src/client-protocol/group-workspaces.js";
import { SAVED_WORKSPACES_CAPABILITY } from "../src/client-protocol/saved-workspaces.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HOST_CLI_HELP, runHostCli } from "../src/host-cli/cli.js";
import { runGroupCreateCommand } from "../src/host-cli/group-create.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { removeTempRoot } from "./helpers/temp-files.js";

it("sends nothing to an older Host that would drop folders, and still creates what it supports", async () => {
  const request = vi.fn(async () => ({ id: "g", type: "group", title: "G", ownerId: "owner", botIds: ["a"], archived: false, createdAt: 1, sessionId: null }));
  const old = { request, ready: { serverCapabilities: [SAVED_WORKSPACES_CAPABILITY] } } as never;
  const run = (client: never, workspaces: string[], bots = ["a"], title: string | undefined = "G") => runGroupCreateCommand(client, { bots, workspaces, title });
  await expect(run(old, ["/tmp/web", "/tmp/api"])).rejects.toThrow("update the Host");
  await expect(run({ request, ready: { serverCapabilities: [] } } as never, ["/tmp/web"])).rejects.toThrow("update the Host");
  await expect(run(old, [], [])).rejects.toThrow("--bot"); await expect(run(old, [], ["a"], " ")).rejects.toThrow("--title"); await expect(run(old, [" "])).rejects.toThrow("--workspace");
  await expect(run({ request, ready: { serverCapabilities: [SAVED_WORKSPACES_CAPABILITY, GROUP_WORKSPACES_CAPABILITY] } } as never, Array.from({ length: 9 }, (_, index) => `/tmp/${index}`))).rejects.toThrow("at most 8");
  expect(request).not.toHaveBeenCalled();
  await run(old, ["/tmp/web", "/tmp/web/"]).catch(() => undefined);
  expect(request).toHaveBeenCalledWith("/api/conversations", "POST", expect.objectContaining({ conversationType: "group", workspacePath: path.resolve("/tmp/web") }));
  expect(request.mock.calls[0]).not.toContainEqual(expect.objectContaining({ extraWorkspacePaths: expect.anything() }));
});

it("creates one group with repeated --bot and --workspace, retries safely and names the item at fault", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "group-create-cli-")); await initializeHost(root, "Fixture");
  const web = path.join(root, "projects", "web"), api = path.join(root, "projects", "api, v2");
  await mkdir(web, { recursive: true }); await mkdir(api, { recursive: true }); await writeFile(path.join(api, "README.md"), "api");
  const hub = await HubServer.start({ stateDir: root });
  let control: (() => Promise<void>) | undefined, client: LocalHostClient | undefined;
  const log = vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [id, engine] of [["claude", "claude"], ["codex", "codex"], ["deep", "deepseek"]]) await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)", [id, id, id, engine]);
    control = await startHubControl(root, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
    client = await LocalHostClient.connect(root, { enroll: true });
    const cli = async (...args: string[]) => { await runHostCli(["groups", ...args, "--state-dir", root, "--json"]); return JSON.parse(log.mock.calls.at(-1)![0] as string); };
    const count = async () => (await hub.store.db.get<{ n: number }>("SELECT count(*) AS n FROM conversations"))!.n;
    const args = ["create", "--title", "Two projects", "--bot", "claude", "--bot", "codex", "--workspace", web, "--workspace", api, "--request-id", "once"];
    const created = await cli(...args);
    expect(created).toMatchObject({ type: "group", botIds: ["claude", "codex"], workspacePath: web, extraWorkspacePaths: [api] });
    expect((await cli(...args)).id).toBe(created.id);
    expect(await count()).toBe(1);
    const fails = (...extra: string[]) => cli("create", "--title", "X", ...extra);
    await expect(fails("--bot", "claude", "--workspace", web, "--workspace", path.join(root, "gone"))).rejects.toThrow(`workspace_unavailable: ${path.join(root, "gone")}：找不到`);
    await expect(fails("--bot", "claude", "--bot", "deep", "--workspace", web, "--workspace", api)).rejects.toThrow(/group_workspaces_engine_unsupported: .*deep \(deep, deepseek\)/u);
    await expect(fails("--bot", "claude", "--member", "x")).rejects.toThrow("--member");
    await expect(cli("show", created.id, "--workspace", web)).rejects.toThrow("--workspace");
    expect(await count()).toBe(1);
    expect(HOST_CLI_HELP).toContain("groups create --title");
  } finally { client?.close(); await control?.(); await hub.close(); vi.restoreAllMocks(); await removeTempRoot(root); }
});
