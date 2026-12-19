import type { HubConnection } from "../../src/connection.js";
import { NetworkManager } from "../../src/NetworkManager.js";
import { NetworkPageDialog } from "../../src/network-page.js";

/** One computer's own page, in the frame a device uses when settings cannot open. */
export function ComputerPage({ connection, name = "Fixture", localHostKey, close = () => undefined }: { connection: HubConnection; name?: string; localHostKey?: string; close?: () => void }) {
  const publicKey = connection.identity.hubPublicKey!;
  const host = { id: "fixture", registrationId: "fixture", publicKey, name, deviceId: connection.identity.deviceId, databaseName: "fixture", state: "ready" as const, createdAt: 1 };
  return <NetworkPageDialog computer={publicKey} close={close} page={page => <NetworkManager page={page} entries={[{ host, connection }]} localHostKey={localHostKey} addHost={() => undefined}/>}/>;
}
