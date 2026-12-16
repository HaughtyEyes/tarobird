import { expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { navigateDeepLink } from "../src/native.js";

it("opens Android conversation links even when the WebView URL parser loses the authority", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  const received = vi.fn((event: Event) => event.preventDefault());
  target.addEventListener("tarocub-navigate", received);
  const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
  const StandardUrl = URL;
  class AndroidWebViewUrl extends StandardUrl {
    override get hostname() {
      return this.protocol === "tarocub:" ? "" : super.hostname;
    }
    override get pathname() {
      return this.protocol === "tarocub:" ? `//${super.hostname}${super.pathname}` : super.pathname;
    }
  }
  vi.stubGlobal("URL", AndroidWebViewUrl);
  try {
    const host = `hub_${"a".repeat(64)}`;
    const link = `tarocub://conversation/conv_1?message=message-2&host=${host}`;
    expect(new URL(link).hostname).toBe("");
    expect(new URL(link).pathname).toBe("//conversation/conv_1");
    for (const invalid of [
      `tarocub://conversation/conv_1?message=invalid%2Fid&host=${host}`,
      "tarocub://conversation/conv_1?message=message-2&host=hub_invalid",
      "tarocub://conversation/conv_1/extra",
      "tarocub://conversation.evil/conv_1",
      "tarobird://conversation/conv_1",
    ]) expect(navigateDeepLink(invalid)).toBe(false);
    expect(received).not.toHaveBeenCalled();

    expect(navigateDeepLink(`  ${link}  `)).toBe(true);
    expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      detail: { conversationId: "conv_1", messageId: "message-2", hostId: host },
    }));
  } finally {
    platform.mockRestore();
    vi.unstubAllGlobals();
  }
});
