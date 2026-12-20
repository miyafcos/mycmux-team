import type { CSSProperties } from "react";
import type { ThemeBackgroundSettings, ThemeDefinition } from "../../types";
import { isHexColor, mixHex, relativeLuminance } from "../../components/theme/colorContrast";
import { LEGACY_SURFACE_OPACITY_MIN } from "../themeBackgrounds";
import { colorWithOpacity } from "./colorPrimitives";
import { resolveSurfaceLadder } from "./resolveTheme";
import { resolveMinimumContrastRatio } from "./terminalContrast";

function floorPercent(bound: string, paper: string, light: boolean, limit: number): number {
  // Find the first 1% step whose worst possible pixel is on the readable
  // side of the luminance bound. The 4.7 target leaves room for 8-bit rounding.
  let lo = 10, hi = 100;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const y = relativeLuminance(mixHex(bound, paper, mid / 100)) + 0.05;
    if (light ? y >= limit : y <= limit) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Old opacities act as preferences. Do not flatten three choices into one max(). */
export function shownPercent(stored: number, min: number): number {
  const position = (stored - LEGACY_SURFACE_OPACITY_MIN) / (1 - LEGACY_SURFACE_OPACITY_MIN);
  return Math.round(min + (100 - min) * Math.max(0, Math.min(1, position)));
}

export function storedOpacity(shown: number, min: number): number {
  if (min >= 100) return 1;
  const position = (shown - min) / (100 - min);
  return LEGACY_SURFACE_OPACITY_MIN + (1 - LEGACY_SURFACE_OPACITY_MIN) * Math.max(0, Math.min(1, position));
}

export interface ReadingPlan {
  paint: ThemeBackgroundSettings;
  panelMin: number;
  terminalMin: number;
  sidebar: number;
  vars: CSSProperties;
  limited: boolean;
}

/** The settings cards and the work area must resolve exactly the same paint. */
export function readingPlan(
  theme: ThemeDefinition,
  bg: ThemeBackgroundSettings,
  paintable = true,
): ReadingPlan {
  const media = paintable && bg.mode !== "solid" && !bg.solidSurfaces;
  if (!media) {
    return {
      paint: { ...bg, terminalOpacity: 1, panelOpacity: 1 },
      panelMin: 100, terminalMin: 100, sidebar: 1, vars: {}, limited: false,
    };
  }
  if (!bg.surfacePolicy) {
    return {
      paint: bg,
      panelMin: LEGACY_SURFACE_OPACITY_MIN * 100,
      terminalMin: LEGACY_SURFACE_OPACITY_MIN * 100,
      sidebar: bg.panelOpacity, vars: {}, limited: false,
    };
  }

  const direct = bg.surfacePolicy === "direct-v2";
  const { chrome, terminal } = theme;
  const safe = [chrome.text, chrome.surface, chrome.background, terminal.background, terminal.foreground]
    .every(isHexColor);
  const level = (color: string) => relativeLuminance(color) + 0.05;
  // A light theme can have dark custom surfaces. Preserve v1's original fallback
  // during migration, then calculate advice against the actual text and surface.
  const light = direct && safe ? level(chrome.text) < level(chrome.surface) : theme.colorScheme === "light";
  const reversed = (ink: string, paper: string) =>
    light ? level(ink) >= level(paper) : level(ink) <= level(paper);
  if (!safe || reversed(chrome.text, chrome.surface) || reversed(chrome.text, chrome.background)
    || reversed(terminal.foreground, terminal.background)) {
    return {
      paint: direct ? bg : { ...bg, panelOpacity: 1, terminalOpacity: 1 },
      panelMin: 100, terminalMin: 100, sidebar: direct ? bg.panelOpacity : 1, vars: {}, limited: true,
    };
  }

  // The brightest (dark theme) or darkest (light theme) possible pixel,
  // independent of the asset, animation time, crop or window size.
  const bound = light ? "#000000" : "#ffffff";
  const target = 4.7;
  const threshold = (ink: number) => light ? ink * target : ink / target;
  const tone = (amount: number) => mixHex(chrome.text, chrome.surface, amount);
  const panelLimit = threshold(level(tone(0.13)));
  const panelMin = Math.max(
    floorPercent(bound, chrome.surface, light, panelLimit),
    floorPercent(bound, chrome.background, light, panelLimit),
  );
  const { surfaceLow } = resolveSurfaceLadder(theme);
  const sideMin = floorPercent(bound, surfaceLow, light, threshold(level(tone(0.20))));
  // xterm measures against the theme's unblended terminal colour.
  const paper = level(terminal.background);
  const ratio = resolveMinimumContrastRatio({ mediaActive: true, isLight: light });
  const terminalMin = floorPercent(bound, terminal.background, light, threshold(light ? paper / ratio : paper * ratio));
  const panelOpacity = direct ? bg.panelOpacity : shownPercent(bg.panelOpacity, panelMin) / 100;
  const terminalOpacity = direct ? bg.terminalOpacity : shownPercent(bg.terminalOpacity, terminalMin) / 100;
  const sidebar = direct ? panelOpacity : Math.max(sideMin / 100, panelOpacity);
  return {
    paint: { ...bg, panelOpacity, terminalOpacity },
    panelMin, terminalMin, sidebar, limited: false,
    vars: {
      "--cmux-sidebar": colorWithOpacity(surfaceLow, sidebar),
      "--cmux-text-secondary": tone(0.09),
      "--cmux-text-tertiary": tone(0.13),
      "--cmux-text-dim": tone(0.13),
    } as CSSProperties,
  };
}

/** Convert only v1. Hidden surfaces retain their visible settings for the next scene. */
export function migrateSurfaceOpacity(theme: ThemeDefinition, bg: ThemeBackgroundSettings, preserveSidebar = false): ThemeBackgroundSettings {
  if (bg.surfacePolicy !== "readable-v1") return bg;
  const { paint: { panelOpacity, terminalOpacity }, sidebar } = readingPlan(theme, { ...bg, mode: "scene", solidSurfaces: false });
  // v2 has a single panel value. Keep the old pair losslessly until the
  // first opacity edit if the sidebar had its own higher floor.
  if (preserveSidebar && sidebar > panelOpacity) return bg;
  return { ...bg, surfacePolicy: "direct-v2", panelOpacity, terminalOpacity };
}
