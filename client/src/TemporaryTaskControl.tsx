import { useEffect, useRef, useState } from "react";
import { HubHttpError } from "./http-error.js";
import { TEMPORARY_TASKS_PATH, temporaryOptInSchema } from "../../src/client-protocol/temporary-tasks.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";
import { readTemporaryDirectory, temporaryOwner } from "./temporary-tasks.js";

export function TemporaryTaskControl({ connection, botId }: { connection: HubConnection; botId: string }) {
  const [setting, setSetting] = useState<{ enabled: boolean; revision?: number }>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const change = useRef<AbortController | undefined>(undefined);
  const ownerId = connection.state.user?.id;
  const available = temporaryOwner(connection);
  const read = async (signal: AbortSignal) => {
    try {
      const reply = temporaryOptInSchema.parse(await connection.http(`${TEMPORARY_TASKS_PATH}/settings/${encodeURIComponent(botId)}`, { signal }));
      if (reply.botId !== botId) throw new Error("temporary_task_opt_in_unconfirmed");
      return reply;
    } catch (error) {
      if (!(error instanceof HubHttpError && error.status === 404)) throw error;
    }
    const { directory } = await readTemporaryDirectory({ id: "local", name: "", connection }, signal);
    const bot = directory.bots.find(bot => bot.botId === botId);
    if (!bot) throw new Error("temporary_task_opt_in_unconfirmed");
    return { enabled: bot.enabled };
  };
  useEffect(() => {
    setSetting(undefined); setBusy(false); setError("");
    if (!available) return;
    const stop = new AbortController();
    void read(anySignal([stop.signal, timeoutSignal(20_000)])).then(value => {
      if (!stop.signal.aborted && connection.state.user?.id === ownerId) setSetting(value);
    }, () => { if (!stop.signal.aborted) setError(t("未能确认接单设置，请检查连接后重试。")); });
    return () => { stop.abort(); change.current?.abort(); change.current = undefined; };
  }, [connection, botId, ownerId, available, retry]);

  async function save(next: boolean) {
    if (!setting || change.current || !temporaryOwner(connection) || connection.state.user?.id !== ownerId) return;
    const stop = new AbortController(); change.current = stop; setBusy(true); setError("");
    const signal = () => anySignal([stop.signal, timeoutSignal(8_000)]);
    try {
      const reply = await connection.http<{ ok: boolean; revision?: number }>(TEMPORARY_TASKS_PATH, { method: "PUT", body: JSON.stringify({ botId, enabled: next, revision: setting.revision }), signal: signal() });
      if (reply.ok !== true || (setting.revision !== undefined && reply.revision !== setting.revision + 1)) throw new Error("temporary_task_opt_in_unconfirmed");
      if (!stop.signal.aborted && connection.state.user?.id === ownerId) setSetting({ enabled: next, revision: reply.revision });
    } catch {
      if (stop.signal.aborted || connection.state.user?.id !== ownerId) return;
      const current = await read(signal()).catch(() => undefined);
      if (!stop.signal.aborted && connection.state.user?.id === ownerId) {
        setSetting(current);
        if (current?.enabled !== next) setError(t("未能确认接单设置，请检查连接后重试。"));
      }
    } finally {
      if (change.current === stop) { change.current = undefined; setBusy(false); }
    }
  }
  if (!available) return null;
  return <div className="details-effort temporary-task-opt-in">
    <label><input type="checkbox" role="switch" checked={setting?.enabled ?? false} disabled={busy || !setting} onChange={event => void save(event.target.checked)}/>{t("允许自动接单")}</label>
    <small className="muted">{!setting && !error ? t("正在读取接单情况…") : t("开启后，自动匹配可将临时任务交给这个 Bot。")}</small>
    {error && <small role="alert">{error} <button type="button" className="text-button" disabled={busy} onClick={() => setRetry(value => value + 1)}>{t("重试")}</button></small>}
  </div>;
}
