import type { CSSProperties } from "react";
import type { ThemeBackgroundSettings, ThemeDefinition } from "../../types";
import { CHAT_FONT_SIZE_MAX, CHAT_FONT_SIZE_MIN, UI_DENSITY_TOKENS, type UiDensity } from "../../stores/themeStore";
import { lightnessLiftFor, macQuietTextOverrides, macSurfaceOverrides } from "../../lib/theme/macSurfaces";
import { flattenOnto, isMediaBackgroundActive, resolveTheme, resolvedThemeToCssVars, type ResolvedTheme } from "../../lib/theme/resolveTheme";
import { resolveAccentTextColor } from "../theme/colorContrast";
import { compositeOver } from "../../lib/theme/oklab";
import { DEFAULT_THEME_BACKGROUND } from "../../lib/themeBackgrounds";
import { IS_MAC } from "../../lib/keybindings";
import { MONO_FONT_FALLBACK, fontStackWithFallback, resolveUiFontFamily } from "../../lib/fontAvailability";

// Colour derivation no longer lives here. `resolveTheme()` in
// src/lib/theme/resolveTheme.ts owns every colour-mix, wallpaper alpha and
// light/dark branch that used to be inlined below, so the palette can be tested
// without rendering the app. This file only assembles the CSS custom property
// bag: typography and spacing from the density tokens, colours from the
// resolver.

export function dashboardTypographyVars(
  fontFamily: string,
  fontSize: number,
  lineHeight: number,
  uiFontScale: number,
) {
  return {
    "--cmux-dash-body-font": fontFamily,
    "--cmux-dash-font-size": `${Math.max(10, Math.round(fontSize * uiFontScale))}px`,
    "--cmux-dash-line-height": String(lineHeight),
  };
}

/** The chrome's fixed text sizes at 100%. Components use `--cmux-text-<px>` (11.5 is `11-5`), never a px size of their own. */
export const UI_TEXT_SIZES = [10, 11, 11.5, 12, 12.5, 13, 14, 15, 16, 17, 18, 19, 20] as const;

/** Small text keeps its size down to 90% and only shrinks below that. */
export function scaleUiText(px: number, scale: number): number {
  if (scale === 1) return px;
  const smallest = Math.min(px, 11) * Math.min(1, scale / 0.9);
  return Math.max(Math.round(smallest), Math.round(px * scale));
}

/** The size the conversation slider shows: the chosen one, or the trial view's own until there is one. */
export function conversationTextSize(chatFontSize: number | null, uiDensity: UiDensity, uiFontScale: number): number {
  const md = scaleUiText(Number.parseFloat(UI_DENSITY_TOKENS[uiDensity].fontMd), uiFontScale);
  return chatFontSize ?? Math.max(CHAT_FONT_SIZE_MIN, Math.min(CHAT_FONT_SIZE_MAX, Math.round((md * 14) / 13)));
}

/** The text sizes of the chrome, also used to hold one part still while the rest previews another scale. */
export function uiTextVars(uiDensity: UiDensity, uiFontScale: number): Record<string, string> {
  const densityTokens = UI_DENSITY_TOKENS[uiDensity];
  const scalePx = (value: string) => `${scaleUiText(Number.parseFloat(value), uiFontScale)}px`;
  return {
    "--cmux-font-size-xs": scalePx(densityTokens.fontXs),
    "--cmux-font-size-sm": scalePx(densityTokens.fontSm),
    "--cmux-font-size-md": scalePx(densityTokens.fontMd),
    ...Object.fromEntries(UI_TEXT_SIZES.map((px) =>
      [`--cmux-text-${String(px).replace(".", "-")}`, `${scaleUiText(px, uiFontScale)}px`])),
  };
}

/** macOS only; the arithmetic and its reasons live in macSurfaces. */
function macQuietTextCompensation(
  resolved: ResolvedTheme,
  surfaceLift: number,
): Record<string, string> {
  return IS_MAC ? macQuietTextOverrides({ ...resolved, surfaceLift }) : {};
}

export interface ThemeVarsInput {
  theme: ThemeDefinition;
  background: ThemeBackgroundSettings;
  uiDensity: UiDensity;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  uiFontScale: number;
  uiFontSource?: string | null;
  /** The chosen conversation size; unset takes conversationTextSize's default. */
  chatFontSize?: number | null;
  /** Platform for the UI-font default and system stack. */
  isMac?: boolean;
  /**
   * Whether a wallpaper is really being painted. Defaults to what the settings
   * ask for; the app passes the narrower answer, because a preset that has not
   * been downloaded yet must composite as if there were no wallpaper at all.
   */
  mediaActive?: boolean;
}

/**
 * The CSS custom property bag painted on the app root.
 *
 * Typography and spacing are derived here from the density tokens; every colour
 * comes from `resolveTheme()`. Exported (and pure) so the resolver's output can
 * be diffed against the pre-refactor derivation in tests — see
 * tests/unit/resolveTheme.test.ts.
 */
