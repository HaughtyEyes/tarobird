import { constants, realpath as realpathCallback } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

// The JavaScript implementation follows symlinks and Windows junctions but keeps a mapped
// drive letter; the native one would turn it into a UNC path that cmd.exe cannot start in.
const realpath = promisify(realpathCallback);

export type PinnedFolderProblem = "not_found" | "not_directory" | "no_access" | "moved";

/** The real location of a selected folder. Every link in the path is followed once, now. */
export const canonicalFolder = (folder: string): Promise<string> => realpath(path.resolve(folder));

/** Check a stored `canonicalFolder` before each use. If any part of the path has since become a
 * link to somewhere else, the folder is unusable: following it would grant a folder nobody selected. */
export async function pinnedFolderProblem(folder: string): Promise<PinnedFolderProblem | undefined> {
  try {
    if (await realpath(folder) !== folder) return "moved";
    if (!(await stat(folder)).isDirectory()) return "not_directory";
    await access(folder, constants.R_OK | constants.X_OK);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "no_access";
  }
}

/** The main folder of a multi-folder group cannot be used, or could not be determined. Nothing may
 * run instead in the Bot's default folder or wherever a replaced link now points. */
export class GroupWorkspaceUnavailableError extends Error {
  constructor(readonly reason: PinnedFolderProblem | "unconfirmed", readonly folder?: string) {
    super(`group_workspace_unavailable:${reason}`);
    this.name = "GroupWorkspaceUnavailableError";
  }
}
