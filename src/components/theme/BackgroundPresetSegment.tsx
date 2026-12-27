import { useState } from "react";
import type { ThemeBackgroundSettings } from "../../types";
import { appearanceStrings } from "../../lib/appearanceStrings";
import {
  applyBackgroundPreset,
  resolveBackgroundPreset,
  type BackgroundPresetId,
} from "../../lib/theme/backgroundPresets";
import { DEFAULT_THEME_BACKGROUND, READABLE_THEME_BACKGROUND } from "../../lib/themeBackgrounds";
import { migrateSurfaceOpacity, readingPlan } from "../../lib/theme/readingSurfaces";
import { useThemeStore } from "../../stores/themeStore";
import { backgroundSlider } from "./backgroundSlider";
import { SettingDetail, SettingRow, SettingSegmented, SettingSlider } from "../settings/SettingControls";

interface BackgroundPresetSegmentProps {
  background: ThemeBackgroundSettings;
  /** Whether a picture is painted behind the text at all. */
  available: boolean;
  onChange: (values: Partial<ThemeBackgroundSettings>) => void;
}

const CHOICES = [
  { value: "solid", label: appearanceStrings.backgroundPresetSolid },
  { value: "frosted", label: appearanceStrings.veilStandard },
  { value: "clear", label: appearanceStrings.veilClear },
  { value: "custom", label: appearanceStrings.veilManual },
] as const;

const percent = (value: number) => Math.round(value * 100);

/** How strongly the picture is covered behind terminal and conversation text. */
export function BackgroundPresetSegment({ background, available, onChange }: BackgroundPresetSegmentProps) {
  const theme = useThemeStore(state => state.theme);
  const drag = useThemeStore(state => state.dragPreview?.background);
  const [manual, setManual] = useState(false);
  const readable = Boolean(background.surfacePolicy);
  const standard = migrateSurfaceOpacity(theme, READABLE_THEME_BACKGROUND);
  const current = resolveBackgroundPreset(migrateSurfaceOpacity(theme, background), readable ? standard : DEFAULT_THEME_BACKGROUND);
  const direct = { ...background, surfacePolicy: "direct-v2" as const };
  const { paint, panelMin, terminalMin, limited } = readingPlan(
    theme, background.surfacePolicy === "readable-v1" ? background : direct, available);
  const value: BackgroundPresetId = background.solidSurfaces ? "solid" : manual ? "custom" : current;
  const thin = percent(paint.panelOpacity) < panelMin || percent(paint.terminalOpacity) < terminalMin;
  const painted = available && !background.solidSurfaces;

  function pick(id: BackgroundPresetId) {
    setManual(id === "custom");
    if (id === value) return;
    if (id !== "custom") onChange(applyBackgroundPreset(id, standard));
    else if (background.solidSurfaces) onChange({ solidSurfaces: false });
  }

  const slider = (label: string, key: "terminalOpacity" | "panelOpacity") => {
    const committed = percent(paint[key]);
    return (
      <SettingSlider label={label} value={drag ? percent(drag[key]) : committed} min={0} max={100}
        initial={percent(standard[key])} format={(next) => `${next}%`}
        {...backgroundSlider(key, committed, patch => {
          setManual(true);
          onChange(patch);
        })} />
    );
  };

  return (
    <div className="bg-surfaces">
      <SettingRow name={appearanceStrings.backgroundPresetAriaLabel} note={appearanceStrings.veilNote} off={!available}>
        <SettingSegmented label={appearanceStrings.backgroundPresetAriaLabel} value={value} options={CHOICES} onChange={pick} />
      </SettingRow>
      {!available && background.mode !== "solid" && <p className="cmux-set-message">{appearanceStrings.veilPending}</p>}
      {painted && (limited
        ? <p className="cmux-set-message" role="status">{appearanceStrings.veilUnknown}</p>
        : thin && <p className="cmux-set-message" role="status">{appearanceStrings.veilThin(terminalMin, panelMin)}</p>)}
      {painted && value === "custom" && (
        <SettingDetail>
          {!readable && <p className="cmux-set-message">{appearanceStrings.veilFirstChange}</p>}
          {slider(appearanceStrings.veilTerminal, "terminalOpacity")}
          {slider(appearanceStrings.veilPanel, "panelOpacity")}
        </SettingDetail>
      )}
    </div>
  );
}
