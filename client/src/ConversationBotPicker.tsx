import { Check, Search, X } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { Avatar } from "./Avatar.js";
import { BrandIcon } from "./BotName.js";
import type { Bot } from "./connection.js";
import { t } from "./i18n.js";
import { configuredModelLabel, modelBrandNames, resolveModelBrand } from "./model-brand.js";
import "./conversation-bot-picker.css";

export function botPickerSearch(query: string): RegExp | undefined {
  const text = query.trim();
  return text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined;
}

export function conversationBotOptions(bots: readonly Bot[], labels: ReadonlyMap<string, string>, search?: RegExp) {
  return bots.flatMap(bot => {
    const name = labels.get(bot.id) ?? bot.name;
    const brand = resolveModelBrand(bot)?.brand;
    const model = configuredModelLabel(bot.model) ?? (brand ? modelBrandNames[brand] : bot.engine);
    if (search && ![name, model, bot.model].some(text => search.test(text))) return [];
    return [{ bot, name, model, brand }];
  });
}

function highlightMatch(text: string, search?: RegExp) {
  const match = search?.exec(text);
  if (!match) return text;
  const end = match.index + match[0].length;
  return <>{text.slice(0, match.index)}<mark>{match[0]}</mark>{text.slice(end)}</>;
}

export function ConversationBotPicker({ options, query, search, selected, selectionHidden, disabled, onQuery, onSelect }: {
  options: ReturnType<typeof conversationBotOptions>;
  query: string;
  search?: RegExp;
  selected?: string;
  selectionHidden: boolean;
  disabled: boolean;
  onQuery: (query: string) => void;
  onSelect: (id: string, checked: boolean) => void;
}) {
  const id = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const selectedCard = useRef<HTMLLabelElement>(null);
  const searchLabel = t("搜索 Bot 名称或模型");

  useEffect(() => {
    const viewport = grid.current, card = selectedCard.current;
    if (!viewport || !card) return;
    const viewportBounds = viewport.getBoundingClientRect(), cardBounds = card.getBoundingClientRect();
    if (cardBounds.bottom > viewportBounds.bottom) viewport.scrollTop += cardBounds.bottom - viewportBounds.bottom;
  }, [selected]);

  const changeQuery = (value: string) => {
    if (grid.current) grid.current.scrollTop = 0;
    onQuery(value);
  };

  return <fieldset className="conversation-bot-picker" aria-labelledby={`${id}-title`} disabled={disabled}>
    <legend><span className="conversation-bot-caption">
      <span id={`${id}-title`}>{t("选择 Bot")}</span>
      <span className="conversation-bot-count" role="status">{search ? t("找到 {0} 个", options.length) : t("共 {0} 个", options.length)}</span>
    </span></legend>
    <div className="conversation-bot-search">
      <Search size={14} aria-hidden="true"/>
      <input type="search" ref={searchInput} aria-label={searchLabel} placeholder={searchLabel} autoComplete="off" maxLength={256}
        value={query} onChange={event => changeQuery(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) event.preventDefault(); }}/>
      {query && <button type="button" aria-label={t("清除搜索")} title={t("清除搜索")} onClick={() => { changeQuery(""); searchInput.current?.focus(); }}><X size={14} aria-hidden="true"/></button>}
    </div>
    {options.length ? <div className="conversation-bot-grid" ref={grid}>
      {options.map(({ bot, name, model, brand }, index) => {
        const checked = selected === bot.id;
        return <label className="conversation-bot-card" key={bot.id} ref={checked ? selectedCard : undefined} title={[name, model].filter(Boolean).join(" · ")}>
          <input type="checkbox" checked={checked} aria-labelledby={`${id}-name-${index}`} aria-describedby={`${id}-model-${index}`}
            onChange={event => onSelect(bot.id, event.target.checked)}/>
          <span className="conversation-bot-avatar" aria-hidden="true"><Avatar kind="bot" id={bot.id} name={name} size={28}/></span>
          <strong id={`${id}-name-${index}`}>{highlightMatch(name, search)}</strong>
          <small id={`${id}-model-${index}`} data-model-brand={brand}>{brand && <BrandIcon brand={brand}/>}<span>{highlightMatch(model, search)}</span></small>
          {checked && <Check className="conversation-bot-check" size={13} aria-hidden="true"/>}
        </label>;
      })}
    </div> : <p className="conversation-bot-message" role="status">{t("没有匹配的 Bot")}</p>}
    {selectionHidden && <p className="conversation-bot-message" role="status">{t("已选 Bot 不在搜索结果中。请清除搜索或选择其他 Bot。")}</p>}
  </fieldset>;
}
