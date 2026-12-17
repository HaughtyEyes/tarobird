import { randomBytes } from "node:crypto";
import type { BotMessageMeshSnapshot } from "../client-protocol/bot-message-grants.js";

// An absent setting is always legacy, even for a Host with zero Bots or grants.
export const BOT_MESSAGE_MESH_KEY = "bot-messages:mesh:v1";
export function newMessageMesh(enabled: boolean): BotMessageMeshSnapshot {
  return { enabled, revision: randomBytes(32).toString("hex") };
}
