import React from "react";
import { createRoot } from "react-dom/client";
import { NotificationSettings } from "../../src/NotificationSettings.js";
import { RuntimeHostContext } from "../../src/RuntimeHost.js";
import { nativeState, plugins } from "./notification-readiness-core.js";
import { pushScopeFor } from "../../src/unifiedpush.js";
import { setLocale } from "../../src/i18n.js";
import { maintainSystemPush } from "../../src/system-push.js";
import { maintainPushBinding } from "../../src/push-maintenance.js";
import { runtimeHostId } from "../../src/runtime-host-id.js";
import { allGrants, forgetGrant, saveGrant } from "../../src/official-push-store.js";
import { HubHttpError } from "../../src/http-error.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/mobile-im.css";
import "../../src/mobile-shell.css";
import "../../src/bot-name.css";
const params = new URLSearchParams(location.search);
const subscribers = new Set<() => void>();
const configured = params.get("configured") !== "false";
const customization = params.get("customization") !== "false";
const botFilter = params.get("botFilter") === null ? customization : params.get("botFilter") !== "false";
const botsParam = params.get("bots");
const sampleBots = botsParam === "none" ? [] : botsParam === "many"
  ? Array.from({ length: 9 }, (_, i) => ({
      id: `bot_${i + 1}`,
      name: `Bot ${i + 1}`,
      engine: i % 3 === 0 ? "claude" : i % 3 === 1 ? "codex" : "gemini",
      model: i % 3 === 0 ? "claude-sonnet-4-6" : i % 3 === 1 ? "gpt-5.4" : "gemini-2.5-pro",
      effort: "",
      online: 1,
    }))
  : [
      { id: "bot_atlas", name: "Atlas", engine: "claude", model: "claude-sonnet-4-6", effort: "", online: 1 },
      { id: "bot_codex", name: "Codex Runner", engine: "codex", model: "gpt-5.4", effort: "", online: 1 },
      { id: "bot_research", name: "Research", engine: "gemini", model: "", effort: "", online: 0 },
    ];
