import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/mobile-im.css";
import "../../src/mobile-shell.css";
import "../../src/safe-area.css";
import "../../src/viewport.css";
import "../../src/message-images.css";
import "../../src/expressive-themes.css";
import "../../src/cli-typography.css";
import "../../src/bot-name.css";
import "../../src/layout-density.css";
import "../../src/quoted-reply.css";
import "../../src/motion.css";
import "../../src/porcelain-details.css";
import "../../src/desktop-window-chrome.css";
import "../../src/desktop-shell-modern.css";
import "../../src/ios-adaptive.css";
import { createRoot } from "react-dom/client";
import { cloudflareCommands, HOST_CLOUDFLARE_PATH } from "../../../src/client-protocol/cloudflare.js";
import { HOST_ROUTES_PATH, type HostRoutesView } from "../../../src/client-protocol/host-routes.js";
import { applyAppearance } from "../../src/appearance.js";
import { HubConnection } from "../../src/connection.js";
import { setLocale, type Locale } from "../../src/i18n.js";
import { NetworkManager } from "../../src/NetworkManager.js";
import { NetworkPageContext } from "../../src/network-page.js";
import { PreferencesPanel } from "../../src/PreferencesPanel.js";
import { RuntimeHostContext } from "../../src/RuntimeHost.js";
import { ClientCache, type Route } from "../../src/storage.js";

// Real settings, network page and route forms. Only the host's answers, the
// saved identity and the desktop App's own calls are replaced.
const params = new URLSearchParams(location.search), local = params.has("local"), offline = params.has("offline");
const key = `MCowBQYDK2VwAyEA${"a".repeat(42)}Y=`, lan: Route = { name: "Direct", url: "https://192.168.1.30:8788" }, vpn: Route = { name: "Tailscale", url: "https://100.64.0.1:8788" };
const saved: Route[] = local ? [{ name: "Direct", url: "http://127.0.0.1:8788" }] : params.has("many") ? [lan, vpn, { name: "VPS", url: "https://relay-a.example.com" }, { name: "Cloudflare", url: "https://hub.example.com" }, { name: "VPS", url: "https://relay-b.example.com", label: "备用" }] : [lan, vpn];
const state = { saves: [] as Route[][], wakes: [] as string[], reads: [] as string[], hold: false, release: undefined as (() => void) | undefined, resumed: 0,
  view: { v: 1, hostPublicKey: key, routes: [{ source: "managed", route: lan }], local: { lan: { enabled: true, listening: true }, tailscale: { enabled: false, listening: false } }, notices: [], observedAt: 1 } as unknown as HostRoutesView,
  cloudflare: { v: 1, installed: true, version: "cloudflared version 2026.1.0", running: false, mode: "named", protocol: "http2", origins: [] as string[], loopbackTarget: "http://127.0.0.1:8790", commands: cloudflareCommands("http://127.0.0.1:8790") } };
if (!params.has("web")) Object.assign(window, { tarobotDesktop: { version: 1, engine: "electron", platform: "darwin", on: () => () => {}, openSocket: async () => {}, invoke: async (command: string) => {
  if (command === "desktop_host") return local ? { running: true, publicKey: key } : { running: false };
  if (command.includes("wake")) { state.wakes.push(command); return null; }
  return null;
} } });
setLocale((params.get("locale") ?? "zh") as Locale);
applyAppearance({ theme: "light", palette: "mono", monoAccent: "warm-gray", animations: true });
async function main() {
  const cache = new ClientCache(`computer-routes-${crypto.randomUUID()}`);
  const connection = new HubConnection({ deviceId: "fixture", name: "Mac mini", publicKey: "fixture", hubPublicKey: key, routes: saved }, cache);
  await cache.saveIdentity(connection.identity);
  connection.start = async () => {}; connection.resume = () => { state.resumed++; };
  const host = { publicKey: key, name: "Mac mini", routes: [] as Route[], state: "active" as const, revoked: false };
  connection.state = { ...connection.state, status: offline ? "offline" : "online", error: offline ? "连接超时，正在重试。" : undefined, latency: offline ? undefined : 3, route: offline ? undefined : lan,
    routeHealth: local ? [] : [{ url: vpn.url, status: "unreachable", reason: "timeout" }], user: { id: "owner", name: "Owner", role: "owner" }, bots: [],
    networkAvailable: true, hostRoutesAvailable: local, cloudflareRoutesAvailable: local, network: { host, sync: "standalone", lastSyncedAt: 0 } } as typeof connection.state;
  const publish = (next: Partial<typeof connection.state>) => (connection as unknown as { update(value: object): void }).update(next);
  connection.http = (async (path: string) => {
    state.reads.push(path);
    if (path === HOST_ROUTES_PATH) return structuredClone(state.view);
    if (path === HOST_CLOUDFLARE_PATH) return structuredClone(state.cloudflare);
    if (path === "/api/devices") return [];
    throw Error(`fixture_unhandled_${path}`);
  }) as typeof connection.http;
  connection.refreshNetwork = async () => connection.state.network;
  connection.updateRoutes = (async (routes: Route[]) => {
    state.saves.push(routes); if (state.hold) await new Promise<void>(resolve => { state.release = resolve; });
    (connection as unknown as { identity: object }).identity = { ...connection.identity, routes }; publish({});
  }) as typeof connection.updateRoutes;
  const entry = { host: { id: "mini", registrationId: "mini", publicKey: key, name: "Mac mini", deviceId: "fixture", state: "ready", createdAt: 1 }, connection } as never;
  Object.assign(window, { routesFixture: { state, connection, publish } });
  const root = createRoot(document.getElementById("root")!);
  root.render(<RuntimeHostContext.Provider value="Mac mini"><NetworkPageContext.Provider value={page => <NetworkManager page={page} entries={[entry]} localHostKey={local ? key : undefined} close={() => {}} addHost={() => {}} manageConnections={() => {}} onChanged={() => {}}/>}>
    <PreferencesPanel connection={connection} preferences={await cache.preferences()} update={() => {}} close={() => root.render(<p>closed</p>)} forget={async () => {}} initialSection="network"/>
  </NetworkPageContext.Provider></RuntimeHostContext.Provider>);
}
void main();
