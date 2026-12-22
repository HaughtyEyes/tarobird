import { Capacitor } from "@capacitor/core";
import type { HubConnection } from "./connection.js";
import { maintainPushBinding, PUSH_FOREGROUND_EVENT, type SystemPushDevice } from "./push-maintenance.js";
import { currentSystemPushToken, observeSystemPushToken, cancelSystemPushTokenRead } from "./native-push-token.js";
import { withUnifiedChange, pushScopeFor } from "./unifiedpush.js";
import { systemPushSubscription } from "./apns-topic.js";
import { maintainOfficialPush, officialPushBusy, settleDisabledOfficialPush } from "./official-push.js";
import { runtimeHostId } from "./runtime-host-id.js";
const owners = new Set<() => void>();
export function stopSystemPushMaintenance(): void { for (const stop of [...owners]) stop(); cancelSystemPushTokenRead(); }
/** One read of the Host's settings decides how its APNs route is maintained. */
function apnsDevice(connection: HubConnection): Pick<SystemPushDevice, "reading" | "official" | "subscription"> {
  let state: unknown;
  return {
    reading: () => {
      const key = connection.identity?.hubPublicKey; if (!key) return async () => undefined;
      const hostId = runtimeHostId(key), seenAt = Date.now(), busy = officialPushBusy(hostId);
      return async () => { if (!busy) await settleDisabledOfficialPush(hostId, seenAt); };
    },
    official: async (token, revision, signal, stopped) => {
      state = await connection.http("/api/notifications", { signal: signal() });
      return !stopped.aborted && await maintainOfficialPush(connection, state, token, revision, stopped);
    },
    subscription: token => systemPushSubscription("apns", token, async () => state),
  };
}
export function maintainSystemPush(connection: HubConnection): () => void {
  if (!Capacitor.isNativePlatform()) return () => undefined;
  const provider = Capacitor.getPlatform() === "ios" ? "apns" : "fcm";
  const dispose = maintainPushBinding(connection, { provider, token: currentSystemPushToken, observe: observeSystemPushToken, ...(provider === "apns" ? apnsDevice(connection) : {}) },
    (changed) => { window.addEventListener(PUSH_FOREGROUND_EVENT, changed); return () => window.removeEventListener(PUSH_FOREGROUND_EVENT, changed); },
    provider === "fcm" ? (work) => withUnifiedChange(pushScopeFor(connection), work) : undefined);
  const stop = () => { owners.delete(stop); dispose(); }; owners.add(stop); return stop;
}
