import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectIssueSchema, projectPullSchema, projectRepositorySchema, PROJECT_WORK_LIMIT, repositoryNameSchema, type ProjectPull, type ProjectRepositories, type ProjectRepository, type ProjectWork } from "../client-protocol/projects.js";
import { HubError } from "./store.js";

const PAGE = 100, PAGES = 10, DEADLINE_MS = 30_000, OUTPUT_BYTES = 1024 * 1024;
/** Several devices ask for the same lists; GitHub is asked once in a while. While it is
 * still working out whether something can be merged, the next look comes sooner. */
const WORK_MS = 45_000, WORK_CHECKING_MS = 3_000, WORK_CACHE = 200;

const time = (value: unknown): number => { const at = typeof value === "string" ? Date.parse(value) : 0; return Number.isFinite(at) && at > 0 ? at : 0; };
function pullState(row: { isDraft?: unknown; mergeable?: unknown; mergeStateStatus?: unknown }): ProjectPull["state"] {
  if (row.mergeable === "CONFLICTING" || row.mergeStateStatus === "DIRTY") return "conflict";
  if (row.isDraft === true) return "draft";
  if (row.mergeable !== "MERGEABLE") return "checking";
  return row.mergeStateStatus === "BLOCKED" || row.mergeStateStatus === "BEHIND" ? "blocked" : "ready";
}

export async function findGithubCli(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const windows = platform === "win32", home = os.homedir();
  const directories = [...(env.PATH ?? env.Path ?? "").split(path.delimiter), ...(windows
    ? [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs")].flatMap(root => root ? [path.join(root, "GitHub CLI")] : [])
    : ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), path.posix.join("/", "home", "linuxbrew", ".linuxbrew", "bin"), "/usr/bin"])];
  for (const directory of directories) {
    if (!path.isAbsolute(directory)) continue;
    try {
      const executable = await realpath(path.join(directory, windows ? "gh.exe" : "gh"));
      if (!(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch { /* Try the next folder. */ }
  }
}

/** Reads GitHub through the `gh` program the owner signed in to on this Host.
 * The Host never asks `gh` for its token and never passes on what `gh` prints on errors. */
export class GithubCli {
  private readonly works = new Map<string, { until: number; work: Promise<ProjectWork> }>();
  constructor(private readonly options: { env?: NodeJS.ProcessEnv; find?: () => Promise<string | undefined>; deadlineMs?: number; now?: () => number } = {}) {}

  private run(executable: string, args: string[], signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        cwd: os.homedir(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal, killSignal: "SIGKILL",
        env: { ...(this.options.env ?? process.env), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_PAGER: "", GH_DEBUG: "", NO_COLOR: "1" },
      });
      const chunks: Buffer[] = [];
      let size = 0, warning = "";
      child.stdout.on("data", (data: Buffer) => { size += data.length; if (size > OUTPUT_BYTES) child.kill("SIGKILL"); else chunks.push(data); });
      child.stderr.on("data", (data: Buffer) => { if (warning.length < 4096) warning += data.toString("utf8"); });
      child.once("error", error => reject(new HubError(signal.aborted ? "github_cli_timeout" : (error as NodeJS.ErrnoException).code === "ENOENT" ? "github_cli_missing" : "github_cli_failed", 409)));
      child.once("close", code => {
        if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
        // `gh` ends with 4 when it needs a sign-in; an expired sign-in answers with HTTP 401.
        else if (code === 1 && /has disabled issues/i.test(warning)) reject(new HubError("github_issues_disabled", 409));
        else reject(new HubError(signal.aborted ? "github_cli_timeout" : code === 4 || /gh auth login|HTTP 401/i.test(warning) ? "github_cli_signed_out" : "github_cli_failed", 409));
      });
    });
  }

  private async program(): Promise<{ executable: string; signal: AbortSignal }> {
    const executable = await (this.options.find ?? (() => findGithubCli(this.options.env)))();
    if (!executable) throw new HubError("github_cli_missing", 409);
    return { executable, signal: AbortSignal.timeout(this.options.deadlineMs ?? DEADLINE_MS) };
  }

  /** The repositories the signed-in account can work on, last pushed first. */
  async repositories(): Promise<ProjectRepositories> {
    const { executable, signal } = await this.program();
    const api = async (route: string, jq: string): Promise<unknown> => {
      const text = await this.run(executable, ["api", "--hostname", "github.com", "--method", "GET", route, "--jq", jq], signal);
      try { return JSON.parse(text); } catch { throw new HubError("github_cli_failed", 409); }
    };
    const page = async (number: number) => {
      const rows = await api(`user/repos?per_page=${PAGE}&page=${number}&sort=pushed&affiliation=owner,collaborator,organization_member`, "[.[]|{name:.full_name,fork,archived,private,pushedAt:.pushed_at}]");
      return Array.isArray(rows) ? rows : [];
    };
    const [login, first] = await Promise.all([api("user", "{login}"), page(1)]);
    const rows = [...first];
    let full = first.length === PAGE, read = 1;
    while (full && read < PAGES) {
      const next = await page(++read);
      rows.push(...next);
      full = next.length === PAGE;
    }
    const repositories = new Map<string, ProjectRepository>();
    for (const row of rows as { pushedAt?: unknown }[]) {
      const parsed = projectRepositorySchema.safeParse({ ...row, pushedAt: time(row?.pushedAt) });
      if (parsed.success) repositories.set(parsed.data.name.toLowerCase(), parsed.data);
    }
    return { login: String((login as { login?: unknown })?.login ?? "").slice(0, 80), repositories: [...repositories.values()], truncated: full };
  }

  /** The open pull requests and Issues of one repository. */
  work(name: string): Promise<ProjectWork> {
    const repository = repositoryNameSchema.parse(name), key = repository.toLowerCase(), now = this.options.now ?? Date.now;
    const known = this.works.get(key);
    if (known && now() < known.until) return known.work;
    const entry = { until: Infinity, work: this.readWork(repository) };
    this.works.delete(key);
    if (this.works.size >= WORK_CACHE) this.works.delete(this.works.keys().next().value!);
    this.works.set(key, entry);
    entry.work.then(work => { entry.until = now() + (work.pulls.some(pull => pull.state === "checking") ? WORK_CHECKING_MS : WORK_MS); },
      () => { if (this.works.get(key) === entry) this.works.delete(key); });
    return entry.work;
  }

  private async readWork(repository: string): Promise<ProjectWork> {
    const { executable, signal } = await this.program();
    const list = async (kind: "pr" | "issue", fields: string): Promise<Record<string, unknown>[]> => {
      const text = await this.run(executable, [kind, "list", "--repo", `github.com/${repository}`, "--state", "open", "--limit", String(PROJECT_WORK_LIMIT), "--json", fields], signal);
      let rows: unknown;
      try { rows = JSON.parse(text); } catch { throw new HubError("github_cli_failed", 409); }
      return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object").slice(0, PROJECT_WORK_LIMIT) : [];
    };
    const [pulls, issues] = await Promise.all([list("pr", "number,title,isDraft,mergeable,mergeStateStatus,updatedAt"),
      list("issue", "number,title,updatedAt").catch((error: unknown) => {
        if (error instanceof HubError && error.message === "github_issues_disabled") return [];
        throw error;
      })]);
    return {
      pulls: pulls.flatMap(row => projectPullSchema.safeParse({ number: row.number, title: row.title, state: pullState(row), updatedAt: time(row.updatedAt) }).data ?? []),
      issues: issues.flatMap(row => projectIssueSchema.safeParse({ number: row.number, title: row.title, updatedAt: time(row.updatedAt) }).data ?? []),
    };
  }
}
