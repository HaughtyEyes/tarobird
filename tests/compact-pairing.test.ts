import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { decodeCompactPairing, encodeCompactPairing } from "../src/client-protocol/compact-pairing.js";
import type { Route } from "../src/client-protocol/routes.js";
import { pairingLink, parsePairingLink } from "../client/src/pairing-link.js";
import { readAuthorities, ScannedAuthorities, withKnownAuthorities } from "../client/src/scanned-authorities.js";

const spki = "302a300506032b6570032100";
const hubPublicKey = Buffer.from(spki + "11".repeat(32), "hex").toString("base64"), invite = Buffer.alloc(32, 0x22).toString("base64url");
const ca = Buffer.alloc(396, 0x33).toString("base64"), relayCa = Buffer.alloc(500, 0x44).toString("base64");
const sha = (der: Uint8Array) => createHash("sha256").update(der).digest(), digest = (authority: string) => sha(Buffer.from(authority, "base64")).toString("base64");
const lan: Route = { name: "Direct", url: "https://192.168.1.20:8788", certificateAuthority: ca };
const encode = (routes: Route[], deployment?: "computer" | "vps-direct" | "vps-relay", fingerprint: (der: Uint8Array) => Uint8Array | undefined = sha) => encodeCompactPairing({ hubPublicKey, invite, deployment, routes }, fingerprint);
// Frozen: released Apps read exactly this. If it ever fails, the format changed.
const FROZEN = "TAROCUB://PAIR/3/R60NO2NO2NO2NO2NO2NO2NO2NO2NO2NO2NO2NO2NO2NO2NO2.O2585585585585585585585585585585585585585585585T75I007VZ8FZ3CY1UQNESI791B8-4W73Y8LPN-JBRZQ3B6WT*7*+HM+DTU60E95";

describe("compact pairing code", () => {
  it("reads the frozen version 3 code", () => {
    expect(encode([lan], "computer")).toBe(FROZEN);
    expect(decodeCompactPairing(FROZEN)).toEqual({ hubPublicKey, invite, deployment: "computer", routes: [{ name: "Direct", url: lan.url, certificateSha256: digest(ca) }] });
  });
  it("fits a 45 module QR code at error correction M, in the dense mode", () => {
    const qr = createRequire(new URL("../client/package.json", import.meta.url))("qrcode") as { create: (text: string, options: object) => { modules: { size: number } } };
    expect(FROZEN).toMatch(/^[0-9A-Z$*+\-./:]+$/);
    expect(qr.create(FROZEN, { errorCorrectionLevel: "M" }).modules.size).toBe(45);
    expect(qr.create(pairingLink({ v: 1, kind: "connect", hubPublicKey, routes: [lan], deployment: "computer", invite }), { errorCorrectionLevel: "L" }).modules.size).toBeGreaterThan(100);
  });
  it.each<[string, Route[], ("computer" | "vps-direct" | "vps-relay")?]>([
    ["several addresses of one host", [lan, { name: "Tailscale", url: "https://100.64.0.1:8788", certificateAuthority: ca }, { name: "Tailscale", url: "https://[fd7a:115c:a1e0::1]:8788", certificateAuthority: ca }], "computer"],
    ["a host name, a label and the default port", [{ name: "Tailscale", url: "https://pc.example.com", label: "书房 电脑" }]],
    ["relays with another certificate, and none", [lan, { name: "VPS", url: "https://203.0.113.9:8443", certificateAuthority: relayCa, label: "relay" }, { name: "VPS", url: "https://relay.example.com" }, { name: "Cloudflare", url: "https://quick.example.com" }]],
    ["a relay only", [{ name: "VPS", url: "https://relay.example.com:8450" }], "vps-relay"],
  ])("round-trips %s", (_name, routes, deployment) => {
    const decoded = decodeCompactPairing(encode(routes, deployment))!;
    expect(decoded).toEqual({ hubPublicKey, invite, ...(deployment ? { deployment } : {}), routes: routes.map(({ certificateAuthority, ...route }) => ({ ...route, ...(certificateAuthority ? { certificateSha256: digest(certificateAuthority) } : {}) })) });
    expect(decodeCompactPairing(encode(routes, deployment, () => undefined))!.routes, "a whole certificate, for a server that does not present it").toEqual(routes);
  });
  it("takes any letter case and surrounding space, and leaves other codes alone", () => {
    expect(decodeCompactPairing(` ${FROZEN.toLowerCase()}\n`)).toEqual(decodeCompactPairing(FROZEN));
    for (const other of ["tarocub://pair?data=%7B%7D", "https://example.com/pair/3/00", "tarocub://conversation/3/00", ""]) expect(decodeCompactPairing(other)).toBeUndefined();
  });
  it("rejects every truncated, extended or miscopied code", () => {
    const start = "TAROCUB://PAIR/3/".length;
    for (let length = start; length < FROZEN.length; length++) expect(() => decodeCompactPairing(FROZEN.slice(0, length)), String(length)).toThrow();
    for (const tail of ["0", "00", "000", " 0", "%", "#x"]) expect(() => decodeCompactPairing(FROZEN + tail), tail).toThrow();
    for (const body of ["", "...", "::", "!!!"]) expect(() => decodeCompactPairing(`TAROCUB://PAIR/3/${body}`)).toThrow();
  });
  it("rejects contents an ordinary code could not carry either", () => {
    expect(() => encode([{ name: "Direct", url: "http://127.0.0.1:8787" }])).toThrow();
    expect(() => encode([lan, lan])).toThrow();
    expect(() => encode([lan], "vps-relay") && decodeCompactPairing(encode([lan], "vps-relay"))).toThrow();
    expect(() => encodeCompactPairing({ hubPublicKey, invite: "short", routes: [lan] }, sha)).toThrow();
  });
  it("asks for an update when the code is from a later version", () => {
    expect(() => parsePairingLink("TAROCUB://PAIR/4/ANYTHING")).toThrow("更新版本");
    expect(() => parsePairingLink("TAROCUB://PAIR/2/ANYTHING")).toThrow("已损坏");
    expect(() => parsePairingLink(`${FROZEN}0`)).toThrow("已损坏");
  });
});

