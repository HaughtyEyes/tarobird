import path from "node:path";
import { expect, it, vi } from "vitest";
import { CAPABILITIES, SERVER_CAPABILITIES } from "../src/client-protocol/index.js";
import { cliUpdatesSchema } from "../src/client-protocol/cli-updates.js";
import type { EngineSettingsState, HostEngine } from "../src/client-protocol/engine-settings.js";
import { CliUpdateChecker, installedVersion, newerRelease, publishedVersion, releaseTarget } from "../src/hub/cli-updates.js";

it("only advertises the read on the Host, preserving older hello payloads", () => {
  expect(SERVER_CAPABILITIES).toContain("engines.updates.v1");
  expect(CAPABILITIES).not.toContain("engines.updates.v1");
});
it("recognizes --version output for each built-in CLI without scraping diagnostics", () => {
  const values: [HostEngine, string, string][] = [
    ["codex", "codex-cli 0.177.3", "0.177.3"], ["claude", "2.1.341 (Claude Code)", "2.1.341"],
    ["kimi", "2.10.0", "2.10.0"], ["antigravity", "1.5.30", "1.5.30"],
    ["pi", "1.10.0", "1.10.0"], ["deepseek", "0.2.2-rc.5", "0.2.2-rc.5"],
    ["omp", "omp/19.5.1", "19.5.1"], ["opencode", "opencode v2.5.1", "2.5.1"],
  ];
  for (const [engine, raw, expected] of values) expect(installedVersion(engine, raw)).toBe(expected);
  for (const raw of [null, "", "Please install 5.0.0", "node v12.34.56", "v1.1", "2026.12.01.1200", "3.0.1 private", "codex 0.1.0"]) {
    expect(installedVersion("claude", raw)).toBeUndefined();
  }
});
it("compares releases numerically including preview channels", () => {
  for (const [newer, older] of [["1.12.0", "1.9.7"], ["1.2.0", "1.2.0-rc.9"], ["0.2.2-rc.10", "0.2.2-rc.5"],
    ["1.2.0-beta.1", "1.2.0-alpha.98"], ["2.0.0-dev.1", "2.0.0-dev"], ["1.2.0-a", "1.2.0-9"]] as const) {
    expect(newerRelease(newer, older)).toBe(true);
    expect(newerRelease(older, newer)).toBe(false);
    expect(newerRelease(newer, newer)).toBe(false);
  }
});
it("uses fixed publishers and matches the platform and installation channel", () => {
  expect(releaseTarget("antigravity", "1.5.0", "", false, "win32", "x64")?.url).toMatch(/windows_amd64\.json$/);
  expect(releaseTarget("antigravity", "1.5.0", "", false, "darwin", "arm64")?.url).toMatch(/darwin_arm64\.json$/);
  expect(releaseTarget("antigravity", "1.5.0", "", false, "win32", "ia32")).toBeUndefined();
  expect(releaseTarget("claude", "2.1.2", "claude.cmd", true)?.url).toMatch(/%2fclaude-code\/stable$/);
  expect(releaseTarget("claude", "2.1.2", "claude.exe")?.url).toContain("downloads.claude.ai");
  expect(releaseTarget("claude", "2.1.2", "/Caskroom/claude-code/2.1.2/claude")?.url).toContain("cask/claude-code.json");
  expect(releaseTarget("opencode", "1.0.0", "")?.url).toContain("opencode-ai/latest");
  expect(releaseTarget("opencode", "2.1.0", "")?.url).toContain("@opencode%2fcli/latest");
  expect(releaseTarget("kimi", "1.8.2", "")).toBeUndefined();
});
it("accepts a single bounded version, never follow redirects or trust feed instructions", async () => {
  const target = releaseTarget("codex", "1.0.0", "local/private path")!;
  const signal = new AbortController().signal;
  const get = vi.fn(async () => Response.json({ version:"1.2.3", instructions:"not for clients" }));
  expect(await publishedVersion(target, signal, get)).toEqual("1.2.3");
  expect(get).toHaveBeenCalledWith("https://registry.npmjs.org/@openai%2fcodex/latest", expect.objectContaining({credentials:"omit",redirect:"error"}));
  for (const result of [new Response("redirect", { status: 302 }), Response.json({version:"1.2.3\nnotice"}),
    new Response("x".repeat(135_000)), Response.json({version:"1.2.3"}, {headers:{"content-length":"170000"}})]) {
    await expect(publishedVersion(target, signal, async () => result)).rejects.toThrow();
  }
  expect(await publishedVersion({ ...target, text:true }, signal, async () => new Response("1.2.3\n"))).toBe("1.2.3");
});
function fixture() {
  const row = (id: HostEngine, name: string | null) => ({ id, executable:name && path.join("fixture", name), available:!!name,
    command:id, override:null, source:"auto" as const });
  const state: EngineSettingsState = {revision:"v",receipt:null,platform:"win32",searchPaths:[],engines:[
    row("codex","codex.cmd"), row("pi","pi.exe"), row("kimi", null), row("omp","omp"), row("deepseek","unknown"),
  ]};
  return { status:()=>state,environment:()=>({}),refresh:vi.fn(async()=>{}) };
}
it("coalesces requests, skips missing or unknown launchers, isolates failed lookups and bounds retries", async () => {
  let time=1_000;
  const read=vi.fn(async (file:string)=>file.endsWith("omp")?"2.0.0":"1.0.0");
  const feed=vi.fn(async ({url}:{url:string})=>{if(url.includes("earendil"))throw new Error("offline");return "1.1.0";});
  const c=new CliUpdateChecker(fixture(),read,feed,()=>time);
  const first=c.check();
  expect(c.check()).toBe(first);
  const result=await first;
  expect(result).toEqual({checkedAt:time, updates:[{engine:"codex",installed:"1.0.0",latest:"1.1.0"}],unavailable:["deepseek","pi"]});
  expect(JSON.stringify(result)).not.toContain("fixture");
  expect(read).toHaveBeenCalledTimes(3);expect(feed).toHaveBeenCalledTimes(3);
  time+=1000;await c.check();expect(read).toHaveBeenCalledTimes(3);
  await c.check(true);await c.check(true);expect(read).toHaveBeenCalledTimes(6);
  time+=11*60_000;await c.check();expect(read).toHaveBeenCalledTimes(9);
  await c.close();
});
it("removes an update after upgrade and never passes extra fields to the renderer", async () => {
  const discovery=fixture();discovery.status().engines.splice(1);
  let current="1.0.0",now=1;
  const read=vi.fn(async()=>current);
  const c=new CliUpdateChecker(discovery,read,async()=>"1.1.0",()=>now);
  const before=await c.check();
  expect(before.updates).toHaveLength(1);
  expect(cliUpdatesSchema.safeParse({...before, path:"private"}).success).toBe(false);
  now+=3*60*60_000;await c.check();expect(read).toHaveBeenCalledTimes(1);
  current="1.1.0";expect((await c.check(true)).updates).toEqual([]);
  await c.close();
});
it("stops outstanding version probes on Host shutdown", async()=>{
  let ready!:()=>void;
  const started=new Promise<void>(resolve=>{ready=resolve});
  const c=new CliUpdateChecker(fixture(),async (_file,_env,_run,options)=>new Promise<null>(resolve=>{
    options!.signal!.addEventListener("abort",()=>resolve(null),{once:true});ready();
  }));
  const result=c.check();await started;
  const stopped=expect(result).rejects.toThrow();
  await c.close();await stopped;
  expect(()=>c.check()).toThrow();
});

