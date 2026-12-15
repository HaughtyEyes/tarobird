export type DesktopLayout = "modern" | "classic";

export const DEFAULT_DESKTOP_LAYOUT: DesktopLayout = "modern";

/** A foldable or tablet can have a desktop-sized viewport, including in a browser
 * reporting a desktop user agent. Keep the device's existing layout on rotation. */
export function isDesktopDevice(platform: string): boolean {
  return platform !== "ios" && platform !== "android"
    && !/Android|iPhone|iPad|iPod/.test(navigator.userAgent)
    && !(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function normalizeDesktopLayout(value: unknown): DesktopLayout {
  return value === "classic" ? "classic" : DEFAULT_DESKTOP_LAYOUT;
}

export const desktopLayoutOptions: readonly {
  id: DesktopLayout;
  label: string;
  description: string;
}[] = [
  {
    id: "modern",
    label: "新版界面（默认）",
    description: "左侧竖向导航栏与悬浮式会话工作区",
  },
  {
    id: "classic",
    label: "经典旧版（过渡）",
    description: "保留原有的顶部切换栏与贴边分栏布局",
  },
];
