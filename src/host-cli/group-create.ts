import { randomUUID } from "node:crypto";
import path from "node:path";
import { conversationSchema, idSchema } from "../client-protocol/index.js";
import { GROUP_WORKSPACES_CAPABILITY, GROUP_WORKSPACES_LIMIT, groupWorkspaceErrorDetailSchema, type WorkspaceProblem } from "../client-protocol/group-workspaces.js";
import { SAVED_WORKSPACES_CAPABILITY } from "../client-protocol/saved-workspaces.js";
import { HostCliError, type LocalHostClient } from "./client.js";

export interface GroupCreateOptions { bots: string[]; workspaces: string[]; title?: string; "request-id"?: string }

const PROBLEMS: Record<WorkspaceProblem, string> = {
  not_absolute: "不是绝对路径 / not an absolute path",
  not_found: "找不到 / not found",
  not_directory: "不是文件夹 / not a folder",
  no_access: "主机没有读取权限 / the Host cannot read it",
};

/** Same creation request as the App. The first folder is the working directory; an older
 * Host would drop the other folders, so it is refused before anything is sent. */
export async function runGroupCreateCommand(client: Pick<LocalHostClient, "request"> & { ready: Pick<LocalHostClient["ready"], "serverCapabilities"> },
  options: GroupCreateOptions, receipt: (requestId: string) => void = () => {}) {
  const botIds = [...new Set(options.bots.map(value => idSchema.parse(value.trim())))];
  if (!botIds.length) throw new Error("groups create 至少需要一个 --bot ID。 / groups create needs at least one --bot ID.");
  const title = options.title?.trim();
  if (!title) throw new Error("缺少 --title 群名称。 / Missing --title.");
  if (options.workspaces.some(value => !value.trim())) throw new Error("--workspace 不能为空。 / --workspace cannot be empty.");
  const folders = [...new Set(options.workspaces.map(value => path.resolve(value.trim())))];
  if (folders.length > GROUP_WORKSPACES_LIMIT) throw new Error(`一个群最多 ${GROUP_WORKSPACES_LIMIT} 个项目文件夹。 / A group can have at most ${GROUP_WORKSPACES_LIMIT} folders.`);
  const capabilities = client.ready.serverCapabilities;
  if (folders.length && !capabilities.includes(SAVED_WORKSPACES_CAPABILITY) || folders.length > 1 && !capabilities.includes(GROUP_WORKSPACES_CAPABILITY)) {
    throw new Error("主机尚不支持为群选择这些文件夹，没有创建群；请先更新主机。 / This Host cannot use these folders and no group was created; update the Host first.");
  }
  const requestId = idSchema.parse(options["request-id"] ?? `gc_${randomUUID()}`);
  receipt(requestId);
  const [workspacePath, ...extraWorkspacePaths] = folders;
  try {
    return conversationSchema.parse(await client.request("/api/conversations", "POST", {
      v: 1, type: "conversation.create", conversationType: "group", botIds, title, clientActionId: requestId,
      ...(workspacePath ? { workspacePath } : {}),
      ...(extraWorkspacePaths.length ? { extraWorkspacePaths } : {}),
    }));
  } catch (error) { throw explained(error); }
}

/** The code stays first and unchanged: callers and scripts match on it. */
function explained(error: unknown): unknown {
  if (!(error instanceof HostCliError)) return error;
  const detail = groupWorkspaceErrorDetailSchema.safeParse(error.detail).data;
  const bots = detail?.bots?.map(bot => `${bot.name} (${bot.id}, ${bot.engine})`).join("、");
  if (error.code === "workspace_unavailable" && detail?.path) error.message = `${error.code}: ${detail.path}：${PROBLEMS[detail.reason ?? "not_found"]}`;
  if (error.code === "group_workspaces_engine_unsupported") error.message = `${error.code}: 这些 Bot 的引擎不支持多个项目文件夹 / engine cannot use several folders: ${bots ?? ""}`;
  if (error.code === "group_workspaces_worker_outdated") error.message = `${error.code}: 这些 Bot 的运行程序需要更新或重启 / update or restart these Bots: ${bots ?? ""}`;
  return error;
}
