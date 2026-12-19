/** Actions that leave settings (pairing another host, reading a blocked host's
 * history) must pass through its unsaved-draft guard before navigating. */
export type NetworkNavigationGuard = (navigate: () => void) => void;
/** Opens 「设备与网络」, or one computer's own page there. */
export type OpenNetwork = (computer?: string) => void;
