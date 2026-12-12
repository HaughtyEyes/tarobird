import { Capacitor } from "@capacitor/core";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { HostResourcesSnapshot } from "../../../src/client-protocol/host-resources.js";
import type { HubConnection } from "../../src/connection.js";
import { setLocale } from "../../src/i18n.js";
import { ResourcesTriggerButton } from "../../src/ResourcesPanel.js";
import { WorkspaceRailFooter } from "../../src/WorkspaceRailFooter.js";
import "../../src/styles.css";
import "../../src/conversation-workspace.css";

const options = new URLSearchParams(location.search);
const platform = options.get("platform") ?? "darwin";
const locale = options.get("locale");
setLocale(locale === "en" || locale === "ja" ? locale : "zh");

type Host = "Alpha" | "Beta";
const requests: { host: Host; route: string; signal?: AbortSignal | null; resolve: (value: unknown) => void; reject: (reason: Error) => void }[] = [];
const opened: string[] = [];

if (platform === "darwin" || platform === "win32") {
  window.tarobotDesktop = {
    version: 1,
    engine: "electron",
    platform,
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      if (command === "desktop_open_url" && typeof args?.url === "string") opened.push(args.url);
      return undefined as T;
    },
    async openSocket() {},
    on: () => () => {},
  };
} else {
  Capacitor.getPlatform = () => platform;
}

let hidden = false;
Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

const fixture = {
  requests: () => requests.map(({ host, route, signal }) => ({ host, route, aborted: signal?.aborted })),
  respond: (index: number, value: unknown) => requests[index]!.resolve(value),
  fail: (index: number) => requests[index]!.reject(new Error("fixture-disconnected")),
  hide: (value: boolean) => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  },
  opened,
};
declare global {
  interface Window { cliUpdatesFooterFixture: typeof fixture }
}
window.cliUpdatesFooterFixture = fixture;

function fixtureConnection(host: Host): HubConnection {
  const resources: HostResourcesSnapshot = {
    v: 1, sampledAt: Date.now(), canStop: false, platform,
    summary: {
      totalCpuPercent: 7.5, totalMemoryBytes: 268435456, hostCpuPercent: 7.5, hostMemoryBytes: 268435456,
      appCpuPercent: 0, appMemoryBytes: 0, engineCpuPercent: 0, engineMemoryBytes: 0, activeTasks: 0, processCount: 1,
    },
    history: [], selfProcesses: [], bots: [], unattributed: [],
  };
  return {
    state: {
      status: "online",
      user: { id: "fixture", role: options.has("member") ? "member" : "owner" },
      cliUpdatesAvailable: options.has("legacy") ? undefined : true,
      hostResourcesAvailable: true,
    },
    isReadOnly: options.has("readOnly"),
    subscribe: () => () => {},
    http: (route: string, init?: RequestInit) => new Promise((resolve, reject) => {
      // Deliberately let the old Host resolve after abort to exercise the UI's ownership check.
      requests.push({ host, route, signal: init?.signal, resolve, reject });
    }),
    hostResources: async () => ({ ...resources, sampledAt: Date.now() }),
  } as unknown as HubConnection;
}

const hosts = { Alpha: fixtureConnection("Alpha"), Beta: fixtureConnection("Beta") };

function Fixture() {
  const [host, setHost] = useState<Host>("Alpha");
  const connection = hosts[host];
  return (
    <>
      <button type="button" onClick={() => setHost(name => name === "Alpha" ? "Beta" : "Alpha")}>Switch host</button>
      <div className="conversation-workspace-rail" style={{ width: Number(options.get("width") ?? 310), flex: "none" }}>
        <WorkspaceRailFooter
          hostName={host}
          connection={connection}
          resources={options.has("noResources") ? undefined : <ResourcesTriggerButton connection={connection} open={false} onOpen={() => {}}/>}
        />
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Fixture/></StrictMode>);
