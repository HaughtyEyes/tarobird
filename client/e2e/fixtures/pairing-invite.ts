import { expect, type Page } from "@playwright/test";
import type { HubServer } from "../../../src/hub/server.js";
import { enrollTrusted, issueInvite, sessionFor, pairingRequestId, testDevice, type TestDevice } from "../../../tests/helpers/pairing-invite.js";
import { pairingLink, type PairingPayload } from "../../src/pairing-link.js";

const issuers = new WeakMap<HubServer, Promise<{ device: TestDevice; requestId: string }>>(), retired = new WeakMap<HubServer, number>();
/** A real, explicitly trusted fixture owner issues the same bounded invitation
 * as production. Test setup does not weaken public /api/pair or mutate requests. */
export async function fixtureInvitation(hub: HubServer) {
  let owner = issuers.get(hub);
  if (!owner) { const round = retired.get(hub) ?? 0, device = testDevice(round ? `pairing_fixture_owner_${round + 1}` : "pairing_fixture_owner", "Fixture invitation issuer"); owner = enrollTrusted(hub.auth, device).then(() => ({ device, requestId: pairingRequestId() })); issuers.set(hub, owner); }
  const issuer = await owner;
  return issueInvite(hub.auth, await sessionFor(hub.auth, issuer.device), { requestId: issuer.requestId });
}
/** The issuer is a paired device like any other. A host that wants to leave its
 * network waits for it, so a test revokes it as an owner would; the next
 * invitation comes from a newly paired issuer. */
export async function retireInvitationIssuer(hub: HubServer) {
  const issuer = await issuers.get(hub);
  if (!issuer) return;
  issuers.delete(hub); retired.set(hub, (retired.get(hub) ?? 0) + 1);
  await hub.auth.revoke(issuer.device.deviceId, "local-owner");
}
/** Import through the visible paste flow, retaining any device name already
 * entered by the test. Approval remains the caller's separate explicit step. */
export async function preparePairing(page: Page, hub: HubServer, routes?: Extract<PairingPayload, { kind: "connect" }>["routes"]) {
  const invitation = await fixtureInvitation(hub);
  const address = page.getByLabel("Hub 地址", { exact: true });
  const url = await address.isVisible() ? (await address.inputValue()) || hub.url : hub.url;
  const certificate = Array.isArray(hub.options.tls?.cert) ? hub.options.tls.cert[0] : hub.options.tls?.cert;
  const certificateAuthority = typeof certificate === "string" || Buffer.isBuffer(certificate) ? Buffer.from(certificate).toString("utf8").replace(/-----[^-]+-----/g, "").replace(/\s/g, "") : undefined;
  const payload: Extract<PairingPayload, { kind: "connect" }> = { v: 1, kind: "connect", hubPublicKey: hub.auth.publicKey, invite: invitation.invite,
    routes: routes ?? [{ name: "Direct", url, ...(certificateAuthority ? { certificateAuthority } : {}) }] };
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  const inline = await page.locator(".pairing-desktop-connect").isVisible();
  const input = page.getByLabel(inline ? "连接信息" : "配对信息", { exact: true });
  await expect(input).toBeVisible();
  await input.fill(pairingLink(payload));
  if (!inline) await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "粘贴配对信息", exact: true })).toBeHidden();
  return invitation;
}