it("checks standard PowerShell entry points on Windows only and skips unrelated scripts", async () => {
  const discovery = fixture(), state = discovery.status();
  const base = state.engines[0]!;
  state.engines = [
    { ...base, id: "codex", executable: path.join("fixture", "Codex.PS1") },
    { ...base, id: "claude", executable: path.join("fixture", "claude-local.ps1") },
  ];
  const probe = vi.fn(async () => "codex-cli 1.0.0");
  const checker = new CliUpdateChecker(discovery, probe, async () => "1.1.0");
  expect(await checker.check()).toMatchObject({
    updates: [{ engine: "codex", installed: "1.0.0", latest: "1.1.0" }], unavailable: ["claude"],
  });
  expect(probe).toHaveBeenCalledTimes(1);
  await checker.invalidate();
  state.platform = "darwin";
  expect((await checker.check()).updates).toEqual([]);
  expect(probe).toHaveBeenCalledTimes(1);
  await checker.close();
});

it("uses the npm release channel for Windows Claude PowerShell launchers", () => {
  for (const stable of [true, false]) {
    const target = (file: string) => releaseTarget("claude", "2.1.2", file, stable, "win32");
    expect(target("Claude.PS1")).toEqual(target("claude.cmd"));
    expect(target("claude.ps1")?.url).toMatch(stable ? /claude-code\/stable$/ : /claude-code\/latest$/);
    expect(target("claude.exe")?.text).toBe(true);
  }
});
