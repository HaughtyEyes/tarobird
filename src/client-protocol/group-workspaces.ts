import { z } from "zod";

/** A Host with this capability keeps every folder selected for a new group. An older
 * Host drops the unknown field, so clients must not send more than one folder to it.
 * A Bot worker advertises the same value once it passes the folders to its engine. */
export const GROUP_WORKSPACES_CAPABILITY = "groups.workspaces.v1" as const;

/** Main folder included. */
export const GROUP_WORKSPACES_LIMIT = 8;

/** Folders used beside `workspacePath`, which stays the working directory. */
export const extraWorkspacePathsSchema = z.array(z.string().trim().min(1).max(4096)).min(1).max(GROUP_WORKSPACES_LIMIT - 1);

export const workspaceProblemSchema = z.enum(["not_absolute", "not_found", "not_directory", "no_access"]);
export type WorkspaceProblem = z.infer<typeof workspaceProblemSchema>;

/** Machine-readable reason beside an error code: which folder, or which Bots. */
export const groupWorkspaceErrorDetailSchema = z.object({
  path: z.string().max(4096).optional(),
  reason: workspaceProblemSchema.optional(),
  bots: z.array(z.object({ id: z.string(), name: z.string(), engine: z.string() })).max(64).optional(),
});
export type GroupWorkspaceErrorDetail = z.infer<typeof groupWorkspaceErrorDetailSchema>;

/** Engines that can be given an exact list of extra folders for one conversation.
 * DeepSeek Harness only has a profile-wide list and a custom ACP agent cannot be
 * checked in advance, so neither is offered folders it might ignore or over-grant. */
const GROUP_WORKSPACE_ENGINES: ReadonlySet<string> = new Set(["claude", "codex", "antigravity", "kimi", "opencode", "omp", "pi"]);
export function supportsGroupWorkspaces(engine: string | undefined): boolean {
  return !!engine && GROUP_WORKSPACE_ENGINES.has(engine);
}

/** Shortest distinct folder names: `web`, or `shop/api` and `admin/api` when names repeat. */
export function workspaceLabels(paths: readonly string[]): string[] {
  const parts = paths.map(value => value.split(/[\\/]+/u).filter(Boolean));
  const label = (index: number, depth: number) => parts[index]!.slice(-depth).join("/") || paths[index]!;
  return paths.map((_, index) => {
    for (let depth = 1; depth < parts[index]!.length; depth++) {
      const candidate = label(index, depth);
      if (paths.every((_other, other) => other === index || label(other, depth).toLowerCase() !== candidate.toLowerCase())) return candidate;
    }
    return paths[index]!;
  });
}
