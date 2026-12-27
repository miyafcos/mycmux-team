import { useId, useState } from "react";
import type {
  ThemeColorScheme,
  ThemeDefinition,
  ThemeTweakColorKey,
  ThemeTweaks,
} from "../../types";
import {
  THEME_TWEAK_GROUPS,
  THEME_TWEAK_PRESETS,
  hasThemeTweak,
  readThemeColor,
} from "../../lib/themeTweaks";
import { appearanceStrings } from "../../lib/appearanceStrings";
import { SettingOpener, SettingSegmented } from "../settings/SettingControls";
import "./appearance.css";

interface ThemeTweakPanelProps {
  baseTheme: ThemeDefinition;
  themeTweaks: ThemeTweaks;
  setThemeTweakColor: (key: ThemeTweakColorKey, color: string) => void;
  applyThemeTweakPreset: (colors: Partial<Record<ThemeTweakColorKey, string>>) => void;
  clearThemeTweakColor: (key: ThemeTweakColorKey) => void;
}

interface TweakField {
  key: ThemeTweakColorKey;
  label: string;
  detail?: string;
}

const QUICK_TWEAK_FIELDS: TweakField[] = [
  { key: "chrome.accent", label: "アクセント", detail: "選択中・フォーカス" },
  { key: "chrome.background", label: "背景", detail: "アプリ全体" },
  { key: "chrome.surface", label: "パネル", detail: "サイドバー・設定画面" },
  { key: "chrome.border", label: "境界線", detail: "タブの表示範囲や区切り" },
  { key: "chrome.text", label: "UI 文字", detail: "メニュー・ラベル" },
  { key: "terminal.background", label: "端末背景", detail: "端末の文字の背景" },
  { key: "terminal.foreground", label: "端末文字", detail: "通常の出力文字" },
  { key: "terminal.cursor", label: "カーソル", detail: "入力位置" },
  { key: "terminal.selectionBackground", label: "選択範囲", detail: "ドラッグ選択" },
  { key: "status.working", label: "作業中", detail: "作業中の表示" },
  { key: "status.waiting", label: "待機", detail: "入力・承認待ち" },
  { key: "notification", label: "通知", detail: "バッジ・注意表示" },
];

const QUICK_TWEAK_KEYS = new Set<ThemeTweakColorKey>(QUICK_TWEAK_FIELDS.map((field) => field.key));

const MORE_GROUPS = THEME_TWEAK_GROUPS
  .map((group) => ({ ...group, fields: group.fields.filter((field) => !QUICK_TWEAK_KEYS.has(field.key)) }))
  .filter((group) => group.fields.length > 0);
const MORE_COUNT = MORE_GROUPS.reduce((count, group) => count + group.fields.length, 0);

const PRESET_SWATCH_KEYS: ThemeTweakColorKey[] = [
  "chrome.background",
  "chrome.surface",
  "chrome.text",
  "chrome.accent",
  "terminal.cursor",
];

const SIDES = [
  { value: "dark", label: appearanceStrings.colorsDark },
  { value: "light", label: appearanceStrings.colorsLight },
] as const;

function isLightColor(value: string): boolean {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) {
    return false;
  }

  const red = parseInt(match[1].slice(0, 2), 16);
  const green = parseInt(match[1].slice(2, 4), 16);
  const blue = parseInt(match[1].slice(4, 6), 16);
  return (red * 0.299 + green * 0.587 + blue * 0.114) / 255 > 0.62;
}

/** "Change colours one at a time": the ready-made sets, the common colours, then the rest. */
export function ThemeTweakPanel({
  baseTheme,
  themeTweaks,
  setThemeTweakColor,
  applyThemeTweakPreset,
  clearThemeTweakColor,
}: ThemeTweakPanelProps) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const moreId = useId();
  const [presetScheme, setPresetScheme] = useState<ThemeColorScheme>(() =>
    isLightColor(themeTweaks.colors["chrome.background"] ?? readThemeColor(baseTheme, "chrome.background"))
      ? "light"
      : "dark",
  );

  const colorRow = (field: TweakField) => (
    <div key={field.key} className="cmux-pick" title={field.detail}>
      <input
        type="color"
        aria-label={appearanceStrings.colorInput(field.label)}
        value={themeTweaks.colors[field.key] ?? readThemeColor(baseTheme, field.key)}
        onChange={(event) => setThemeTweakColor(field.key, event.target.value)}
      />
      <span>{field.label}</span>
      {hasThemeTweak(themeTweaks, field.key) && (
        <button type="button" className="cmux-set-opener" aria-label={appearanceStrings.colorResetLabel(field.label)}
          onClick={() => clearThemeTweakColor(field.key)}>
          {appearanceStrings.colorReset}
        </button>
      )}
    </div>
  );

  return (
    <div className="cmux-tweaks">
      <div className="cmux-set-message">
        <SettingSegmented label={appearanceStrings.colorSide} value={presetScheme} options={SIDES} onChange={setPresetScheme} />
      </div>
      <div className="cmux-pick-grid">
        {THEME_TWEAK_PRESETS.map((preset) => (
          <button type="button" key={preset.id} className="cmux-pick" data-tweak-preset={preset.id} title={preset.description}
            onClick={() => applyThemeTweakPreset(preset.colorsByScheme[presetScheme])}>
            <span>{preset.label}</span>
            <span className="cmux-swatches" aria-hidden="true">
              {PRESET_SWATCH_KEYS.map((key) => (
                <i key={key} style={{ background: preset.colorsByScheme[presetScheme][key] }} />
              ))}
            </span>
          </button>
        ))}
      </div>
      <div className="cmux-pick-group">{appearanceStrings.quickColors}</div>
      <div className="cmux-pick-grid">{QUICK_TWEAK_FIELDS.map(colorRow)}</div>
      <div className="cmux-set-message">
        <SettingOpener open={showAdvanced} controls={moreId} onToggle={() => setShowAdvanced(value => !value)}>
          {appearanceStrings.moreColors(MORE_COUNT)}
        </SettingOpener>
      </div>
      {showAdvanced && (
        <div id={moreId}>
          {MORE_GROUPS.map((group) => (
            <div key={group.id}>
              <div className="cmux-pick-group">{group.label}</div>
              <div className="cmux-pick-grid">{group.fields.map(colorRow)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
