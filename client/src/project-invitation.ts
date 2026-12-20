import type { HubConnection } from "./connection.js";
import type { ConnectedHost } from "./host-connections.js";

// Independent of the selected chat, language, host and application version.
// Never update the receipt while updating progress in another window.
export const invitationReceipt = "tarobird:project-invitation:v1";
const activityKey = "tarobird:project-activity:v1";
const acknowledged = new WeakSet<HubConnection>();

export function alreadyOffered() {
  try { return localStorage.getItem(invitationReceipt) !== null; }
  catch { return true; }
}

export function eligibleAfterReply(day?: Date) {
  try {
    if (alreadyOffered()) return false;
    const { count, days } = JSON.parse(localStorage.getItem(activityKey) ?? '{"count":0,"days":[]}');
    if (!Number.isInteger(count) || count < 0 || count > 10 || !Array.isArray(days) || days.length > 3
      || !days.every(value => typeof value === "string")) return false;
    if (!day || (count === 10 && days.length === 3)) return count === 10 && days.length === 3;
    const today = [day.getFullYear(), day.getMonth() + 1, day.getDate()].join("-");
    const next = { count: Math.min(10, count + 1), days: [...new Set([...days, today])].slice(0, 3) };
    localStorage.setItem(activityKey, JSON.stringify(next));
    return next.count === 10 && next.days.length === 3;
  } catch { return false; }
}

function owners(hosts: ConnectedHost[]) {
  return hosts.flatMap(({ host, connection: c }) => c && !host.networkBlocked && !c.isNetworkBlocked && !c.isReadOnly
    && c.state.status === "online" && c.state.user?.role === "owner"
    && c.state.hostCapabilities?.includes("project.invitation.v1") ? [c] : []);
}

async function claim(connection: HubConnection) {
  if (acknowledged.has(connection)) return false;
  acknowledged.add(connection);
  try {
    const result = await connection.http<{ claimed: boolean }>("/api/settings/project-invitation", {
      method: "POST", signal: AbortSignal.timeout(3000),
    });
    return result.claimed === true;
  } catch { return false; }
}

// Only propagate a positive receipt. A denied read must not write on other hosts.
export function syncReceipt(hosts: ConnectedHost[]) {
  try {
    if (localStorage.getItem(invitationReceipt) !== "1") return;
    for (const connection of owners(hosts)) void claim(connection);
  } catch { /* Optional. Never interrupt startup. */ }
}

export async function reserveInvitation(hosts: ConnectedHost[], localKey: string) {
  try {
    if (alreadyOffered()) return false;
    const targets = owners(hosts);
    if (!targets.some(c => c.identity.hubPublicKey === localKey)) return false;
    // Consume before rendering. Closing the app, losing the connection, or an
    // ambiguous write must never lead to a second attempt on this desktop.
    localStorage.setItem(invitationReceipt, "1");
    if (localStorage.getItem(invitationReceipt) !== "1") return false;
    localStorage.removeItem(activityKey);
    return (await Promise.all(targets.map(claim))).every(Boolean);
  } catch { return false; }
}
