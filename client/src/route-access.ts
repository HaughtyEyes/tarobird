import { isLoopbackOrUnspecified } from "../../src/client-protocol/loopback-address.js";
import type { Deployment, Route } from "../../src/client-protocol/routes.js";
import { classifyRouteKind } from "./route-diagnostics.js";

type Address = Pick<Route, "name" | "url">;
type Access = "lan-only" | "remote" | "direct";

/** A description of addresses saved on this device, never a reachability probe.
 * A Direct route can be a private address, a VPN, or an arbitrary DNS name.
 * A public-looking name alone does not tell us where the host runs. */
export function savedRouteAccess(routes: readonly Address[], deployment?: Deployment, active?: Address): Access | undefined {
  let onlyLan = routes.length > 0, remote = false, direct = false;
  for (const route of routes) {
    let url: URL;
    try { url = new URL(route.url); } catch { onlyLan = false; continue; }
    if (url.protocol !== "https:" || isLoopbackOrUnspecified(url.hostname)) {
      onlyLan = false;
      continue;
    }
    const kind = classifyRouteKind(route);
    if (route.name === "Direct" && kind === "lan") continue;
    onlyLan = false;
    // A transport label cannot turn a private relay into a public endpoint.
    if (kind === "lan" || kind === "loopback") continue;
    if (route.name !== "Direct" || kind === "tailscale") remote = true;
    // Legacy deployment metadata describes the host, not any particular URL.
    // Keep the direct label neutral even when that address has changed.
    else if (deployment === "vps-direct") direct = true;
  }
  // A connection can still be using the previous route while edits propagate.
  if (onlyLan && active && (active.name !== "Direct" || classifyRouteKind(active) !== "lan")) return undefined;
  return remote ? "remote" : direct ? "direct" : onlyLan ? "lan-only" : undefined;
}
