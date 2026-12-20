import { useEffect, useRef, useState } from "react";
import { TEMPORARY_TASKS_PATH } from "../../src/client-protocol/temporary-tasks.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";
import { readTemporaryDirectory, temporaryOwner } from "./temporary-tasks.js";

export function TemporaryTaskControl({ connection, botId }: { connection: HubConnection; botId: string }) {
  const [enabled, setEnabled] = useState<boolean>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const change = useRef<AbortController | undefined>(undefined);
  const ownerId = connection.state.user?.id;
  const available = temporaryOwner(connection);
  const read = async (signal: AbortSignal) => {
    const { directory } = await readTemporaryDirectory({ id: "local", name: "", connection }, signal);
    return directory.bots.find(bot => bot.botId === botId)?.enabled;
  };
  useEffect(() => {
    if (!available) return;
    const stop = new AbortController();
    void read(anySignal([stop.signal, timeoutSignal(5_000)])).then(value => {
      if (!stop.signal.aborted) setEnabled(value);
    }, () => { if (!stop.signal.aborted) setEnabled(undefined); });
    return () => { stop.abort(); change.current?.abort(); change.current = undefined; };
  }, [connection, botId, ownerId, available]);

  async function save(next: boolean) {
    if (change.current || !temporaryOwner(connection) || connection.state.user?.id !== ownerId) return;
    const stop = new AbortController(); change.current = stop; setBusy(true); setError("");
    const signal = () => anySignal([stop.signal, timeoutSignal(8_000)]);
    try {
      const reply = await connection.http<{ ok: boolean }>(TEMPORARY_TASKS_PATH, { method: "PUT", body: JSON.stringify({ botId, enabled: next }), signal: signal() });
      if (reply.ok !== true) throw new Error("temporary_task_opt_in_unconfirmed");
      if (!stop.signal.aborted && connection.state.user?.id === ownerId) setEnabled(next);
    } catch {
      if (stop.signal.aborted || connection.state.user?.id !== ownerId) return;
      const current = await read(signal()).catch(() => undefined);
      if (!stop.signal.aborted && connection.state.user?.id === ownerId) {
        if (current !== undefined) setEnabled(current);
        if (current !== next) setError(t("未能确认接单设置，请检查连接后重试。"));
      }
    } finally {
      if (change.current === stop) { change.current = undefined; setBusy(false); }
    }
  }
  if (!available || enabled === undefined) return null;
  return <div className="details-effort temporary-task-opt-in"><label><input type="checkbox" role="switch" checked={enabled} disabled={busy} onChange={event => void save(event.target.checked)}/>{t("允许自动接单")}</label>{error && <small role="alert">{error}</small>}</div>;
}
