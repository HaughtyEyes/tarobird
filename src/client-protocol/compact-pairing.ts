import { decodeBase64 } from "./base64.js";
import { deploymentMatchesRoutes, localRoutesSchema, type Deployment, type Route } from "./routes.js";

/** Compact connection code, version 3: `TAROCUB://PAIR/3/<base41>`.
 *
 * Every character fits a QR code's alphanumeric mode, and the certificate of a
 * private route is named by its SHA-256 instead of being carried. That takes
 * the usual code from a 105 to a 45 module grid. Shipped Apps keep reading
 * what this file reads today, so the layout of version 3 is frozen.
 *
 *   1  deployment: 0 none, 1 computer, 2 vps-direct, 3 vps-relay
 *  32  the host's raw Ed25519 key
 *  32  the one-time invitation
 *   1  number of authorities (high 4 bits) and routes (low 4 bits)
 *  authority: 0 and the 32 byte SHA-256 of its DER, or
 *             1, a 2 byte length and the DER itself
 *  route:  1  bits 0-1 name, 2-3 address kind, 4 port, 5 label, 6 authority
 *          1  authority index, only with bit 6 and more than one authority
 *          4 IPv4, 16 IPv6, or a 1 byte length and an ASCII host name
 *          2  port, only with bit 4; otherwise 443
 *          1  length and UTF-8 label, only with bit 5
 *
 * Numbers are big-endian, unused bits are zero and nothing may follow. */
export type CompactRoute = Route & { certificateSha256?: string };
export type CompactPairing = { hubPublicKey: string; invite: string; deployment?: Deployment; routes: CompactRoute[] };

export const COMPACT_PAIRING_VERSION = 3;
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ$*+-.";
const NAMES = ["Tailscale", "Direct", "VPS", "Cloudflare"] as const;
const DEPLOYMENTS = [undefined, "computer", "vps-direct", "vps-relay"] as const;
const HOST = 0, IPV4 = 1, IPV6 = 2;
const SPKI = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
const invalid = () => new Error("compact_pairing_invalid");

const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""));
const base64url = (bytes: Uint8Array) => base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

function toBase41(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 2) {
    const pair = i + 1 < bytes.length;
    let value = pair ? bytes[i]! * 256 + bytes[i + 1]! : bytes[i]!;
    for (let n = pair ? 3 : 2; n; n--) { text += ALPHABET[value % 41]; value = Math.floor(value / 41); }
  }
  return text;
}
function fromBase41(text: string): Uint8Array {
  if (text.length % 3 === 1) throw invalid();
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 3) {
    const group = text.slice(i, i + 3);
    let value = 0;
    for (let n = group.length - 1; n >= 0; n--) {
      const digit = ALPHABET.indexOf(group[n]!);
      if (digit < 0) throw invalid();
      value = value * 41 + digit;
    }
    if (value > (group.length === 3 ? 0xffff : 0xff)) throw invalid();
    if (group.length === 3) bytes.push(value >> 8);
    bytes.push(value & 0xff);
  }
  return Uint8Array.from(bytes);
}

