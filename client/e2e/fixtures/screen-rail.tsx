import { useState } from "react";
import type { HubConnection } from "../../src/connection.js";
import { MobileHome } from "../../src/MobileHome.js";
import { createMobileInboxStore } from "../../src/mobile-inbox-store.js";
import { useMobileScreenShortcut } from "../../src/MobileScreenShortcut.js";
import "../../src/hosts.css";

const noop = () => {};
export function RailFixture({ connection, params }: { connection: HubConnection; params: URLSearchParams }) {
  const [inbox] = useState(createMobileInboxStore);
  const [filter, setFilter] = useState(params.get("filter") ?? "");
  const [targets] = useState(() => {
    const requested: string[] = [];
    Object.assign(window, { screenTargets: requested });
    return ["Office", "Studio"].slice(0, params.has("multi") ? 2 : 1).map((name, index) => ({
      id: name, name, connection: {
        ...connection, state: { ...connection.state, hostPlatform: index ? "win32" : "darwin", status: params.get("offline") === name ? "offline" : "online" },
        identity: { ...connection.identity, hubPublicKey: name, deviceId: "phone" },
        subscribe: () => noop,
        screenOpen: (input: Parameters<HubConnection["screenOpen"]>[0]) => { requested.push(name); return connection.screenOpen(input); },
      } as unknown as HubConnection,
    }));
  });
  const shortcut = useMobileScreenShortcut(true, targets);
  return <div className="app-shell">
    <MobileHome hosts={[]} activeHostId="Office" registeredHostCount={targets.length} hostFilterOptions={targets}
      hostFilter={filter} changeHostFilter={setFilter} openScreen={shortcut.open} tab="messages" setTab={noop}
      select={noop} newChat={noop} settingsBot={noop} create={noop} selectHost={noop} open={noop} searchHistory={noop}
      inboxStore={inbox} teamwork={{ sources: [], open: noop }}/>
    {shortcut.dialog}
  </div>;
}
