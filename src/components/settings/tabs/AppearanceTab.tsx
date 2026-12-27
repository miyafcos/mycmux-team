import { useEffect, useId, useState } from "react";
import {
  CHAT_FONT_SIZE_MAX,
  CHAT_FONT_SIZE_MIN,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  QUICK_SIZES,
  TERMINAL_FONT_PRESETS,
  UI_FONT_SCALE_DEFAULT,
  UI_FONT_SCALE_MAX,
  UI_FONT_SCALE_MIN,
  UI_FONT_SCALE_STEP,
  useThemeStore,
} from "../../../stores/themeStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { appearanceStrings } from "../../../lib/appearanceStrings";
import { isDefaultThemeBackground } from "../../../lib/themeTweaks";
import { conversationTextSize } from "../../layout/themeVars";
import { getTheme } from "../../theme/themeDefinitions";
import { FontList, fontName } from "../../theme/ThemeFontSettings";
import { ThemeBackgroundPanel } from "../../theme/ThemeBackgroundPanel";
import { ThemePicker, ThemeTone } from "../../theme/ThemePicker";
import { ThemeTweakPanel } from "../../theme/ThemeTweakPanel";
import {
  SettingCard, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingScreenName,
  SettingSegmented, SettingSlider,
} from "../SettingControls";
import "../../theme/appearance.css";

const UI_FONT_OPTIONS = [
  { value: "auto", label: appearanceStrings.uiFontAuto },
  { value: "system", label: appearanceStrings.uiFontSystem },
  { value: "terminal", label: appearanceStrings.uiFontTerminal },
] as const;

const QUICK_SIZE_OPTIONS = [
  { value: "small", label: appearanceStrings.sizeSmall },
  { value: "medium", label: appearanceStrings.sizeMedium },
  { value: "large", label: appearanceStrings.sizeLarge },
] as const;

const DENSITY_OPTIONS = [
  { value: "compact", label: appearanceStrings.densityCompact },
  { value: "standard", label: appearanceStrings.densityStandard },
  { value: "relaxed", label: appearanceStrings.densityRelaxed },
] as const;

/**
 * The four size sliders. While one is dragged only the screen beside the dialog
 * follows (`previewDrag`); letting go saves the value.
 */