describe("certificates named by a compact code", () => {
  const tailscale: Route = { name: "Tailscale", url: "https://100.64.0.1:8788", certificateAuthority: ca }, relay: Route = { name: "VPS", url: "https://203.0.113.9:8443", certificateAuthority: relayCa };
  const scanned = () => parsePairingLink(encode([lan, tailscale, relay]));
  const bare = ({ certificateAuthority: _, ...route }: Route): Route => route;

  it("keeps the routes plain until the certificate is found", () => {
    expect(scanned()).toEqual({ v: 2, kind: "connect", hubPublicKey, invite, routes: [lan, tailscale, relay].map(bare), fingerprints: { [lan.url]: digest(ca), [tailscale.url]: digest(ca), [relay.url]: digest(relayCa) } });
  });
  it("finds one certificate once for every address of the host", async () => {
    const asked: string[] = [], payload = scanned(), authorities = new ScannedAuthorities(payload.kind === "connect" && payload.v === 2 ? payload.fingerprints : undefined, [], async origin => { asked.push(origin); return ca; });
    const routes = [lan, tailscale, relay].map(bare);
    await authorities.find(routes[0]!); await authorities.find(routes[1]!);
    expect(asked).toEqual([lan.url]);
    expect(authorities.complete(routes)).toEqual([lan, tailscale, bare(relay)]);
    await expect(authorities.find(routes[2]!), "another certificate is never accepted").rejects.toThrow("tls_identity_mismatch");
    expect(authorities.missing(routes)).toEqual([bare(relay)]);
  });
  it("uses the saved certificate of a known host without any connection", () => {
    const payload = withKnownAuthorities(scanned(), [{ ...lan, url: "https://192.168.1.99:8788" }, relay]);
    expect(payload).toEqual({ v: 2, kind: "connect", hubPublicKey, invite, routes: [lan, tailscale, relay] });
    expect(withKnownAuthorities(scanned(), [relay])).toMatchObject({ routes: [bare(lan), bare(tailscale), relay], fingerprints: { [lan.url]: digest(ca), [tailscale.url]: digest(ca) } });
  });
  it("names the addresses whose certificate could not be read", async () => {
    const payload = scanned(), routes = payload.kind === "connect" ? payload.routes : [];
    const one = await readAuthorities(payload, routes, async origin => { if (origin === tailscale.url) return ca; throw new Error("native_connection_refused"); });
    expect(one.payload).toMatchObject({ routes: [lan, tailscale, bare(relay)], fingerprints: { [relay.url]: digest(relayCa) } });
    expect(one.failed).toEqual([{ route: bare(relay), error: new Error("native_connection_refused") }]);
  });
});
