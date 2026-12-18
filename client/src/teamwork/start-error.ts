import { HubHttpError } from "../http-error.js";
import { t } from "../i18n.js";

function rejection(error: unknown): string | undefined {
  if (!(error instanceof HubHttpError)) return;
  switch (error.code) {
    case "bot_not_found": return t("执行主机上找不到工作流指定的 Bot。请重新选择 Bot。");
    case "teamwork_active_run": return t("这个工作流已有任务在运行。");
    case "teamwork_consent_expired": return t("上次启动请求已失效，请重新执行。");
    case "teamwork_conflict": return t("工作流已更新，请重新打开后重试。");
    case "teamwork_unbounded_cycle": return t("工作流包含无次数上限的循环，请检查连线。");
    case "teamwork_invalid_participant": return t("工作流的参与主机或节点配置无效。");
    case "teamwork_run_mismatch":
    case "teamwork_request_conflict": return t("启动请求与主机上的记录不一致。");
    case "teamwork_target_changed": return t("成员或对话已变化，请检查选择与协作权限。");
    case "teamwork_participant_offline": return t("执行主机未连接，请在主机恢复后重试。");
    case "hub_stopping": return t("执行主机正在停止服务。");
    case "rate_limited": return t("请求过于频繁，请稍后重试。");
  }
  if (error.status === 401) return t("主机登录已过期。");
  if (error.status === 403) return t("没有权限执行这个工作流。");
}

/** A refused retry is useful evidence, even if the first launch is still uncertain. */
export function teamworkStartError(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.message !== "teamwork_participant_start_unconfirmed") return rejection(error);
  const reason = rejection(error.cause);
  return reason
    ? t("{0}上次是否启动仍未确认，请查看运行记录。", reason)
    : t("尚未确认任务是否启动。请查看运行记录后重试。");
}
