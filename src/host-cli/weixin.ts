import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import qrcode from "qrcode-terminal";
import { HOST_WEIXIN_CAPABILITY, HOST_WEIXIN_PATH, weixinCommandProofText, weixinCommandSchema, weixinViewSchema, type WeixinCommand, type WeixinView } from "../client-protocol/weixin.js";
import { hashSecret } from "../hub/auth.js";
import type { LocalHostClient } from "./client.js";

export interface WeixinCommandOptions { yes?: boolean; bot?: string; locale?: string; requirePin?: boolean; clear?: boolean }
const QR_WAIT_MS = 20_000;

/** The same Host service as the App's settings. Every change needs `--yes` and
 * a one-use signature by this computer's enrolled CLI controller. */
export async function runWeixinCommand(client: Pick<LocalHostClient, "supports" | "request" | "deviceAction">, sub: string | undefined, argument: string | undefined, options: WeixinCommandOptions = {}): Promise<WeixinView> {
  if (!client.supports(HOST_WEIXIN_CAPABILITY)) throw new Error("请先更新目标主机；此版本尚不支持连接微信。");
  const read = async () => weixinViewSchema.parse(await client.request(HOST_WEIXIN_PATH));
  const allow = (...names: Array<keyof WeixinCommandOptions>) => {
    if (Object.entries(options).some(([name, value]) => value !== undefined && name !== "yes" && !names.includes(name as keyof WeixinCommandOptions))) throw new Error(`weixin ${sub} 不接受其中的某个参数。请查看 tarobot --help。`);
  };
  const noArgument = () => { if (argument !== undefined) throw new Error(`weixin ${sub} 不接受额外位置参数。`); };
  const submit = async (raw: WeixinCommand, confirmation: string): Promise<WeixinView> => {
    const command = weixinCommandSchema.parse(raw);
    if (!options.yes) throw new Error(`${confirmation}确认后加 --yes。`);
    const proof = await client.deviceAction({ operation: "weixin-link", target: hashSecret(weixinCommandProofText(command)) });
    return weixinViewSchema.parse(await client.request(HOST_WEIXIN_PATH, "POST", { command, proof }));
  };
  const attemptId = async () => {
    const id = (await read()).connecting?.attemptId;
    if (!id) throw new Error("当前没有正在进行的微信绑定。");
    return id;
  };
  switch (sub) {
    case "status": allow(); noArgument(); if (options.yes) throw new Error("weixin status 只读，不接受 --yes。"); return read();
    case "connect": {
      allow("bot", "locale", "requirePin"); noArgument();
      if (!options.bot) throw new Error("请用 --bot 指定这台主机上的一个 Claude Bot。");
      let view = await submit({ action: "connect", botId: options.bot, locale: (options.locale ?? "zh") as "zh", ...(options.requirePin ? { requirePin: true } : {}) },
        "将向腾讯请求绑定二维码。绑定后，你的微信消息会经过腾讯，再交给所选 Bot 的模型服务。");
      for (const until = Date.now() + QR_WAIT_MS; view.connecting?.step === "starting" && Date.now() < until;) { await delay(500); view = await read(); }
      return view;
    }
    case "pin": allow(); if (!argument) throw new Error("请输入手机微信上显示的数字。"); return submit({ action: "verify", attemptId: await attemptId(), pin: argument }, "请核对数字，");
    case "cancel": allow(); noArgument(); return submit({ action: "cancel", attemptId: await attemptId() }, "将放弃正在进行的绑定。");
    case "bot": allow(); if (!argument) throw new Error("缺少 Bot ID。"); return submit({ action: "select-bot", botId: argument }, "换 Bot 会停止未完成的回复，并清空待确认的请求。");
    case "folder":
      allow("clear");
      if (Boolean(argument) === Boolean(options.clear)) throw new Error("请给出一个文件夹路径，或用 --clear 取消文件夹授权。");
      return submit({ action: "select-folder", folder: argument ? path.resolve(argument) : null }, argument ? "这个文件夹里的文本文件（不含子文件夹）可以被读取并交给模型，结果只会新建在其中的子文件夹里。" : "微信将不能再读取资料或保存结果。");
    case "reject": allow(); if (!argument) throw new Error("缺少请求 ID。"); return submit({ action: "close-request", requestId: argument, outcome: "rejected" }, "将删除这条待确认的请求，不会执行。");
    case "pause": case "resume": allow(); noArgument(); return submit({ action: sub }, sub === "pause" ? "停用后不再接收微信消息，期间的消息以后也不会处理。" : "将重新接收微信消息。");
    case "disconnect": allow(); noArgument(); return submit({ action: "disconnect" }, "将停止收发并删除本机保存的微信凭据。");
    default: throw new Error("未知 weixin 命令。请使用 weixin status | connect | pin | cancel | bot | folder | reject | pause | resume | disconnect。");
  }
}

const PHASES: Record<WeixinView["phase"], string> = { off: "未连接", connecting: "正在绑定", active: "已连接", offline: "连接中断，正在重试", paused: "已停用", expired: "登录已失效，请重新绑定" };
/** Printed on this terminal only; the QR code and number are never logged. */
export function renderWeixinView(view: WeixinView): string {
  const lines = [`微信：${PHASES[view.phase]}`], { connecting } = view;
  if (view.botId) lines.push(`Bot：${view.botId}`);
  if (view.folder) lines.push(`资料文件夹：${view.folder.path ?? "已授权"}`);
  if (view.problem) lines.push(`提示：${view.problem}`);
  if (connecting?.qr) { qrcode.generate(connecting.qr, { small: true }, (code) => lines.push("用手机微信扫描二维码，确认连接 TaroBird：", code)); }
  if (connecting?.step === "scanned") lines.push("已扫码，请在手机微信里确认连接 TaroBird。");
  if (connecting?.step === "pin") lines.push(`${connecting.pinRejected ? "数字不对。" : ""}请运行 tarobot weixin pin <手机微信上显示的数字> --yes`);
  if (connecting?.code) lines.push(`回到微信，把以下数字发给刚连接的助手，完成 TaroBird 身份验证：${connecting.code}`);
  if (connecting) lines.push("用 tarobot weixin status 查看进度。");
  for (const request of view.requests) lines.push("", `待确认的请求 ${request.id}（来自微信，未执行）：`, request.text);
  if (view.requests.length) lines.push("", "在 TaroBird 的 设置 → 微信 里打开后，由你编辑并发送；或用 weixin reject <ID> --yes 删除。");
  return lines.join("\n");
}
