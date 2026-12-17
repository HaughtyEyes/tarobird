import { Check, ChevronDown, ChevronRight, Plus, RefreshCw, SquareTerminal } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BotCatalog, CreateBotInput } from "../../src/client-protocol/bots.js";
import { BrandIcon } from "./BotName.js";
import { CreationDialog } from "./CreationDialog.js";
import { t } from "./i18n.js";
import { resolveModelBrand } from "./model-brand.js";
import { NEW_BOT_ENGINE_LABELS } from "./new-bot-hints.js";
import "./phone-engine-picker.css";

type Engine = CreateBotInput["engine"];
type EngineChoice = { id: Engine; name: string; agentId?: string; unavailable?: string };
const engineOrder = Object.keys(NEW_BOT_ENGINE_LABELS);

function EngineMark({ engine }: { engine: Engine }) {
  const brand = resolveModelBrand({ engine })?.brand;
  return brand
    ? <span className="phone-engine-mark" data-model-brand={brand}><BrandIcon brand={brand}/></span>
    : <SquareTerminal size={18} aria-hidden="true"/>;
}

export function PhoneEnginePicker({
  catalog, engine, customAgentId, disabled, selectionDisabled, select, registration, hostRail,
  loading, retry, retryDisabled, error, paths, pathsDirty, pathsBusy, onClose,
}: {
  catalog: BotCatalog | undefined;
  engine: Engine;
  customAgentId: string;
  disabled: boolean;
  selectionDisabled: boolean;
  select: (engine: Engine, agentId?: string) => void;
  registration?: { disabled: boolean; open: () => void };
  hostRail?: ReactNode;
  loading: boolean;
  retry: () => void;
  retryDisabled?: boolean;
  error?: string;
  paths?: ReactNode;
  pathsDirty: boolean;
  pathsBusy: boolean;
  onClose?: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const customAgents = catalog?.customAgents ?? [];
  const selectedAgent = engine === "custom-acp" ? customAgents.find(agent => agent.id === customAgentId) : undefined;
  const label = selectedAgent ? `${selectedAgent.name} (ACP)` : NEW_BOT_ENGINE_LABELS[engine];
  const pathsLocked = pathsDirty || pathsBusy;
  const close = () => {
    if (pathsLocked) return;
    setContainer(null);
    onClose?.();
  };

  const choices: EngineChoice[] = [
    ...(catalog?.engines ?? []).slice()
      .sort((left, right) => engineOrder.indexOf(left.id) - engineOrder.indexOf(right.id))
      .map(item => ({
        id: item.id,
        name: NEW_BOT_ENGINE_LABELS[item.id],
        unavailable: item.platformUnsupported ? t("当前系统暂不支持") : item.available ? undefined : t("未检测到 CLI"),
      })),
    ...customAgents.map(agent => ({
      id: "custom-acp" as const,
      name: `${agent.name} (ACP)`,
      agentId: agent.id,
      unavailable: agent.available ? undefined : t("未检测到 CLI"),
    })),
  ];
  const available = choices.filter(choice => !choice.unavailable);
  const missing = choices.filter(choice => !!choice.unavailable);

  return <>
    <button ref={trigger} type="button" className="phone-engine-trigger" disabled={disabled}
      value={engine === "custom-acp" && customAgentId ? `custom-acp:${customAgentId}` : engine}
      aria-haspopup="dialog" aria-expanded={!!container}
      onClick={event => {
        // Keep the nested dialog inside the parent's native back scope and outside its form.
        setContainer(event.currentTarget.closest("dialog") ?? document.body);
      }}>
      <span>{t("引擎")}</span>
      <span className="phone-engine-current">
        <EngineMark engine={engine}/><span className="phone-engine-value" title={label}>{label}</span>
        <ChevronRight size={16} aria-hidden="true"/>
      </span>
    </button>
    {container && createPortal(<CreationDialog className="bot-setup phone-engine-picker" title={t("选择引擎")}
      close={close} inlineHost hostRail={hostRail} hostLocked={disabled || pathsLocked} busy={pathsLocked}
      showHost={false} returnFocus={trigger}>
      <div className="phone-engine-picker-body">
        <div className="phone-engine-section-header">
          <h3 aria-label={t("已检测到 {0} 个引擎。", available.length)}>{t("已检测到")}</h3>
          <button type="button" className="phone-engine-retry" disabled={disabled || loading || retryDisabled || pathsLocked} onClick={retry}>
            <RefreshCw size={16} aria-hidden="true"/>{t(loading ? "正在读取…" : "重新检测")}
          </button>
        </div>
        {error && <p className="error-text" role="alert">{error}</p>}
        {available.length > 0 ? <ul className="phone-engine-list">
          {available.map(({ id, name, agentId }) => {
            const selected = engine === id && (id !== "custom-acp" || customAgentId === agentId);
            const value = agentId ? `custom-acp:${agentId}` : id;
            return <li key={value}>
              <button type="button" value={value} className="phone-engine-option" aria-pressed={selected}
                disabled={disabled || selectionDisabled || pathsLocked}
                onClick={() => { close(); if (!selected) select(id, agentId); }}>
                <EngineMark engine={id}/><span>{name}</span>{selected && <Check size={18} aria-hidden="true"/>}
              </button>
            </li>;
          })}
        </ul> : !loading && !error && <p className="phone-engine-note" role="status">{t("未检测到可用引擎。")}</p>}
        {registration && <button type="button" className="phone-engine-register" aria-haspopup="dialog"
          disabled={disabled || registration.disabled || pathsLocked}
          onClick={() => { close(); registration.open(); }}>
          <Plus size={18} aria-hidden="true"/>{t("添加其他 CLI（ACP）…")}
        </button>}
        <p className="phone-engine-note">{t("使用前请在这台主机登录对应的 CLI，或配置 API 密钥。")}</p>
        {missing.length > 0 && <details className="phone-engine-missing">
          <summary>
            <span>{t("未检测到的引擎")}</span><span>{t("{0} 个", missing.length)}</span>
            <ChevronDown size={16} aria-hidden="true"/>
          </summary>
          <ul className="phone-engine-list">
            {missing.map(({ id, name, unavailable, agentId }) => {
              const value = agentId ? `custom-acp:${agentId}` : id;
              return <li className="phone-engine-unavailable" key={value} data-engine={value}>
                <EngineMark engine={id}/><span>{name}<small>{unavailable}</small></span>
              </li>;
            })}
          </ul>
        </details>}
        {paths && <div className="phone-engine-paths">
          {pathsDirty && <p className="phone-engine-note" role="status">{t("请先保存或取消当前修改")}</p>}
          {paths}
        </div>}
      </div>
    </CreationDialog>, container)}
  </>;
}
