import { useId } from "react";
import { ArrowRight, AudioLines, ExternalLink, Globe, Smartphone, X } from "lucide-react";
import { t, useLocale } from "./i18n.js";
import { ProjectInvitation } from "./ProjectInvitation.js";
import "./first-chat-setup.css";

/** The official release page. QingYu ships for Apple silicon Macs and Windows x64 only. */
export const QINGYU_RELEASE_URL = "https://github.com/cloveric/tarovoice/releases/latest";

/** Optional capabilities, offered once in the first local Bot's empty chat:
 * voice and search always, and connecting a phone when the caller offers it.
 * The cards are peers, none ahead of the others.
 * It reads no host state: installing and checking stay in voice settings and in
 * the prepared setup message, and pairing stays in its own flow, so nothing
 * here polls, prepares a code or claims a result. */
export function FirstChatSetup({ platform, openVoice, askBot, openMore, openLink, dismiss, phonePairing }: {
  /** The local host's system. QingYu is offered on Mac and Windows; the
   * one-click voice installer does not support Windows hosts. */
  platform?: "darwin" | "win32" | "linux";
  openVoice: () => void;
  askBot: (feature: "asr" | "search") => void;
  openMore: () => void;
  /** Opens an external page in the system browser. */
  openLink: (url: string) => void;
  dismiss: () => void;
  /** When given, a third card offers the existing pairing flow. Only `open`
   * starts that flow; `dismiss` puts off this card alone and leaves the rest. */
  phonePairing?: { syncing?: boolean; open: () => void; dismiss: () => void };
}) {
  useLocale(); const id = useId();
  const windows = platform === "win32", qingyu = windows || platform === "darwin";
  return <section className="first-chat-setup" aria-labelledby={id}>
    <header>
      <h3 id={id}>{t("推荐顺手开启")}</h3>
      <p>{t("可选增强，不开启也能直接发消息")}</p>
      <button type="button" className="first-chat-dismiss" onClick={dismiss}>{t("收起")}<X size={14} aria-hidden="true"/></button>
    </header>
    <div className={phonePairing ? "first-chat-cards first-chat-trio" : "first-chat-cards"}>
      {phonePairing && <article aria-labelledby={`${id}-phone`}>
        <span className="first-chat-icon" aria-hidden="true"><Smartphone size={18}/></span>
        <h4 id={`${id}-phone`}>{t("连接手机")}<small>{t("用 TaroBird 手机端扫码")}</small></h4>
        <p>{t("在手机上继续和 Bot 对话。扫码后，在电脑上输入手机显示的 8 位配对码。")}</p>
        <footer className="first-chat-pair">
          <button type="button" className="first-chat-alt" onClick={() => phonePairing.dismiss()}>{t("稍后再说")}</button>
          <button type="button" className="primary" disabled={phonePairing.syncing} onClick={() => phonePairing.open()}>
            {phonePairing.syncing ? t("正在同步…") : <>{t("连接手机")}<ArrowRight size={15} aria-hidden="true"/></>}
          </button>
        </footer>
      </article>}
      <article aria-labelledby={`${id}-voice`}>
        <span className="first-chat-icon" aria-hidden="true"><AudioLines size={18}/></span>
        {qingyu ? <>
          <h4 id={`${id}-voice`}>{t("本地语音转写")}<small>{windows ? t("推荐清语 · Windows x64") : t("推荐清语 · Apple 芯片 Mac")}</small></h4>
          <p>{t("清语是 TaroBird 的本机听写应用。装在这台电脑并启用本机识别后，TaroBird 可共用它转写语音。模型需另行配置；已有本机千问可直接共用，无需重复安装。")}</p>
          <footer className="first-chat-pair">
            <button type="button" className="first-chat-alt" onClick={windows ? () => askBot("asr") : openVoice}>{windows ? t("让 Bot 协助配置") : t("打开语音设置")}</button>
            <button type="button" className="primary" onClick={() => openLink(QINGYU_RELEASE_URL)}>{t("下载清语")}<ExternalLink size={15} aria-hidden="true"/></button>
          </footer>
        </> : <>
          <h4 id={`${id}-voice`}>{t("本地语音转写")}<small>{t("千问 Qwen3-ASR 0.6B")}</small></h4>
          <p>{t("在本机部署千问模型，发语音自动转文字。约 2 GB，需 Python 3.12 与 ffmpeg。")}</p>
          <footer><small>{t("前往「设置 → 语音转写」")}</small>
            <button type="button" className="primary" onClick={openVoice}>{t("前往部署")}<ArrowRight size={15} aria-hidden="true"/></button></footer>
        </>}
      </article>
      <article aria-labelledby={`${id}-search`}>
        <span className="first-chat-icon" aria-hidden="true"><Globe size={18}/></span>
        <h4 id={`${id}-search`}>{t("联网搜索")}<small>Tavily + Brave</small></h4>
        <p>{t("为 Bot 接入实时网页搜索，需使用你自己的 API 密钥。点击后先生成配置消息，由你确认。")}</p>
        <footer><small>{t("新建草稿，不自动发送")}</small>
          <button type="button" className="primary" onClick={() => askBot("search")}>{t("配置搜索")}<ArrowRight size={15} aria-hidden="true"/></button></footer>
      </article>
    </div>
    <div className="first-chat-links">
      <ProjectInvitation placement="first"/>
      <button type="button" className="first-chat-more" onClick={openMore}>{t("更多能力（通义听悟 · Skills 与 MCP）")}</button>
    </div>
  </section>;
}
