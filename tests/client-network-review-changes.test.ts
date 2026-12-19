import { describe, expect, it } from "vitest";
import { networkReviewChanges } from "../client/src/network-review-changes.js";
import type { NetworkDevice, NetworkHost, NetworkManifest } from "../src/client-protocol/private-network.js";

const host = (publicKey: string, name: string, patch: Partial<NetworkHost> = {}): NetworkHost => ({ publicKey, name, routes: [], state: "active", revoked: false, ...patch });
const device = (memberId: string, name: string, at = "coordinator", patch: Partial<NetworkDevice> = {}): NetworkDevice =>
  ({ id: `${memberId}-${at}`, publicKey: `${memberId}-key`, host: at, name, platform: "ios", memberId, originHost: at, attestedBy: at, revoked: false, ...patch }) as NetworkDevice;
const manifest = (patch: Partial<NetworkManifest> = {}): NetworkManifest => ({
  v: 2, id: "network-a", name: "工作网络", authorityKey: "coordinator", genesisNonce: "n", revision: 1,
  hosts: [host("coordinator", "macmini"), host("studio", "studio-b")], devices: [device("phone", "我的手机")],
  revokedMembers: [], blockedBindings: [], ...patch,
});
const none = () => false;
const lines = (after: Partial<NetworkManifest>, before: Partial<NetworkManifest> = {}, own: (item: NetworkDevice) => boolean = none) =>
  networkReviewChanges(manifest(before), manifest(after), "source", own).lines;

describe("what changed since the member list was confirmed", () => {
  it("names the host or device that came, and marks it for the list", () => {
    const changes = networkReviewChanges(manifest(), manifest({
      hosts: [...manifest().hosts, host("laptop", "laptop-c"), host("late", "late-d", { state: "pending", proposalNonce: "p", expiresAt: 9 })],
      devices: [...manifest().devices, device("tablet", "新平板")],
    }), "source", none);
    expect(changes.lines).toEqual(["新增主机「laptop-c」", "主机「late-d」正在加入", "新增设备「新平板」"]);
    expect([...changes.added]).toEqual(["laptop", "late", "tablet"]);
  });

  it("names who left, whether the entry is gone or only revoked", () => {
    expect(lines({ hosts: [host("coordinator", "macmini"), host("studio", "studio-b", { revoked: true })], devices: [device("phone", "我的手机", "coordinator", { revoked: true })] }))
      .toEqual(["主机「studio-b」已离开", "设备「我的手机」已移除"]);
    expect(lines({ hosts: [host("coordinator", "macmini")], devices: [] })).toEqual(["主机「studio-b」已离开", "设备「我的手机」已移除"]);
  });

  it("names new names, finished joins and new routes", () => {
    expect(lines({
      name: "家里的网络", hosts: [host("coordinator", "macmini", { routes: [{ name: "Direct", url: "https://192.0.2.10:8788" }] }), host("studio", "工作室")],
      devices: [device("phone", "新手机名")],
    })).toEqual(["网络改名为「家里的网络」", "主机「macmini」的连接线路有更新", "主机「studio-b」改名为「工作室」", "设备「我的手机」改名为「新手机名」"]);
    expect(lines({}, { hosts: [host("coordinator", "macmini"), host("studio", "studio-b", { state: "pending", proposalNonce: "p", expiresAt: 9 })] })).toEqual(["主机「studio-b」已完成加入"]);
  });

  it("says when the only newcomer is the device in use, which the list leaves out", () => {
    const own = (item: NetworkDevice) => item.memberId === "mac";
    expect(lines({ devices: [...manifest().devices, device("mac", "我的电脑", "coordinator", { platform: "macos" })] }, {}, own)).toEqual(["你正在用的这台设备「我的电脑」已登记"]);
  });

  it("is silent about what the list does not show: the joining host itself, another binding, the revision", () => {
    const changes = networkReviewChanges(manifest(), manifest({
      revision: 4, hosts: [...manifest().hosts, host("source", "这台电脑", { state: "pending", proposalNonce: "p", expiresAt: 9 })],
      devices: [...manifest().devices, device("phone", "我的手机", "studio")],
    }), "source", none);
    expect(changes.lines).toEqual([]); expect(changes.added.size).toBe(0);
  });
});
