// Only flag the release reproduced with repeated mutual TLS handshakes.
// Keep the notice local to operators, outside the Host tunnel protocol.
export function relayRuntimeWarning(version: string | undefined): string | undefined {
  if (version !== "24.21.0") return undefined;
  return "Node.js 24.21.0 can leak memory on repeated mutual TLS handshakes. Upgrade the relay runtime to Node.js 24.24.0 or a later 24.x release and restart the relay.";
}

export function warnRelayRuntime(): void {
  const warning = relayRuntimeWarning(process.versions.node);
  if (warning) console.error(`Relay: ${warning}`);
}