const ipv4 = (host: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(host) ? host.split(".").map(Number) : undefined;
/** The eight groups of an address as URL writes it: lower case, one "::". */
function ipv6(host: string): number[] | undefined {
  if (!/^\[[0-9a-f:]+\]$/.test(host)) return undefined;
  const [head = "", tail] = host.slice(1, -1).split("::"), groups = (part: string) => part ? part.split(":") : [];
  const left = groups(head), right = tail === undefined ? [] : groups(tail);
  return [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right].flatMap(group => { const value = parseInt(group, 16); return [value >> 8, value & 0xff]; });
}

/** `fingerprint` returns the SHA-256 of a certificate the host itself presents
 * on that route. Return undefined for one it does not: the code then carries
 * the whole certificate, because the scanning device could not fetch it. */
export function encodeCompactPairing(pairing: { hubPublicKey: string; invite: string; deployment?: Deployment; routes: readonly Route[] }, fingerprint: (der: Uint8Array, route: Route) => Uint8Array | undefined): string {
  const routes = localRoutesSchema.parse(pairing.routes), key = decodeBase64(pairing.hubPublicKey), invite = decodeBase64(pairing.invite.replaceAll("-", "+").replaceAll("_", "/"));
  if (key.length !== 44 || SPKI.some((byte, i) => key[i] !== byte) || invite.length !== 32 || base64url(invite) !== pairing.invite) throw invalid();
  const authorities: number[][] = [], known = new Map<string, number>(), body: number[] = [];
  const indexes = routes.map(route => {
    if (!route.certificateAuthority) return undefined;
    const der = decodeBase64(route.certificateAuthority), hash = fingerprint(der, route);
    if (hash && hash.length !== 32) throw invalid();
    const entry = hash ? [0, ...hash] : [1, der.length >> 8, der.length & 0xff, ...der], id = entry.join();
    if (!known.has(id)) known.set(id, authorities.push(entry) - 1);
    return known.get(id)!;
  });
  routes.forEach((route, i) => {
    const url = new URL(route.url), host = url.hostname, address = ipv4(host) ?? ipv6(host), index = indexes[i];
    if (url.protocol !== "https:") throw invalid();
    const label = route.label ? new TextEncoder().encode(route.label) : undefined;
    body.push(NAMES.indexOf(route.name) | (address ? address.length === 4 ? IPV4 : IPV6 : HOST) << 2 | (url.port ? 16 : 0) | (label ? 32 : 0) | (index === undefined ? 0 : 64));
    if (index !== undefined && authorities.length > 1) body.push(index);
    if (address) body.push(...address); else body.push(host.length, ...new TextEncoder().encode(host));
    if (url.port) body.push(Number(url.port) >> 8, Number(url.port) & 0xff);
    if (label) body.push(label.length, ...label);
  });
  if (routes.some(route => new URL(route.url).hostname.length > 255)) throw invalid();
  return `TAROCUB://PAIR/${COMPACT_PAIRING_VERSION}/${toBase41(Uint8Array.from([DEPLOYMENTS.indexOf(pairing.deployment), ...key.subarray(12), ...invite, authorities.length << 4 | routes.length, ...authorities.flat(), ...body]))}`;
}

/** undefined: not a compact code. Throws `compact_pairing_newer` for a version
 * this App does not know, and `compact_pairing_invalid` for a damaged code. */
export function decodeCompactPairing(value: string): CompactPairing | undefined {
  const parts = /^tarocub:\/\/pair\/(\d{1,3})\/(.*)$/is.exec(value.trim());
  if (!parts) return undefined;
  if (Number(parts[1]) > COMPACT_PAIRING_VERSION) throw new Error("compact_pairing_newer");
  if (Number(parts[1]) !== COMPACT_PAIRING_VERSION) throw invalid();
  const bytes = fromBase41(parts[2]!.toUpperCase());
  let offset = 0;
  const take = (length: number) => { if (offset + length > bytes.length) throw invalid(); return bytes.subarray(offset, offset += length); };
  const byte = () => take(1)[0]!, short = () => byte() << 8 | byte();

  const deployment = byte();
  if (deployment >= DEPLOYMENTS.length) throw invalid();
  const hubPublicKey = base64(Uint8Array.from([...SPKI, ...take(32)])), invite = base64url(take(32)), counts = byte();
  const authorities = Array.from({ length: counts >> 4 }, (): Pick<CompactRoute, "certificateSha256" | "certificateAuthority"> => {
    const type = byte();
    if (type > 1) throw invalid();
    return type ? { certificateAuthority: base64(take(short())) } : { certificateSha256: base64(take(32)) };
  });
  const routes = Array.from({ length: counts & 15 }, () => {
    const flags = byte(), name = NAMES[flags & 3]!, kind = flags >> 2 & 3;
    if (flags & 128 || kind > IPV6) throw invalid();
    const authority = flags & 64 ? authorities[authorities.length > 1 ? byte() : 0] : {};
    // A Cloudflare route is verified by the system's own roots, never by ours.
    if (!authority || flags & 64 && name === "Cloudflare") throw invalid();
    const address = take(kind === IPV4 ? 4 : kind === IPV6 ? 16 : byte());
    const host = kind === IPV4 ? address.join(".")
      : kind === IPV6 ? `[${Array.from({ length: 8 }, (_, i) => (address[i * 2]! << 8 | address[i * 2 + 1]!).toString(16)).join(":")}]`
        : String.fromCharCode(...address);
    const port = flags & 16 ? short() : 443, label = flags & 32 ? new TextDecoder("utf-8", { fatal: true }).decode(take(byte())) : undefined;
    const url = new URL(`https://${host}:${port}`);
    // Only the address itself: a host name may not smuggle in a path or user.
    if (kind !== IPV6 && url.hostname !== host) throw invalid();
    return { route: { name, url: url.origin, ...(label === undefined ? {} : { label }), ...(authority.certificateAuthority ? { certificateAuthority: authority.certificateAuthority } : {}) }, sha256: authority.certificateSha256 };
  });
  if (offset !== bytes.length) throw invalid();
  const parsed = localRoutesSchema.parse(routes.map(item => item.route));
  if (!deploymentMatchesRoutes(DEPLOYMENTS[deployment], parsed)) throw invalid();
  return {
    hubPublicKey, invite, ...(deployment ? { deployment: DEPLOYMENTS[deployment] } : {}),
    routes: parsed.map((route, i) => ({ ...route, ...(routes[i]!.sha256 ? { certificateSha256: routes[i]!.sha256 } : {}) })),
  };
}
