import { secureWebPreferences } from './security.mjs';

// Electron paints hover backgrounds over the entire native button height.
// Keep the controls compact independently of the 48px app header.
export const WINDOWS_CAPTION_HEIGHT = 32;

/** BrowserWindow constructor options for the main TaroBird desktop window. */
export function desktopWindowOptions({ title = 'TaroBird', preload, session, production = false, platform = process.platform, icon }) {
  // Electron's y is the top of the 14px controls, not the legacy Tauri anchor.
  // Centre them at y=24, alongside the 48px desktop conversation header.
  return {
    title,
    width: 1200,
    height: 820,
    minWidth: 600,
    minHeight: 480,
    // Keep Windows/Linux native caption controls; reveal the menu only with Alt.
    autoHideMenuBar: platform === 'win32' || platform === 'linux',
    ...(platform === 'linux' && icon ? { icon } : {}),
    show: false,
    backgroundColor: '#f6f6f6',
    // Draw the app header beneath a Windows caption overlay. Keep the system
    // resize frame, shadow, system menu and minimize/maximize/close controls.
    ...(platform === 'win32' ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: { height: WINDOWS_CAPTION_HEIGHT, color: '#00000000', symbolColor: '#252525' },
    } : {}),
    // No acceptFirstMouse on macOS: the click that activates the window stays
    // with AppKit, so it never reaches the page or a paused remote screen.
    // macOS Tahoe 14px buttons with 9px spacing span 60px (x 9..69), centering
    // symmetrically inside the 78px modern navigation rail (9px left / 9px right).
    ...(platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 9, y: 17 } } : {}),
    webPreferences: { ...secureWebPreferences(preload, session), devTools: !production, backgroundThrottling: false },
  };
}