function TextSizeCard() {
  const fontSize = useThemeStore((s) => s.fontSize);
  const lineHeight = useThemeStore((s) => s.lineHeight);
  const fontFamily = useThemeStore((s) => s.fontFamily);
  const chatFontSize = useThemeStore((s) => s.chatFontSize);
  const uiDensity = useThemeStore((s) => s.uiDensity);
  const uiFontScale = useThemeStore((s) => s.uiFontScale);
  const drag = useThemeStore((s) => s.dragPreview);
  const previewDrag = useThemeStore((s) => s.previewDrag);
  const chatShown = conversationTextSize(chatFontSize, uiDensity, uiFontScale);
  const percent = Math.round(uiFontScale * 100);
  const quickSize = QUICK_SIZE_OPTIONS.find(({ value }) => {
    const size = QUICK_SIZES[value];
    return fontSize === size.fontSize && chatShown === size.chatFontSize
      && uiFontScale === size.uiFontScale && uiDensity === size.uiDensity;
  })?.value ?? null;

  const cancelDrag = () => previewDrag(null);
  const settle = (save: () => void) => {
    save();
    previewDrag(null);
  };

  return (
    <SettingCard>
      <SettingHeading>{appearanceStrings.textSize}</SettingHeading>
      <SettingRow name={appearanceStrings.quickSize} note={appearanceStrings.quickSizeNote}>
        <SettingSegmented label={appearanceStrings.quickSize} value={quickSize} options={QUICK_SIZE_OPTIONS}
          onChange={(size) => useThemeStore.getState().applyQuickSize(size)} />
      </SettingRow>
      <SettingSlider label={appearanceStrings.terminalSize} value={drag?.fontSize ?? fontSize}
        min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} initial={14} format={(value) => `${value} px`}
        onChange={(value) => previewDrag(value === fontSize ? null : { fontSize: value })}
        onCancel={cancelDrag} onCommit={(value) => settle(() => useThemeStore.getState().setFontSize(value))} />
      <SettingSlider label={appearanceStrings.lineHeight} value={drag?.lineHeight ?? lineHeight}
        min={1} max={1.8} step={0.05}
        initial={TERMINAL_FONT_PRESETS.find((preset) => preset.value === fontFamily)?.recommendedLineHeight ?? 1.35}
        format={(value) => value.toFixed(2)}
        onChange={(value) => previewDrag(value === lineHeight ? null : { lineHeight: value })}
        onCancel={cancelDrag} onCommit={(value) => settle(() => useThemeStore.getState().setLineHeight(value))} />
      <SettingSlider label={appearanceStrings.chatSize} value={drag?.chatFontSize ?? chatShown}
        min={CHAT_FONT_SIZE_MIN} max={CHAT_FONT_SIZE_MAX} initial={14} format={(value) => `${value} px`}
        onChange={(value) => previewDrag(value === chatShown ? null : { chatFontSize: value })}
        onCancel={cancelDrag} onCommit={(value) => settle(() => {
          // Letting go where it started must not turn the per-view sizes into one.
          if (value !== chatShown) useThemeStore.getState().setChatFontSize(value);
        })} />
      <SettingSlider label={appearanceStrings.uiScale}
        value={drag?.uiFontScale === undefined ? percent : Math.round(drag.uiFontScale * 100)}
        min={Math.round(UI_FONT_SCALE_MIN * 100)} max={Math.round(UI_FONT_SCALE_MAX * 100)}
        step={Math.round(UI_FONT_SCALE_STEP * 100)} initial={Math.round(UI_FONT_SCALE_DEFAULT * 100)}
        format={(value) => `${value}%`}
        onChange={(value) => previewDrag(value === percent ? null : { uiFontScale: value / 100 })}
        onCancel={cancelDrag} onCommit={(value) => settle(() => useThemeStore.getState().setUiFontScale(value / 100))} />
      {uiFontScale !== UI_FONT_SCALE_DEFAULT && <div className="cmux-set-message">
        <button type="button" className="cmux-set-opener" aria-label={appearanceStrings.uiScaleResetLabel}
          onClick={() => settle(() => useThemeStore.getState().setUiFontScale(UI_FONT_SCALE_DEFAULT))}>
          {appearanceStrings.uiScaleReset}
        </button>
      </div>}
      <SettingRow name={appearanceStrings.density} note={appearanceStrings.densityNote}>
        <SettingSegmented label={appearanceStrings.density} value={uiDensity} options={DENSITY_OPTIONS}
          onChange={(density) => useThemeStore.getState().setUiDensity(density)} />
      </SettingRow>
    </SettingCard>
  );
}

