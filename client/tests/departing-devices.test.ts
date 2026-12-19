import { expect, it } from "vitest";
import { devicesHoldingDeparture, devicesStayingWithout, removedOriginHost } from "../src/departing-devices.js";
import { deviceOriginNote } from "../src/device-presentation.js";
import type { NetworkManifest, NetworkView } from "../../src/client-protocol/private-network.js";

const host = (publicKey: string, state = "active", revoked = false) => ({ publicKey, name: `电脑 ${publicKey}`, state, revoked });
const device = (memberId: string, at: string, origin: string, more: Record<string, unknown> = {}) => ({ id: `${memberId}_${at}`, host: at, memberId, name: memberId, platform: "ios", originHost: origin, attestedBy: origin, scope: "network", revoked: false, ...more });
const network = (hosts: unknown[], devices: unknown[]) => ({ hosts, devices }) as unknown as NetworkManifest;

it("lists the phones that keep other hosts when the host they first paired through goes", () => {
  const manifest = network([host("A"), host("B"), host("C"), host("P", "pending")], [
    device("phone", "C", "C"), device("phone", "A", "C"), device("phone", "B", "C"),
    device("other", "A", "A"), device("other", "C", "A"), // paired through A: not C's to worry about
    device("desktop", "C", "C", { scope: "host" }), device("desktop", "A", "C", { scope: "host" }), // ends with C
    device("gone", "A", "C", { revoked: true }), device("early", "P", "C"), // no access there yet
  ]);
  expect(devicesStayingWithout(manifest, "C")).toEqual([{ memberId: "phone", name: "phone", platform: "ios", bindings: [{ host: "A", id: "phone_A" }, { host: "B", id: "phone_B" }] }]);
  expect(devicesStayingWithout(manifest, "B")).toEqual([]);
  expect(devicesStayingWithout(undefined, "C")).toEqual([]);
});

it("names only the devices without another host as the reason a host cannot leave", () => {
  const manifest = network([host("A"), host("C"), host("R", "active", true)], [
    device("phone", "C", "C"), device("phone", "A", "C"), device("lost", "C", "C"), device("old", "C", "C", { scope: undefined }),
    device("stuck", "C", "C"), device("stuck", "R", "C"), device("desktop", "C", "C", { scope: "host" }), device("revoked", "C", "C", { revoked: true }),
  ]);
  expect(devicesHoldingDeparture(manifest, "C").map(item => item.memberId)).toEqual(["lost", "old", "stuck"]);
  expect(devicesHoldingDeparture(manifest, "A")).toEqual([]);
});

it("explains where a device came from only once that host is out of the network", () => {
  const devices = [device("phone", "A", "C"), device("own", "A", "A")];
  const joined = network([host("A"), host("C")], devices), removed = network([host("A"), host("C", "active", true)], devices);
  expect(removedOriginHost(joined, "A", "phone_A")).toBeUndefined();
  expect(removedOriginHost(removed, "A", "phone_A")).toBe("电脑 C");
  expect(removedOriginHost(removed, "A", "own_A")).toBeUndefined();
  expect(removedOriginHost(removed, "B", "phone_A")).toBeUndefined();
  const view = (manifest: NetworkManifest, sync = "current") => ({ sync, membership: { manifest } }) as unknown as NetworkView;
  expect(deviceOriginNote(view(removed), "A", "phone_A")).toContain("最初通过「电脑 C」配对");
  expect(deviceOriginNote(view(joined), "A", "phone_A")).toBe("");
  expect(deviceOriginNote(view(removed, "removed"), "A", "phone_A")).toBe("");
});
