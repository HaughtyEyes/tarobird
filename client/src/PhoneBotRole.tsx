import { useId, useState, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";
import { DispatcherRoutingExplanation } from "./DispatcherRoutingHelp.js";
import { t, useLocale } from "./i18n.js";
import "./phone-bot-role.css";

export function PhoneBotRole({ checked, change, children }: {
  checked: boolean;
  change: (on: boolean) => void;
  children: ReactNode;
}) {
  useLocale();
  const controlId = useId();
  const helpId = useId();
  const [helpOpen, setHelpOpen] = useState(false);

  return <div className="phone-bot-role">
    <div className="phone-bot-role-row">
      <label htmlFor={controlId}>{t("作为幕僚长")}</label>
      <button type="button" className="phone-bot-role-help" aria-label={t("幕僚长说明")} aria-controls={helpId} aria-expanded={helpOpen} onClick={() => setHelpOpen(open => !open)}>
        <CircleHelp size={17} aria-hidden="true"/>
      </button>
      <span className="phone-bot-role-toggle">
        <input id={controlId} type="checkbox" checked={checked} onChange={event => change(event.target.checked)}/>
        <span className="phone-bot-role-track" aria-hidden="true"/>
      </span>
    </div>
    <div id={helpId} className="phone-bot-role-explanation" hidden={!helpOpen}>
      <p><strong>{t("实验功能")}</strong></p>
      <p>{t("superagent：你只说目标，它拆分任务，调用本机已装的 CLI 去做。只能在创建时选择。")}</p>
      <p><strong>{t("首次使用建议不勾选。")}</strong></p>
      <DispatcherRoutingExplanation/>
    </div>
    {checked && children}
  </div>;
}
