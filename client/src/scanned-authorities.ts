import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBase64 } from "../../src/client-protocol/base64.js";
import { nativeInvoke } from "./native-network.js";
import { encodeDesktopBytes } from "./desktop-base64.js";
import { rememberRouteTrust } from "./route-trust.js";
import type { PairingPayload } from "./pairing-link.js";
import type { Route } from "./storage.js";

type Fingerprints = Readonly<Record<string, string>>;
type Lookup = (origin: string, fingerprint: string) => Promise<string>;
export const scannedFingerprints = (payload: PairingPayload): Fingerprints | undefined => payload.kind === "connect" && payload.v === 2 ? payload.fingerprints : undefined;
export const certificateFingerprint = (authority: string): string => encodeDesktopBytes(sha256(decodeBase64(authority)));
const lookupNative: Lookup = (origin, fingerprint) => nativeInvoke<string>("net_authority", { origin, sha256: fingerprint });

/** Finds the private certificates a compact code names only by fingerprint.
 *
 * The fingerprint comes from the scanned code, so it is as trustworthy as the
 * certificate an older code carries. Whoever answers at the address can only
 * hand over that exact certificate or none. It is then used like any other:
 * host name, validity, the host's identity proof and the leaf pin still apply. */
export class ScannedAuthorities {
  private readonly found = new Map<string, string>();
  constructor(private readonly fingerprints: Fingerprints = {}, known: readonly Route[] = [], private readonly lookup = lookupNative) {
    const wanted = new Set(Object.values(fingerprints));
    if (wanted.size) for (const { certificateAuthority } of known) if (certificateAuthority) {
      const fingerprint = certificateFingerprint(certificateAuthority);
      if (wanted.has(fingerprint)) this.found.set(fingerprint, certificateAuthority);
    }
  }
  /** The routes with every certificate known by now. */
  complete(routes: readonly Route[]): Route[] {
    return routes.map(route => {
      const authority = route.certificateAuthority ? undefined : this.found.get(this.fingerprints[route.url] ?? "");
      return authority ? { ...route, certificateAuthority: authority } : route;
    });
  }
  missing(routes: readonly Route[]): Route[] { return this.complete(routes).filter(route => !route.certificateAuthority && !!this.fingerprints[route.url]); }
  /** Asks the address itself when the certificate is still missing. The native
   * side refuses that connection whatever is presented, so nothing is sent. */
  async find(route: Route): Promise<void> {
    if (!this.missing([route]).length) return;
    const fingerprint = this.fingerprints[route.url]!, authority = await this.lookup(route.url, fingerprint);
    if (typeof authority !== "string" || authority.length > 4096 || certificateFingerprint(authority) !== fingerprint) throw new Error("tls_identity_mismatch");
    this.found.set(fingerprint, authority);
  }
  /** Before the first request over a scanned route. */
  async trust(route: Route, hubKey: string | undefined): Promise<void> {
    if (route.certificateAuthority || !this.fingerprints[route.url]) return;
    await this.find(route);
    rememberRouteTrust(this.complete([route]), hubKey);
  }
}

const remaining = (payload: PairingPayload, authorities: ScannedAuthorities): PairingPayload => {
  if (payload.kind !== "connect" || payload.v !== 2 || !payload.fingerprints) return payload;
  const { fingerprints, ...rest } = payload, missing = authorities.missing(payload.routes);
  return { ...rest, routes: authorities.complete(payload.routes), ...(missing.length ? { fingerprints: Object.fromEntries(missing.map(route => [route.url, fingerprints[route.url]!])) } : {}) };
};
/** A scanned code of a host this device already knows: its saved routes hold
 * the same certificate, so a changed address needs no extra connection. */
export const withKnownAuthorities = (payload: PairingPayload, known: readonly Route[]): PairingPayload => remaining(payload, new ScannedAuthorities(scannedFingerprints(payload), known));
/** Reads what is still missing from the given routes. `failed` names the
 * routes whose certificate could not be read; they must not be saved. */
export async function readAuthorities(payload: PairingPayload, routes: readonly Route[], lookup?: Lookup): Promise<{ payload: PairingPayload; failed: { route: Route; error: unknown }[] }> {
  const authorities = new ScannedAuthorities(scannedFingerprints(payload), [], lookup), errors = new Map<string, unknown>();
  await Promise.all(routes.map(route => authorities.find(route).catch((error: unknown) => { errors.set(route.url, error); })));
  return { payload: remaining(payload, authorities), failed: authorities.missing(routes).map(route => ({ route, error: errors.get(route.url) })) };
}