export function AppearanceTab() {
  const themeId = useThemeStore((s) => s.themeId);
  const fontFamily = useThemeStore((s) => s.fontFamily);
  const setFontFamily = useThemeStore((s) => s.setFontFamily);
  const setLineHeight = useThemeStore((s) => s.setLineHeight);
  const uiFontSource = useThemeStore((s) => s.uiFontSource);
  const setUiFontSource = useThemeStore((s) => s.setUiFontSource);
  const themeTweaks = useThemeStore((s) => s.themeTweaks);
  const previewing = useThemeStore((s) => s.backgroundPreview !== null);
  const defaultBackground = useThemeStore(
    (s) => isDefaultThemeBackground(s.backgroundPreview?.background ?? s.themeTweaks.background));
  const setThemeTweakColor = useThemeStore((s) => s.setThemeTweakColor);
  const applyThemeTweakPreset = useThemeStore((s) => s.applyThemeTweakPreset);
  const setThemeBackground = useThemeStore((s) => s.setThemeBackground);
  const resetThemeBackground = useThemeStore((s) => s.resetThemeBackground);
  const clearThemeTweakColor = useThemeStore((s) => s.clearThemeTweakColor);
  const resetThemeTweaks = useThemeStore((s) => s.resetThemeTweaks);
  const terminalRenderer = useSettingsStore((s) => s.terminalRenderer);
  const setTerminalRenderer = useSettingsStore((s) => s.setTerminalRenderer);
  const advancedOpen = useSettingsStore((s) => s.appearanceAdvancedOpen);
  const setAdvancedOpen = useSettingsStore((s) => s.setAppearanceAdvancedOpen);
  const [list, setList] = useState<"theme" | "font" | null>(null);
  const [colorsOpen, setColorsOpen] = useState(false);
  const id = useId();

  // A drag cut short by closing the dialog must not stay on screen.
  useEffect(() => () => useThemeStore.getState().previewDrag(null), []);

  const theme = getTheme(themeId);
  const changedColors = Object.keys(themeTweaks.colors).length;
  const toggle = (name: "theme" | "font") => setList(list === name ? null : name);

  return (
    <div style={{ height: "100%", minHeight: 0, overflowY: "auto", padding: 18 }}>
      <SettingScreenName>{appearanceStrings.screen}</SettingScreenName>

      <SettingCard>
        <SettingRow name={appearanceStrings.theme} note={appearanceStrings.themeNote}>
          <SettingOpener open={list === "theme"} controls={`${id}-theme`} onToggle={() => toggle("theme")}>
            <ThemeTone theme={theme} />{theme.name}
          </SettingOpener>
        </SettingRow>
        {list === "theme" && <SettingDetail id={`${id}-theme`}><ThemePicker /></SettingDetail>}
        <SettingRow name={appearanceStrings.font} note={appearanceStrings.fontNote}>
          <SettingOpener open={list === "font"} controls={`${id}-font`} onToggle={() => toggle("font")}>
            {fontName(fontFamily)}
          </SettingOpener>
        </SettingRow>
        {list === "font" && (
          <SettingDetail id={`${id}-font`}>
            <FontList fontFamily={fontFamily} setFontFamily={setFontFamily} setLineHeight={setLineHeight} />
          </SettingDetail>
        )}
        <SettingRow name={appearanceStrings.uiFont} note={appearanceStrings.uiFontNote}>
          <SettingSegmented label={appearanceStrings.uiFont}
            value={uiFontSource === "system" || uiFontSource === "terminal" ? uiFontSource : "auto"}
            options={UI_FONT_OPTIONS}
            onChange={(source) => setUiFontSource(source === "auto" ? null : source)} />
        </SettingRow>
      </SettingCard>

      <TextSizeCard />

      <SettingCard>
        <SettingHeading>{appearanceStrings.background}</SettingHeading>
        <ThemeBackgroundPanel background={themeTweaks.background} setThemeBackground={setThemeBackground} />
      </SettingCard>

      <SettingCard>
        <SettingOpener fold open={advancedOpen} controls="appearance-advanced" onToggle={() => setAdvancedOpen(!advancedOpen)}>
          {appearanceStrings.advancedToggle}
        </SettingOpener>
        {advancedOpen && (
          <div id="appearance-advanced">
            <SettingRow name={appearanceStrings.rendererHeading} note={appearanceStrings.rendererHint}>
              <SettingSegmented label={appearanceStrings.rendererHeading} value={terminalRenderer}
                options={[
                  { value: "auto", label: appearanceStrings.rendererAuto },
                  { value: "dom", label: appearanceStrings.rendererDom },
                  { value: "webgl", label: appearanceStrings.rendererWebgl },
                ]}
                onChange={setTerminalRenderer} />
            </SettingRow>
            <SettingRow name={appearanceStrings.colors} note={appearanceStrings.colorsNote}>
              <SettingOpener open={colorsOpen} controls={`${id}-colors`} onToggle={() => setColorsOpen(!colorsOpen)}>
                {appearanceStrings.choose}
              </SettingOpener>
            </SettingRow>
            {colorsOpen && (
              <SettingDetail id={`${id}-colors`}>
                <ThemeTweakPanel baseTheme={theme} themeTweaks={themeTweaks} setThemeTweakColor={setThemeTweakColor}
                  applyThemeTweakPreset={applyThemeTweakPreset} clearThemeTweakColor={clearThemeTweakColor} />
              </SettingDetail>
            )}
            <SettingRow name={appearanceStrings.resetRow} note={appearanceStrings.resetRowNote}>
              <button type="button" className="cmux-set-opener" title={appearanceStrings.resetBackgroundTitle}
                disabled={defaultBackground} onClick={resetThemeBackground}>
                {appearanceStrings.resetBackgroundLabel}
              </button>
              <button type="button" className="cmux-set-opener" title={appearanceStrings.resetTweaksTitle}
                disabled={previewing || (changedColors === 0 && defaultBackground)} onClick={resetThemeTweaks}>
                {appearanceStrings.resetAllTweaksLabel}
              </button>
            </SettingRow>
          </div>
        )}
      </SettingCard>
    </div>
  );
}