// "off" | "active" | "renew": a Host that uses the TaroBird push service for iOS.
const official = params.get("official") as "off" | "active" | "renew" | null;
const initialMutedBots = params.get("mutedBots")?.split(",").filter(Boolean) ?? [];
const state = { customization, ...(botFilter ? { botFilter: true, mutedBots: initialMutedBots } : {}), preferences: { enabled: params.get("enabled") !== "false", quietStart: "", quietEnd: "", timeZone: "Asia/Shanghai" }, providers: { apns: configured && !official, fcm: configured, unifiedpush: configured, webpush: false }, ...(official ? { officialPush: { apns: { v: 1, state: official, ...(official === "off" ? {} : { leaseUntil: Date.now() + 40 * 86_400_000 }) } } } : configured && params.get("apnsTopics") !== "none" ? { apnsTopics: params.get("apnsTopics")?.split(",") ?? ["com.tarobot.client"] } : {}) };
const fixture = { holdVerification: false, officialError: {} as { start?: string; confirm?: string }, started: undefined as any, revokes: [] as any[], revokeFails: false, holdSystem: false, systemReleases: [] as (() => void)[], holdPreferences: false, rejectPreferences: false, preferenceReleases: [] as (() => void)[], holdBots: false, rejectBots: false, botReleases: [] as (() => void)[], fail: false, failSettings: false, hold: false, holdLocal: false, holdPatch: false, patchReleases: [] as (() => void)[], localReleases: [] as (() => void)[], releases: [] as (() => void)[], writes: [] as any[], binding: { provider: nativeState.platform === "ios" ? "apns" : "fcm", revision: "fixture-1", enabled: true, subscribed: params.get("subscribed") !== "false" } as any };
const connection = { cache: { databaseName: "fixture" }, state: { status: "online", bots: sampleBots, notifications: state }, identity: { hubPublicKey: "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", deviceId: "phone" },
  subscribe(listener: () => void) { subscribers.add(listener); return () => subscribers.delete(listener); },
  async refreshNotificationPreferences() { this.state = { ...this.state, notifications: { ...this.state.notifications } }; subscribers.forEach(f => f()); return this.state.notifications; },
  async http(route: string, init: RequestInit = {}) {
    const method = init.method ?? "GET";
    if (method !== "GET") fixture.writes.push({ route, method, body: JSON.parse(String(init.body)) });
    if (route === "/api/push/official/start") {
      const body = fixture.started = JSON.parse(String(init.body));
      if (fixture.officialError.start) throw new HubHttpError(503, fixture.officialError.start);
      if (body.expectedRevision && body.expectedRevision !== fixture.binding.revision) throw new HubHttpError(409, "push_binding_changed");
      if (!fixture.holdVerification) verification.deliver();
      return { ok: true };
    }
    if (route === "/api/push/official/confirm") {
      if (fixture.officialError.confirm) throw new HubHttpError(409, fixture.officialError.confirm);
      const body = JSON.parse(String(init.body)); if (body.attempt !== fixture.started.attempt || body.code !== verification.code) throw new HubHttpError(409, "push_challenge_expired");
      const leaseUntil = Date.now() + 60 * 86_400_000;
      fixture.binding = { ...fixture.binding, provider: "apns", subscribed: true, revision: "verified" }; this.setOfficial({ v: 1, state: "active", leaseUntil });
      return { ok: true, leaseUntil };
    }
    if (route === "/api/push") {
      if (method === "PATCH") { if (fixture.holdPatch) { fixture.holdPatch = false; await new Promise<void>(r => fixture.patchReleases.push(r)); } const body = JSON.parse(String(init.body)); if (!fixture.binding.enabled || fixture.binding.provider !== body.provider || fixture.binding.revision !== body.expectedRevision) throw { status: 409 }; fixture.binding.subscribed = true; fixture.binding.revision += "next"; return {}; }
      if (method === "PUT") { fixture.binding = { ...fixture.binding, provider: JSON.parse(String(init.body)).provider, subscribed: true, revision: "registered" }; return {}; }
      if (fixture.fail) throw new Error("fixture_failure");
      const snapshot = { ...fixture.binding };
      if (fixture.hold) await new Promise<void>(resolve => fixture.releases.push(resolve));
      return snapshot;
    }
    if (route === "/api/notifications/bots" && method === "PUT") {
      if (fixture.holdBots) await new Promise<void>(resolve => fixture.botReleases.push(resolve));
      if (fixture.rejectBots) throw new Error("bots_write_failed");
      const nextMuted = [...new Set<string>(JSON.parse(String(init.body)).mutedBotIds ?? [])].sort();
      this.acceptNotificationMutedBots(nextMuted);
      return { ok: true, mutedBots: nextMuted };
    }
    if (method === "PUT") { if (fixture.holdPreferences) await new Promise<void>(resolve => fixture.preferenceReleases.push(resolve)); if (fixture.rejectPreferences) throw new Error("preferences_write_failed"); fixture.binding.enabled = JSON.parse(String(init.body)).enabled; if (official && !fixture.binding.enabled) { fixture.binding.subscribed = false; this.setOfficial({ v: 1, state: "off" }); } this.acceptNotificationPreferences(JSON.parse(String(init.body))); }
    if (fixture.failSettings) throw new Error("settings_failure");
    return this.state.notifications;
  },
  setOfficial(apns: unknown) { this.state = { ...this.state, notifications: { ...this.state.notifications, officialPush: { apns } } as typeof state }; },
  acceptNotificationPreferences(value: typeof state.preferences) { this.state = { ...this.state, notifications: { ...this.state.notifications, preferences: value } }; subscribers.forEach(f => f()); },
  acceptNotificationMutedBots(mutedBots: string[]) { this.state = { ...this.state, notifications: { ...this.state.notifications, mutedBots: [...new Set(mutedBots)].sort() } }; subscribers.forEach(f => f()); },
};
const hostId = runtimeHostId(connection.identity.hubPublicKey);
/** The phone's side of the push service: what iOS would hand to the App. */
const verification = { code: "C".repeat(43), revoke: "R".repeat(43), listeners: new Set<() => void>(), arrived: [] as any[],
  deliver(change: object = {}) { const { grant, attempt } = fixture.started; this.arrived.push({ v: 1, hostId, grant, attempt, code: this.code, revoke: this.revoke, ...change }); this.listeners.forEach(f => f()); } };
