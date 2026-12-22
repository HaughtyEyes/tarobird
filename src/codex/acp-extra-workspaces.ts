import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { ExtraWorkspacesUnsupportedError } from "./adapter.js";

/** ACP `additionalDirectories` for session/new, load or resume. An agent that does not advertise
 * the field would ignore it, so the turn fails instead. Nothing is sent when there are no extras. */
export function acpExtraWorkspaces(initialized: Pick<InitializeResponse, "agentCapabilities">, extraWorkspaces: readonly string[] | undefined): { additionalDirectories?: string[] } {
  if (!extraWorkspaces?.length) return {};
  if (!initialized.agentCapabilities?.sessionCapabilities?.additionalDirectories) throw new ExtraWorkspacesUnsupportedError("cli_version");
  return { additionalDirectories: [...extraWorkspaces] };
}
