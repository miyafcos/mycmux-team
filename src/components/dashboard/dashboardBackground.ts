import { useMemo, useSyncExternalStore, type CSSProperties } from "react";
import { isDetachedDashboardHost } from "../../lib/dashboardHost";
import { backgroundPixel, surfaceInk, useSurfaceInk } from "../../lib/theme/surfaceInk";
import { colorWithOpacity } from "../../lib/theme/colorPrimitives";
import { compositeOver } from "../../lib/theme/oklab";
import { readingPlan } from "../../lib/theme/readingSurfaces";
import { TEXT_CONTRAST_FLOOR, textOnColor } from "../../lib/theme/resolveTheme";
import { cachedWallpaperPath, getWallpaperCacheSnapshot, resolveEffectiveMediaActive, subscribeWallpaperCache } from "../../lib/wallpaperCache";
import { displayedBackground, useThemeStore } from "../../stores/themeStore";
import type { ThemeBackgroundSettings, ThemeDefinition } from "../../types";
import { applyContrastFloor, contrastRatio, isHexColor } from "../theme/colorContrast";

export function dashboardSceneInk(theme: ThemeDefinition, background: ThemeBackgroundSettings) {
  if (!background.showOnDashboard || background.mode !== "scene" || background.solidSurfaces
    || background.surfacePolicy === "readable-v1" || background.panelOpacity >= 1) return undefined;
  const { surface, text } = theme.chrome;
  if (!isHexColor(surface) || !isHexColor(text)) return undefined;
  const panel = compositeOver(surface, background.panelOpacity, backgroundPixel(theme, background));
  if (background.surfacePolicy === "direct-v2") {
    return background.panelOpacity * 100 < readingPlan(theme, background).panelMin ? surfaceInk(panel) : undefined;
  }
  return contrastRatio(text, panel) < TEXT_CONTRAST_FLOOR ? textOnColor(panel) : undefined;
}

export function useDashboardBackground() {
  const background = useThemeStore(displayedBackground);
  const theme = useThemeStore(state => state.theme);
  const enabled = background.showOnDashboard === true;
  const detached = enabled && isDetachedDashboardHost();
  const cache = useSyncExternalStore(subscribeWallpaperCache, getWallpaperCacheSnapshot, getWallpaperCacheSnapshot);
  const active = enabled && resolveEffectiveMediaActive(background, cache);
  const plan = useMemo(() => readingPlan(theme, background, active), [theme, background, active]);
  const thin = background.surfacePolicy === "direct-v2" && plan.paint.panelOpacity * 100 < plan.panelMin;
  const { panelInk } = useSurfaceInk(theme, background, cachedWallpaperPath(background.presetId, cache), thin, false);
  return useMemo(() => {
    const ink = panelInk ?? dashboardSceneInk(theme, background);
    const panel = detached ? colorWithOpacity(theme.chrome.surface, plan.paint.panelOpacity) : undefined;
    // A custom surface can reverse the theme's brightness while the
    // completion mark still uses its original green.
    const { surface } = theme.chrome;
    const { done } = theme.status;
    const completion = enabled && !ink && isHexColor(done) && isHexColor(surface)
      && contrastRatio(done, surface) < TEXT_CONTRAST_FLOOR
      ? applyContrastFloor(done, textOnColor(surface), surface, 7) : undefined;
    const style = panel || ink || completion ? {
      "--dashboard-panel": panel, "--dashboard-ink": ink, "--dashboard-completion": completion,
    } as CSSProperties : undefined;
    return { enabled, style, adjustInk: Boolean(ink), thin: panelInk ? panelInk === "#ffffff" ? "dark" : "light" : undefined };
  }, [enabled, detached, theme, background, plan, panelInk]);
}