plugins.TaroBirdOfficialPush = {
  addListener: async (_event: string, listener: () => void) => { verification.listeners.add(listener); return { remove: async () => { verification.listeners.delete(listener); } }; },
  verification: async (target: any) => { const index = verification.arrived.findIndex(item => item.grant === target.grant && item.attempt === target.attempt); return index < 0 ? {} : { verification: verification.arrived.splice(index, 1)[0] }; },
  revoke: async (input: any) => { fixture.revokes.push(input); if (fixture.revokeFails) return { ok: false, status: 503 }; return { ok: true }; },
};
for (const item of await allGrants()) await forgetGrant(item.grant);
// This phone turned alerts on earlier, unless the test says its record is gone.
if (official && state.preferences.enabled && params.get("granted") !== "false") await saveGrant({ grant: "G".repeat(43), hostId, revoke: verification.revoke, phase: "live", tokenHash: bytesToHex(sha256(utf8ToBytes(nativeState.token))), until: Date.now() + 60 * 86_400_000, liveAt: Date.now() - 1000, tries: 0, nextAt: 0 });
let local: any = { ...pushScopeFor(connection as any), schemaVersion: 2 };
const openSystemSettings = async () => { nativeState.calls.push("settings"); if (fixture.holdSystem) await new Promise<void>(resolve => fixture.systemReleases.push(resolve)); if (nativeState.settingsFail) throw new Error("settings_unavailable"); };
plugins.TaroBotNotificationSettings = { open: openSystemSettings };
plugins.App = { getInfo: async () => ({ id: params.get("app") ?? "com.tarobot.client" }) };
plugins.TaroCubShareInbox = { openNotificationSettings: openSystemSettings, pushTokenSnapshot: async () => ({ revision: nativeState.revision, token: nativeState.token }) };
plugins.TaroCubUnifiedPush = {
 register: async () => { local = { ...local, phase: "active", registrationId: "registration-new", distributor: "ntfy", endpoint: "https://ntfy.example.test/abcdefghijklmnop", keys: {p256dh: "p".repeat(88), auth: "a".repeat(22)} }; return local; },
 confirmRegistration: async () => { local.confirmed = true; },
 beginUnregister: async () => ({ ...local }),
 unregister: async () => { local = { ...pushScopeFor(connection as any), schemaVersion: 2 }; },
 addListener: async () => ({remove: async () => {}}),
 notificationStatus: async () => { nativeState.calls.push("status"); if (nativeState.old) throw { code: "UNIMPLEMENTED" }; return { appEnabled: nativeState.appEnabled, channel: nativeState.channel, soundEnabled: nativeState.soundEnabled, vibrationEnabled: nativeState.vibrationEnabled }; },
 openNotificationSettings: openSystemSettings,
 state: async (scope: any) => { nativeState.calls.push(scope.migrateLegacy ? "MIGRATE" : "state"); const snapshot = { ...local }; if (fixture.holdLocal) { fixture.holdLocal = false; await new Promise<void>(r => fixture.localReleases.push(r)); } return snapshot; },
 distributors: async () => ({ distributors: [{ id: "ntfy", name: "ntfy" }] }),
 registerFirebase: async () => { nativeState.calls.push("TOKEN"); if (nativeState.holdToken) await new Promise<void>(resolve => nativeState.releases.push(resolve)); return { token: nativeState.token }; },
};
if (["macos", "windows"].includes(nativeState.platform)) {
  Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string, args?: { request?: boolean }) => {
    nativeState.calls.push(command); nativeState.desktopCalls.push({ command, args: args && JSON.parse(JSON.stringify(args)) });
    if (command === "desktop_notifications_supported") return true;
    if (command === "desktop_notification_permission") {
      nativeState.calls.push(args?.request ? "permission-request" : "permission-read");
      const error = args?.request ? params.get("requestError") : nativeState.readError ?? params.get("permissionError");
      if (error) throw error;
      if (args?.request && nativeState.afterRequest) { nativeState.permission = nativeState.afterRequest; nativeState.afterRequest = undefined; }
      return nativeState.permission;
    }
    if (command === "desktop_notification_diagnostics") { if (nativeState.diagnostics === undefined) throw new Error("unknown_desktop_command"); return nativeState.diagnostics; }
    if (command === "desktop_notification_shortcut") { if (nativeState.shortcutFail) throw new Error("native_notification_registration_failed"); nativeState.readError = ""; return null; }
    if (command === "desktop_notification_settings") return openSystemSettings();
    if (nativeState.settingsFail) throw new Error("settings_unavailable");
  } } });
  if (nativeState.platform === "windows") Object.defineProperty(navigator, "userAgent", { value: "Windows notification fixture", configurable: true });
}
const root = createRoot(document.getElementById("root")!);
function render() { root.render(<RuntimeHostContext.Provider value="Mac mini"><main className="settings-content" style={{ margin: "24px auto", width: `min(100%, ${["macos", "windows"].includes(nativeState.platform) ? "760px" : "420px"})`, height: "auto", overflow: "visible", padding: "24px" }}><section><NotificationSettings connection={connection as any}/></section></main></RuntimeHostContext.Provider>); }
document.documentElement.dataset.theme = params.get("theme") ?? "light";
document.body.style.overflow = "auto";
setLocale(params.get("lang") === "en" ? "en" : params.get("lang") === "ja" ? "ja" : "zh"); render();
Object.assign(window, { readinessFixture: { connection, verification, grants: allGrants, nativeState, fixture, setLocale, unmount: () => root.unmount(), setLocal(value: any) { local = { ...local, ...value }; }, publish() { connection.state = { ...connection.state }; subscribers.forEach(f => f()); }, foreground() { window.dispatchEvent(new Event("tarocub:push-foreground")); },
 startNativeMaintenance: () => maintainSystemPush(connection as any), startMaintenance: () => maintainPushBinding(connection as any, { provider: nativeState.platform === "ios" ? "apns" : "fcm", token: async () => { nativeState.calls.push("MAINTENANCE TOKEN"); return nativeState.token; }, observe: () => () => {} }, () => () => {}) } });
