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
import { DEFAULT_THEME_BACKGROUND, READABLE_THEME_BACKGROUND } from "../../lib/themeBackgrounds";
import { migrateSurfaceOpacity, readingPlan } from "../../lib/theme/readingSurfaces";
import { useThemeStore } from "../../stores/themeStore";
import { BackgroundRange } from "./BackgroundRange";
import { moveBackgroundChoice } from "./backgroundChoices";
import { SurfaceThumbnail } from "./SurfaceThumbnail";

interface BackgroundPresetSegmentProps {
  background: ThemeBackgroundSettings;
  image?: string;
  undoLegacy?: () => void;
  onChange: (values: Partial<ThemeBackgroundSettings>) => void;
}

const PRESET_LABELS: Record<BackgroundPresetId, string> = {
  solid: appearanceStrings.backgroundPresetSolid,
  frosted: "標準",
  clear: "透かす",
  custom: "手動調整",
};

const percent = (value: number) => `${Math.round(value * 100)}%`;

export function BackgroundPresetSegment({ background, image, onChange, undoLegacy }: BackgroundPresetSegmentProps) {
  const theme = useThemeStore(state => state.theme);
  const name = useId();
  const controls = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const readable = Boolean(background.surfacePolicy);
  const standard = migrateSurfaceOpacity(theme, READABLE_THEME_BACKGROUND);
  const current = resolveBackgroundPreset(migrateSurfaceOpacity(theme, background), readable ? standard : DEFAULT_THEME_BACKGROUND);
  const available = background.mode === "scene" || Boolean(image);
  const direct = { ...background, surfacePolicy: "direct-v2" as const };
  const plan = readingPlan(theme, background.surfacePolicy === "readable-v1" ? background : direct, available);
  const { paint, panelMin, terminalMin } = plan;
  const thin = paint.panelOpacity * 100 < panelMin || paint.terminalOpacity * 100 < terminalMin;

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
        {undoLegacy && <button type="button" className="bg-link" onClick={undoLegacy}>元に戻す</button>}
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
              const patch = applyBackgroundPreset(id, standard);
              // Imported values within the preset tolerance can round to a
              // different 1% step. The checked card shows what is on screen.
              const example = active ? plan : readingPlan(theme, { ...direct, ...patch });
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
                <button type="button" className="bg-link" title="端末と会話の不透明度を標準に戻す"
                  onClick={() => restore(applyBackgroundPreset("frosted", standard))}
                  disabled={current === "frosted"}>
                  <RotateCcw size={13} aria-hidden="true" />標準に戻す
                </button>
              </div>
              {!readable && <p>初回の調整で背景の見え方が変わります。</p>}
              <div className="bg-sliders" role="group" aria-labelledby={`${name}-opacity`}>
                <BackgroundRange label="端末" showBounds min={0} max={100} value={Math.round(paint.terminalOpacity * 100)}
                  change={v => onChange({ terminalOpacity: v / 100 })} />
                <BackgroundRange label="会話とパネル" showBounds min={0} max={100} value={Math.round(paint.panelOpacity * 100)}
                  change={v => onChange({ panelOpacity: v / 100 })} />
              </div>
              {plan.limited ? <p role="status">この配色では読みやすさを判定できません。</p>
                : thin && <p role="status">背景によっては文字が読みにくくなります。目安は端末 {terminalMin}%、会話 {panelMin}% です。</p>}
              {readable && <p className="bg-meta">
                <span>サイドバーは{plan.sidebar === paint.panelOpacity ? "会話と同じ" : ""} <b>{percent(plan.sidebar)}</b> です。</span>
                <span>端末の入力欄は <b>100%</b> で固定です。</span>
              </p>}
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
