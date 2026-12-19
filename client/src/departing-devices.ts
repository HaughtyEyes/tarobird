import type { NetworkDevice, NetworkManifest } from "../../src/client-protocol/private-network.js";

/** One phone or computer App, with every host it still has access to. */
export type DepartingDevice = { memberId: string; name: string; platform: NetworkDevice["platform"]; bindings: Array<{ host: string; id: string }> };
const group = (devices: NetworkDevice[]): DepartingDevice[] => {
  const members = new Map<string, DepartingDevice>();
  for (const device of devices) {
    const member = members.get(device.memberId) ?? { memberId: device.memberId, name: device.name, platform: device.platform, bindings: [] };
    member.bindings.push({ host: device.host, id: device.id }); members.set(device.memberId, member);
  }
  return [...members.values()];
};
const remaining = (manifest: NetworkManifest, hostKey: string) => new Set(manifest.hosts.filter(host => host.publicKey !== hostKey && host.state === "active" && !host.revoked).map(host => host.publicKey));

/** Devices first paired through this host that keep their access to the other
 * hosts when it goes (`scope: "network"`). The host's own App is not among
 * them: its access ends together with the host. */
export function devicesStayingWithout(manifest: NetworkManifest | undefined, hostKey: string): DepartingDevice[] {
  if (!manifest) return [];
  const hosts = remaining(manifest, hostKey);
  return group(manifest.devices.filter(device => !device.revoked && device.scope === "network" && device.originHost === hostKey && hosts.has(device.host)));
}

/** Devices that would lose every host if this one left: the host refuses to
 * leave until they reached another member or were revoked. */
export function devicesHoldingDeparture(manifest: NetworkManifest | undefined, hostKey: string): DepartingDevice[] {
  if (!manifest) return [];
  const hosts = remaining(manifest, hostKey);
  const continued = new Set(manifest.devices.filter(device => !device.revoked && hosts.has(device.host)).map(device => device.memberId));
  return group(manifest.devices.filter(device => device.host === hostKey && !device.revoked && (device.scope === undefined || device.scope === "network" && !continued.has(device.memberId))));
}

/** The host a device first paired through, once that host is out of the network. */
export function removedOriginHost(manifest: NetworkManifest | undefined, hostKey: string | undefined, deviceId: string): string | undefined {
  const device = manifest?.devices.find(item => item.host === hostKey && item.id === deviceId && !item.revoked);
  return device && device.originHost !== device.host ? manifest!.hosts.find(host => host.publicKey === device.originHost && host.revoked)?.name : undefined;
}
