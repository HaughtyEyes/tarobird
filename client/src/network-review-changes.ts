import { networkCanonical, networkHostRoutes, type NetworkDevice, type NetworkHost, type NetworkManifest } from "../../src/client-protocol/private-network.js";
import { deviceDisplayName } from "./device-presentation.js";
import { t } from "./i18n.js";

/** What differs between the member list that was confirmed and the current one,
 * in the order a reader checks it: who came, who left, what changed. */
export type NetworkReviewChanges = {
  /** One sentence per change; empty when nothing a person can see differs. */
  lines: string[];
  /** Host keys and device member ids that were not in the confirmed list. */
  added: Set<string>;
};

/** Only describes; whether a join may go on is decided by the list's hash. */
export function networkReviewChanges(before: NetworkManifest, after: NetworkManifest, sourceKey: string, ownDevice: (device: NetworkDevice) => boolean): NetworkReviewChanges {
  const came: string[] = [], left: string[] = [], other: string[] = [], added = new Set<string>();
  if (after.name !== before.name) other.push(t("网络改名为「{0}」", after.name));

  const hosts = (manifest: NetworkManifest) => new Map(manifest.hosts.filter(host => !host.revoked && host.publicKey !== sourceKey).map(host => [host.publicKey, host]));
  const oldHosts = hosts(before), newHosts = hosts(after);
  for (const [key, host] of newHosts) {
    const old = oldHosts.get(key);
    if (!old) { added.add(key); came.push(host.state === "pending" ? t("主机「{0}」正在加入", host.name) : t("新增主机「{0}」", host.name)); continue; }
    if (old.name !== host.name) other.push(t("主机「{0}」改名为「{1}」", old.name, host.name));
    if (old.state !== host.state) other.push(host.state === "active" ? t("主机「{0}」已完成加入", host.name) : t("主机「{0}」正在重新加入", host.name));
    if (routesOf(old) !== routesOf(host)) other.push(t("主机「{0}」的连接线路有更新", host.name));
  }
  for (const [key, host] of oldHosts) if (!newHosts.has(key)) left.push(t("主机「{0}」已离开", host.name));

  // One person's phone has a binding on every host; the member id joins them.
  const devices = (manifest: NetworkManifest) => {
    const members = new Map<string, { device: NetworkDevice; own: boolean }>();
    for (const device of manifest.devices) if (!device.revoked) {
      const own = ownDevice(device), known = members.get(device.memberId);
      if (known) known.own ||= own; else members.set(device.memberId, { device, own });
    }
    return members;
  };
  const oldDevices = devices(before), newDevices = devices(after);
  for (const [id, { device, own }] of newDevices) {
    const old = oldDevices.get(id)?.device, name = deviceDisplayName(device);
    if (!old) { added.add(id); came.push(own ? t("你正在用的这台设备「{0}」已登记", name) : t("新增设备「{0}」", name)); }
    else if (deviceDisplayName(old) !== name) other.push(t("设备「{0}」改名为「{1}」", deviceDisplayName(old), name));
  }
  for (const [id, { device }] of oldDevices) if (!newDevices.has(id)) left.push(t("设备「{0}」已移除", deviceDisplayName(device)));
  return { lines: [...came, ...left, ...other], added };
}

const routesOf = (host: NetworkHost) => networkCanonical(networkHostRoutes(host));
