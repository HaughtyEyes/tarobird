import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { detectClis, type EngineRows } from "./cli-setup.js";
import { CliSetupPage } from "./CliSetupPage.js";
import type { HubConnection } from "./connection.js";

// The first-Bot card opens by itself once per local host on this device. The
// claim is saved before it opens, so closing the card leaves the ordinary start
// page for good and a device that cannot remember the claim never opens it.
// A host without any CLI gets the setup page first. Only leaving that page
// claims the offer, so restarting after an installation continues here.
const KEY = "tarobird:first-bot-offer:v1";
const claimed = (hostKey: string) => { try { return localStorage.getItem(KEY) === hostKey; } catch { return true; } };
function claim(hostKey: string) {
  try {
    if (localStorage.getItem(KEY) === hostKey) return false;
    localStorage.setItem(KEY, hostKey);
    return localStorage.getItem(KEY) === hostKey;
  } catch { return false; }
}

/** Mounted only while this computer is the sole host and nothing else is open. */
export function FirstBotOffer({ connection, hostKey, open, cover }: {
  connection: HubConnection; hostKey: string; open: () => void;
  /** The setup page fills the window; the workspace behind it must not take input. */
  cover: (covered: boolean) => void;
}) {
  const opening = useRef(open); opening.current = open;
  const [missing, setMissing] = useState<EngineRows>();
  const ready = useSyncExternalStore(useCallback((listener: () => void) => connection.subscribe(listener), [connection]), () => {
    const { status, user, bots, deletedBots } = connection.state;
    return status === "online" && user?.role === "owner" && !connection.isReadOnly && !bots.length && !deletedBots?.length;
  });
  const start = useCallback(() => { setMissing(undefined); if (claim(hostKey)) opening.current(); }, [hostKey]);
  useEffect(() => {
    if (!ready || claimed(hostKey)) return;
    // An older host cannot say what is installed. The card has its own notice.
    if (!connection.state.engineSettingsAvailable) { start(); return; }
    const request = new AbortController();
    void detectClis(connection, false, request.signal).then(result => {
      if (request.signal.aborted) return;
      if (result.usable) start(); else setMissing(result.rows);
    }, () => { if (!request.signal.aborted) start(); });
    return () => request.abort();
  }, [ready, hostKey, connection, start]);
  const covered = !!missing;
  useLayoutEffect(() => { cover(covered); return () => cover(false); }, [covered, cover]);
  return missing ? <CliSetupPage connection={connection} rows={missing} found={start} skip={() => { claim(hostKey); setMissing(undefined); }}/> : null;
}
