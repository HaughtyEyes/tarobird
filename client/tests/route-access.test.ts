import { describe, expect, it } from "vitest";
import { savedRouteAccess } from "../src/route-access.js";

const direct = (url: string) => ({ name: "Direct" as const, url });
const lan = direct("https://192.168.1.30:8788");

describe("connection hints describe saved addresses only", () => {
  it("requires every saved address to be a LAN direct route", () => {
    expect(savedRouteAccess([lan, direct("https://host.local"), direct("https://[fd00::1]")])).toBe("lan-only");
    expect(savedRouteAccess([lan], "vps-direct")).toBe("lan-only");
    expect(savedRouteAccess([])).toBeUndefined();
    expect(savedRouteAccess([lan], undefined, lan)).toBe("lan-only");
    expect(savedRouteAccess([lan], undefined, direct("https://host.example.com"))).toBeUndefined();
    for (const url of ["https://pc", "https://host.example.com", "https://[2001:db8::12]", "https://127.0.0.1", "https://[::1]", "http://localhost", "https://0.0.0.0", "unresolved"]) {
      expect(savedRouteAccess([direct(url)])).toBeUndefined();
      expect(savedRouteAccess([lan, direct(url)])).toBeUndefined();
    }
  });
  it("recognizes explicit direct and remote configurations, even when LAN comes first", () => {
    const host = direct("https://host.example.com");
    expect(savedRouteAccess([host], "vps-direct")).toBe("direct");
    for (const route of [
      direct("https://100.64.0.1:8788"), direct("https://example.ts.net"),
      { name: "Tailscale", url: "https://vpn.example.com" },
      { name: "Cloudflare", url: "https://edge.example.com" },
      { name: "VPS", url: "https://relay.example.com" },
    ] as const) {
      expect(savedRouteAccess([route])).toBe("remote");
      expect(savedRouteAccess([lan, route])).toBe("remote");
      expect(savedRouteAccess([route, host], "vps-direct")).toBe("remote");
    }
  });
  it("does not advertise private or loopback relay addresses as remote routes", () => {
    for (const name of ["Cloudflare", "VPS"] as const) {
      for (const url of [lan.url, "https://localhost", "https://example.local"]) {
        expect(savedRouteAccess([lan, { name, url }])).toBeUndefined();
      }
    }
  });
});
