import { Capacitor, registerPlugin } from "@capacitor/core";
import { z } from "zod";
import { removeListenerSafely } from "./listener-scope.js";

/** `verification` events carry no data: the code is only handed out to a caller
 * that names the exact Host, grant and attempt it is waiting for. */
type OfficialPushPlugin = {
  verification(target: VerificationTarget): Promise<unknown>;
  revoke(input: { hostId: string; grant: string; revoke: string }): Promise<unknown>;
  addListener(event: "verification", listener: () => void): Promise<{ remove(): Promise<void> }>;
};
const plugin = registerPlugin<OfficialPushPlugin>("TaroBirdOfficialPush");

export type VerificationTarget = { hostId: string; grant: string; attempt: string };
export type Verification = VerificationTarget & { v: 1; code: string; revoke: string };
const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const verificationSchema = z.object({ v: z.literal(1), hostId: z.string().regex(/^hub_[0-9a-f]{64}$/), grant: opaque, attempt: opaque, code: opaque, revoke: opaque }).strict();
const revokeResultSchema = z.object({ ok: z.boolean(), status: z.number().int().optional() });

export const officialPushSupported = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";

/** The verification for exactly this operation, or undefined. Anything about
 * another Host, grant or attempt is not an answer to it. */
export async function readVerification(target: VerificationTarget): Promise<Verification | undefined> {
  const parsed = verificationSchema.safeParse((await plugin.verification(target) as { verification?: unknown } | undefined)?.verification);
  if (!parsed.success) return undefined;
  const { hostId, grant, attempt } = parsed.data;
  return hostId === target.hostId && grant === target.grant && attempt === target.attempt ? parsed.data : undefined;
}
export async function observeVerification(arrived: () => void): Promise<() => void> {
  const listener = await plugin.addListener("verification", arrived);
  return () => removeListenerSafely(() => listener.remove());
}
/** Sent by the App itself to the push service's fixed address, so it also works
 * for a Host that is offline or already removed. */
export async function withdrawGrant(input: { hostId: string; grant: string; revoke: string }): Promise<{ ok: boolean; status?: number }> {
  return revokeResultSchema.parse(await plugin.revoke(input));
}
