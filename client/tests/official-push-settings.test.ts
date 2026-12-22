import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationState } from "../src/notifications.js";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios" }, registerPlugin: () => ({}) }));
const { enableBlocker } = await import("../src/NotificationSettings.js");
const { notificationErrorText, officialPushErrorText } = await import("../src/NotificationReadiness.js");
const { setLocale } = await import("../src/i18n.js");

const none = { apns: false, fcm: false, webpush: false, unifiedpush: false };
const official = { apns: { v: 1, state: "off" } } as const;
const state = (providers: Partial<NotificationState["providers"]>, officialPush?: NotificationState["officialPush"], apnsTopics?: string[]) =>
  ({ preferences: { enabled: false, quietStart: "", quietEnd: "", timeZone: "UTC" }, providers: { ...none, ...providers }, ...(officialPush ? { officialPush } : {}), ...(apnsTopics ? { apnsTopics } : {}) }) as NotificationState;
const app = "com.tarobot.client";
afterEach(() => setLocale("zh"));

describe("official iPhone push", () => {
  it("needs no setup once the Host offers it, on iOS only", () => {
    // The contract keeps `providers.apns` false and lists no topics in this mode.
    expect(enableBlocker("ios", state({}, official), undefined, app)).toBeUndefined();
    expect(enableBlocker("ios", state({}, official))).toBeUndefined();
    expect(enableBlocker("android", state({}, official), false)).toMatchObject({ title: "手机通知尚未接通", detail: expect.stringContaining("这台主机尚未接通手机通知服务") });
  });

  it("tells an App the service cannot reach to install the released one", () => {
    const blocker = enableBlocker("ios", state({}, official), undefined, "com.example.other")!;
    expect(blocker.title).toBe("此 App 版本无法接收推送"); expect(blocker.detail).not.toMatch(/APNs|Hub/);
  });

  it("explains a Host without any iPhone route neutrally, without provider jargon", () => {
    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale); const blocker = enableBlocker("ios", state({}), undefined, app)!;
      expect(blocker.recheck).toBe(true); expect(blocker.title + blocker.detail).not.toMatch(/APNs|Hub/);
      expect(blocker.detail).toContain({ zh: "如果已是最新版", en: "already up to date", ja: "すでに最新の場合" }[locale]);
    }
  });

  it("keeps self-managed APNs and UnifiedPush guidance", () => {
    expect(enableBlocker("ios", state({ apns: true }, undefined, [app]), undefined, app)).toBeUndefined();
    expect(enableBlocker("ios", state({ apns: true }, undefined, ["com.example.other"]), undefined, app)!.detail).toContain("APNs");
    expect(enableBlocker("ios", state({ apns: true }), undefined, app)!.detail).toContain("请先更新主机");
    expect(enableBlocker("android", state({ unifiedpush: true }), false)).toMatchObject({ detail: expect.stringContaining("通知连接选项"), recheck: false });
    expect(enableBlocker("android", state({ fcm: true }), false)).toBeUndefined();
  });

  it("explains every known reason in each language and never shows its internal code", () => {
    const reasons = ["push_gateway_unavailable", "push_gateway_busy", "push_token_rejected", "push_clock_skew", "push_challenge_expired", "push_binding_changed", "push_subscription_not_allowed", "push_verification_timeout", "push_verification_cancelled", "push_client_outdated"];
    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale);
      const texts = reasons.map(reason => officialPushErrorText(new Error(reason)));
      for (const text of texts) { expect(text).toBeTruthy(); expect(text).not.toMatch(/push_/); if (locale === "en") expect(text).not.toMatch(/[\u4e00-\u9fff]/); }
      expect(new Set(texts).size).toBe(reasons.length);
    }
    setLocale("zh");
    // A limited silent push asks the user to try later; nothing retries by itself.
    expect(officialPushErrorText(new Error("push_verification_timeout"))).toMatch(/过一会儿再试/);
    expect(officialPushErrorText(new Error("other"))).toBeUndefined(); expect(notificationErrorText(new Error("other"))).toBe("other"); expect(notificationErrorText("x")).toBe("设置失败");
  });
});
