import { useRef, useState } from "react";
import { localActionErrorMessage } from "./connection-verification.js";
import type { HubConnection } from "./connection.js";
import { multipathConfiguration } from "./connection-routes.js";
import { t } from "./i18n.js";
import { isPrivateLanHost, isTailscaleIp, routeHealthStatusLabel } from "./route-diagnostics.js";
import { isDirectRoute, isRelayRoute } from "../../src/client-protocol/routes.js";
import type { Route } from "./storage.js";

/** Addresses being edited. Every kind is validated and saved together, also
 * where a page shows only one of them, so limits and order stay the same. */
export function useRoutesDraft(connection: HubConnection) {
  const [direct, setDirect] = useState<Route[]>(() => connection.identity.routes.filter(isDirectRoute));
  const [relays, setRelays] = useState<Route[]>(() => connection.identity.routes.filter(isRelayRoute));
  const [status, setStatus] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const serialized = JSON.stringify({ direct, relays });
  const [baseline, setBaseline] = useState(serialized);
  const savedRoutes = useRef(JSON.stringify(connection.identity.routes));
  const reset = () => {
    const routes = connection.identity.routes, nextDirect = routes.filter(isDirectRoute), next = routes.filter(isRelayRoute);
    savedRoutes.current = JSON.stringify(routes);
    setDirect(nextDirect); setRelays(next);
    setBaseline(JSON.stringify({ direct: nextDirect, relays: next })); setError("");
  };
  const changed = () => { setStatus(""); setError(""); };
  const save = () => {
    if (busy) return;
    setBusy(true); changed();
    void (async () => {
      if (savedRoutes.current !== JSON.stringify(connection.identity.routes)) throw new Error(t("主机线路刚刚更新。请取消编辑，再重新打开核对后保存。"));
      const { routes, deployment } = multipathConfiguration(direct, relays, connection.identity.routes, connection.identity.deployment);
      await connection.updateRoutes(routes, { deployment, expected: connection.identity.routes, reason: "user" }); reset(); setStatus(t("线路已保存。将自动检测可用性，并在合适时机选择更稳定的线路。"));
    })().catch((e: unknown) => setError(
      e instanceof Error && e.message === "routes_changed"
        ? t("主机线路刚刚更新。请取消编辑，再重新打开核对后保存。")
        : localActionErrorMessage(e, t("保存失败")),
    )).finally(() => setBusy(false));
  };
  return {
    direct, relays, dirty: serialized !== baseline, busy, error, status, setStatus, reset, save,
    changeDirect: (value: Route[]) => { setDirect(value); changed(); },
    changeRelays: (value: Route[]) => { setRelays(value); changed(); },
  };
}

/** Same labels everywhere, from the client's own probes. */
export function savedRouteState(state: HubConnection["state"], route: Route): { label: string; tone: string } | undefined {
  if (state.status === "online" && state.route?.url === route.url) return { label: t("当前使用"), tone: "current" };
  const probe = state.routeHealth?.find(item => item.url === route.url);
  return probe ? routeHealthStatusLabel(probe) : undefined;
}

/** A private address typed by hand has no host certificate to check it with. */
export function unanchoredPrivateDirect(direct: readonly Route[], saved: readonly Route[]): boolean {
  return direct.some(route => {
    const raw = route.url.trim();
    if (!raw) return false;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:") return false;
      const host = parsed.hostname.toLowerCase();
      if (!isTailscaleIp(host) && !isPrivateLanHost(host)) return false;
      return !saved.some(value => value.url === parsed.origin && !!value.certificateAuthority);
    } catch { return false; }
  });
}