export function buildThemeVars(input: ThemeVarsInput): CSSProperties {
  const { theme, background, uiDensity, fontFamily, fontSize, lineHeight, uiFontScale } = input;
  const mediaActive = input.mediaActive ?? isMediaBackgroundActive(background);
  const uiFontFamily = resolveUiFontFamily(fontFamily, input.uiFontSource, input.isMac ?? false);

  const densityTokens = UI_DENSITY_TOKENS[uiDensity];
  const densitySpace = (base: number) => `${Math.round(base * densityTokens.spaceScale)}px`;

  const { resolved } = resolveTheme({ theme, background, mediaActive });

  // Named because the macOS surface pass reads the same map it writes into:
  // the lift is computed from the ground and panel tiers this theme resolved
  // to, not from the raw palette, so a wallpaper composite is accounted for.
  const themeVars = resolvedThemeToCssVars(resolved);

  const surfaceLift = lightnessLiftFor(themeVars["--cmux-bg"] ?? "", themeVars["--cmux-surface"] ?? "");
  const surfaceOverrides = macSurfaceOverrides({
    background: themeVars["--cmux-bg"] ?? "",
    surface: themeVars["--cmux-surface"] ?? "",
    tokens: themeVars,
  });

  return {
    "--cmux-font-ui": uiFontFamily,
    "--cmux-font-mono": fontStackWithFallback(fontFamily, MONO_FONT_FALLBACK),
    // :root resolves aliases there, so re-declare this at the themed root too.
    "--cmux-dash-ui-font": uiFontFamily,
    ...uiTextVars(uiDensity, uiFontScale),
    // Always set, so every conversation view and the settings slider agree on one size.
    "--cmux-chat-text-size": `${conversationTextSize(input.chatFontSize ?? null, uiDensity, uiFontScale)}px`,
    "--cmux-line-height-ui": densityTokens.lineHeightUi,
    "--cmux-read-font-size": `${Math.min(22, Math.max(12, Math.round(14 * uiFontScale) + (uiDensity === "relaxed" ? 1 : 0)))}px`,
    "--cmux-read-line-height": "1.7",
    ...dashboardTypographyVars(fontFamily, fontSize, lineHeight, uiFontScale),
    "--cmux-space-1": densitySpace(2),
    "--cmux-space-2": densitySpace(4),
    "--cmux-space-3": densitySpace(6),
    "--cmux-space-4": densitySpace(8),
    "--cmux-space-5": densitySpace(10),
    "--cmux-space-6": densitySpace(12),
    "--cmux-space-7": densitySpace(16),
    ...themeVars,
    ...(IS_MAC ? surfaceOverrides : {}),
    // The same lift, so the quiet glyphs travel with the panels they sit on
    // rather than staying put while the ground under them brightens.
    ...macQuietTextCompensation(resolved, IS_MAC ? surfaceLift : 0),
    colorScheme: resolved.colorScheme,
  } as CSSProperties;
}

/** Additional fact tokens are scoped to the list, preserving the chrome contract. */
export function buildLiveTailThemeVars(theme: ThemeDefinition): CSSProperties {
  const { resolved, surfaces } = resolveTheme({
    theme, background: { ...DEFAULT_THEME_BACKGROUND, solidSurfaces: true }, mediaActive: false,
  });
  const liveTailHosts = [surfaces.canvas, surfaces.surfaceLow, surfaces.surfaceRaised, surfaces.popover,
    flattenOnto(resolved.hover, surfaces.surfaceLow)].map(host => {
    // The dark ladder deliberately keeps these authored sRGB mix expressions.
    const mix = /^color-mix\(in srgb, (#[\da-f]{6}) ([\d.]+)%, white\)$/i.exec(host);
    return mix ? compositeOver(mix[1], Number(mix[2]) / 100, "#ffffff") : host;
  });
  const liveTailColor = (color: string) => liveTailHosts.reduce(
    (current, host) => resolveAccentTextColor(current, theme.chrome.text, host), color,
  );
  const liveTailVars = {
    "--cmux-live-tail-progress": liveTailColor(theme.status.done),
    "--cmux-live-tail-cmd": liveTailColor(theme.status.working),
    "--cmux-live-tail-waiting": liveTailColor(theme.status.waiting),
    "--cmux-live-tail-stale": liveTailColor(theme.status.error),
    "--cmux-live-tail-frozen": liveTailColor(theme.status.error),
    "--cmux-live-tail-error": liveTailColor(theme.status.error),
    "--cmux-live-tail-unreadable": liveTailColor(theme.chrome.textMuted),
    "--cmux-live-tail-alive": liveTailColor(theme.chrome.textMuted),
    "--cmux-live-tail-flash": "color-mix(in srgb, var(--cmux-live-tail-progress) 20%, transparent)",
  };
  return liveTailVars as CSSProperties;
}
