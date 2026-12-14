import { useId, useLayoutEffect, useRef } from "react";
import { Check, Layers, RotateCcw } from "lucide-react";
import type { ThemeBackgroundSettings } from "../../types";
import { appearanceStrings } from "../../lib/appearanceStrings";
import {
  applyBackgroundPreset,
  NAMED_BACKGROUND_PRESETS,
  resolveBackgroundPreset,
  type BackgroundPresetId,
} from "../../lib/theme/backgroundPresets";
import { readingPlan, storedOpacity } from "../../lib/theme/readingSurfaces";
import { useThemeStore } from "../../stores/themeStore";
import { BackgroundRange } from "./BackgroundRange";
import { moveBackgroundChoice } from "./backgroundChoices";
import { SurfaceThumbnail } from "./SurfaceThumbnail";

interface BackgroundPresetSegmentProps {
  background: ThemeBackgroundSettings;
  image?: string;
  onChange: (values: Partial<ThemeBackgroundSettings>) => void;
}

const PRESET_LABELS: Record<BackgroundPresetId, string> = {
  solid: appearanceStrings.backgroundPresetSolid,
  frosted: "標準",
  clear: "透かす",
  custom: "手動調整",
};

const percent = (value: number) => `${Math.round(value * 100)}%`;

export function BackgroundPresetSegment({ background, image, onChange }: BackgroundPresetSegmentProps) {
  const theme = useThemeStore(state => state.theme);
  const name = useId();
  const controls = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const current = resolveBackgroundPreset(background);
  const readable = background.surfacePolicy === "readable-v1";
  const available = background.mode === "scene" || Boolean(image);
  const plan = readingPlan(theme, background, available);
  const { paint, panelMin, terminalMin } = plan;
  const preference = (value: number, min: number) => readable ? storedOpacity(value, min) : value / 100;

  // These two actions either disappear or become disabled after selection.
  // Keep keyboard focus with the restored choice, or its manual controls.
  function restore(values: Partial<ThemeBackgroundSettings>) {
    returnFocus.current = true;
    onChange(values);
  }
  useLayoutEffect(() => {
    if (!returnFocus.current) return;
    returnFocus.current = false;
    const root = controls.current;
    const target = root?.querySelector<HTMLInputElement>(".bg-modes input:checked")
      ?? root?.querySelector<HTMLInputElement>(".bg-sliders input:enabled")
      ?? root?.querySelector<HTMLInputElement>('.bg-modes input[tabindex="0"]');
    target?.focus();
  }, [current]);

  return (
    <div className="bg-surfaces" ref={controls}>
      <div className="bg-surface-heading">
        <h3><Layers size={15} aria-hidden="true" />文字の面</h3>
        {available && (
          <>
            <span role="status">現在の設定 <strong className="bg-status">{PRESET_LABELS[current]}</strong></span>
            <p id={`${name}-guide`}>数値は不透明度です。100%で背景が隠れます。</p>
          </>
        )}
      </div>
      {!available ? (
        <>
          <p>{background.mode === "solid"
            ? "単色のときは不透明度が100%になります。壁紙や場面を選ぶと調整できます。"
            : "壁紙を取得するまで単色で表示します。透け方の設定は残ります。"}</p>
          <SurfaceThumbnail theme={theme} plan={plan} />
        </>
      ) : (
        <>
          <div className="bg-modes" role="radiogroup" aria-label={appearanceStrings.backgroundPresetAriaLabel}
            aria-describedby={`${name}-guide`} onKeyDown={moveBackgroundChoice}>
            {NAMED_BACKGROUND_PRESETS.map(id => {
              const active = current === id;
              const patch = applyBackgroundPreset(id);
              // Imported values within the preset tolerance can round to a
              // different 1% step. The checked card shows what is on screen.
              const example = active ? plan : readingPlan(theme, { ...background, ...patch });
              const description = `${name}-${id}`;
              return (
                <label className="bg-choice" key={id} data-active={active}>
                  <input type="radio" name={name} value={id} checked={active}
                    aria-label={PRESET_LABELS[id]} aria-describedby={description}
                    tabIndex={active || (current === "custom" && id === "solid") ? 0 : -1}
                    onChange={() => onChange(patch)} />
                  <span className="bg-choice-name">
                    {active && <Check className="bg-check" size={16} strokeWidth={3} aria-hidden="true" />}
                    {PRESET_LABELS[id]}
                  </span>
                  <SurfaceThumbnail id={id} theme={theme} plan={example} image={image} />
                  <span id={description} className="bg-pair">
                    <span>端末 <b>{percent(example.paint.terminalOpacity)}</b></span>
                    <span>会話 <b>{percent(example.paint.panelOpacity)}</b></span>
                  </span>
                </label>
              );
            })}
          </div>
          {background.solidSurfaces ? (
            <div className="bg-row">
              <p>塗りつぶしを解除すると、直前の不透明度に戻ります。</p>
              <button type="button" className="bg-link" onClick={() => restore({ solidSurfaces: false })}>
                背景を再び見せる
              </button>
            </div>
          ) : (
            <>
              <div className="bg-row bg-adjust">
                <b id={`${name}-opacity`}>不透明度</b>
                {readable && !plan.limited && <p>左へ動かすほど背景が見えます。下限は配色で変わります。</p>}
                <button type="button" className="bg-link" title="端末と会話の不透明度を標準に戻す"
                  onClick={() => restore(applyBackgroundPreset("frosted"))}
                  disabled={current === "frosted"}>
                  <RotateCcw size={13} aria-hidden="true" />標準に戻す
                </button>
              </div>
              <div className="bg-sliders" role="group" aria-labelledby={`${name}-opacity`}>
                <BackgroundRange label="端末" showBounds min={terminalMin} max={100} value={Math.round(paint.terminalOpacity * 100)}
                  change={v => onChange({ terminalOpacity: preference(v, terminalMin) })} />
                <BackgroundRange label="会話とパネル" showBounds min={panelMin} max={100} value={Math.round(paint.panelOpacity * 100)}
                  change={v => onChange({ panelOpacity: preference(v, panelMin) })} />
              </div>
              {plan.limited ? (
                <p role="status">この配色では読みやすさを判定できないため、文字の面を不透明にしています。</p>
              ) : readable ? (
                <p className="bg-meta">
                  <span>サイドバーは会話に合わせて自動調整（<b>{percent(plan.sidebar)}</b>）。</span>
                  <span>入力欄は <b>100%</b> で固定です。</span>
                </p>
              ) : (
                <p>左へ動かすほど背景が見えます。今の見え方では、面の重なりで実際の濃さが変わります。</p>
              )}
              {current === "custom" && (
                <div className="bg-current">
                  <b>手動調整の見本</b>
                  <SurfaceThumbnail id="custom" theme={theme} plan={plan} image={image} />
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
