import { afterEach, expect, it } from "vitest";
import { HubHttpError } from "../src/http-error.js";
import { setLocale } from "../src/i18n.js";
import { teamworkStartError } from "../src/teamwork/start-error.js";

afterEach(() => setLocale("zh"));

it.each([
  ["zh", /找不到工作流指定的 Bot/, /已有任务在运行/, /仍未确认/],
  ["en", /Bot was not found/, /already has a task running/, /still unconfirmed/],
  ["ja", /Bot が見つかりません/, /実行中のタスク/, /未確認/],
] as const)("reports a refusal separately from a missing receipt in %s", (locale, missing, busy, uncertain) => {
  setLocale(locale);
  const refused = new HubHttpError(409, "teamwork_active_run");
  expect(teamworkStartError(new HubHttpError(404, "bot_not_found"))).toMatch(missing);
  expect(teamworkStartError(refused)).toMatch(busy);
  expect(teamworkStartError(refused)).not.toMatch(uncertain);
  const pending = teamworkStartError(new Error("teamwork_participant_start_unconfirmed", { cause: refused }));
  expect(pending).toMatch(busy);
  expect(pending).toMatch(uncertain);
  const lost = teamworkStartError(new Error("teamwork_participant_start_unconfirmed", { cause: new TypeError("private details") }));
  expect(lost).toBeTruthy();
  expect(lost).not.toMatch(/private details|teamwork_/);
  expect(lost).not.toMatch(busy);
});

it("does not attribute a storage or preparation refusal to the coordinator", () => {
  setLocale("zh");
  expect(teamworkStartError(new HubHttpError(401, "token_expired_or_invalid"))).toBe("主机登录已过期。");
  expect(teamworkStartError(new HubHttpError(403, "owner_required"))).toBe("没有权限执行这个工作流。");
});
