import { useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from "react";
import { Infinity as InfinityIcon, RotateCcw } from "lucide-react";
import type { EffortValue } from "../../src/client-protocol/effort.js";
import { t } from "./i18n.js";

type Level = Exclude<EffortValue, "">;
type Rank = Exclude<Level, "persistent">;

function tickLabel(level: Rank) {
  switch (level) {
    case "off": return t("不推理");
    case "minimal": return t("极低");
    case "low": return t("低");
    case "medium": return t("中");
    case "high": return t("高");
    case "xhigh": return t("超高");
    case "max": return "Max";
    case "ultra": return "Ultra";
  }
}

export type LastManualEffort = { key: string; rank: Rank | "" } | undefined;

type Props = {
  memory?: RefObject<LastManualEffort>;
  memoryKey?: string;
  label: string;
  levels: readonly Level[];
  value: string;
  selected: (level: Level) => boolean;
  disabled: boolean;
  incompatible?: (level: Level) => boolean;
  reset?: { label: string; active: boolean; disabled: boolean; hint?: string };
  onChoose: (level: EffortValue) => void;
  unavailable?: string;
};

/** Drag previews are local. Only releasing a captured pointer commits a change. */
export function ComposerEffortSlider({ memory, memoryKey = "", label, levels, value, disabled, selected, incompatible, reset, onChoose, unavailable }: Props) {
  const ranks = levels.filter((level): level is Rank => level !== "persistent");
  const persistent = levels.includes("persistent");
  const active = persistent && value === "persistent";
  const [drag, setDrag] = useState<number>();
  const local = useRef<LastManualEffort>(undefined);
  const previous = memory ?? local;
  const lastRank = previous.current?.key === memoryKey ? previous.current.rank : "";
  const last = ranks.length - 1;
  const index = ranks.findIndex(level => level === value);
  const preview = drag === undefined ? value : ranks[Math.round(drag)]!;
  const position = drag ?? Math.max(0, index);
  const neutral = drag === undefined && index < 0;
  const locked = (level: Level) => disabled || !!incompatible?.(level);
  const restore = lastRank && ranks.includes(lastRank) && !locked(lastRank)
    ? lastRank : reset && !reset.disabled && reset.hint !== "persistent" && !reset.active ? ""
    : ranks.find(level => !locked(level));
  function choose(level: Level | "") {
    if (level ? locked(level) : !reset || reset.disabled) return;
    if (level === "persistent") previous.current = { key: memoryKey, rank: reset?.active ? "" : ranks[index] ?? "" };
    onChoose(level);
  }
  function coordinate(event: PointerEvent<HTMLInputElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return Math.min(last, Math.max(0, (event.clientX - box.left - 12) * last / (box.width - 24)));
  }
  return <div role="group" aria-label={label} className="composer-effort-slider">
    <div className="effort-heading">
      <span>{t("思考强度")}</span>
      {!unavailable && <span>{preview === "persistent" ? t("持续模式") : preview || t("跟随默认")}</span>}
    </div>
    {unavailable && <p className="desktop-menu-note" role="status">{unavailable}</p>}
    {last >= 0 && <div className="effort-track" data-neutral={neutral} data-dragging={drag !== undefined}
      style={{ "--ratio": last ? position / last : 0.5 } as CSSProperties}>
      {last > 0 && <>
        <div className="effort-rail" aria-hidden="true">
          {ranks.map((level, i) => <i key={level} style={{left: (100 * i / last) + "%"}} data-lit={!neutral && i <= position}/>)}
          {!neutral && <span className="effort-grip"/>}
        </div>
        <input type="range" min={0} step={1} max={last} value={Math.round(position)}
          aria-label={t("思考强度")} aria-valuetext={preview || t("跟随默认")} aria-disabled={disabled || ranks.every(locked)}
          onPointerDown={event => {
            if (disabled || ranks.every(locked) || !event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus({preventScroll: true});
            event.currentTarget.setPointerCapture(event.pointerId);
            setDrag(coordinate(event));
          }}
          onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) setDrag(coordinate(event)); }}
          onPointerUp={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            setDrag(undefined);
            choose(ranks[Math.round(coordinate(event))]!);
          }}
          onLostPointerCapture={() => setDrag(undefined)}
          onPointerCancel={() => setDrag(undefined)}
          onKeyDown={event => {
            if (event.key === "Escape" || event.key === "Tab") return;
            event.stopPropagation();
            const step = ["ArrowLeft", "ArrowDown"].includes(event.key) ? -1 : ["ArrowRight", "ArrowUp"].includes(event.key) ? 1 : 0;
            if (!step && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            const direction = step || (event.key === "Home" ? 1 : -1);
            let i = step && index >= 0 ? index + step : direction > 0 ? 0 : last;
            while (ranks[i] && locked(ranks[i]!)) i += direction;
            if (ranks[i]) choose(ranks[i]!);
          }}
          onChange={event => { if (drag === undefined) choose(ranks[event.currentTarget.valueAsNumber]!); }}/>
      </>}
      <div className="effort-ticks">
        {ranks.map((level, i) => <button key={level} type="button" data-menu-keep="" title={level} aria-label={level}
          disabled={locked(level)} aria-pressed={selected(level)} data-current={preview === level}
          style={{ left: (last ? 100 * i / last : 50) + "%", width: last ? `min(48px, ${100 / last}%)` : "100%" }}
          onClick={() => choose(level)}>{tickLabel(level)}</button>)}
      </div>
    </div>}
    {(reset || persistent) && <div className="effort-options">
      {reset && <button type="button" data-menu-keep="" aria-label={reset.label} title={reset.hint ? reset.label + " · " + reset.hint : reset.label}
        aria-pressed={reset.active} disabled={reset.disabled} onClick={() => choose("")}>
        <RotateCcw size={12}/>{reset.label}</button>}
      {persistent && <button type="button" data-menu-keep="" title="persistent" aria-pressed={active}
        disabled={active ? disabled || restore === undefined : locked("persistent")}
        onClick={() => choose(active ? restore! : "persistent")}><InfinityIcon size={15}/>{t("持续模式")}</button>}
    </div>}
  </div>;
}
