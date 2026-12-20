import { useEffect } from "react";
import { displayedBackground, useThemeStore } from "../../stores/themeStore";
import { cachedWallpaperPath, refreshWallpaperCache, resolveEffectiveMediaActive, useWallpaperCache } from "../../lib/wallpaperCache";
import { resolveCompositionPolicy } from "../../lib/theme/resolveTheme";
import { AppBackgroundLayer } from "../theme/AppBackgroundLayer";

/** Detached hosts have no AppShell or background of their own. Use the same
 * painter only while covered, without publishing media state to terminals. */
export default function DetachedDashboardBackground() {
  const background = useThemeStore(displayedBackground);
  const theme = useThemeStore(state => state.theme);
  const cache = useWallpaperCache();
  const preset = background.mode === "preset";
  useEffect(() => { if (preset) void refreshWallpaperCache(); }, [preset, background.presetId]);
  const active = resolveEffectiveMediaActive(background, cache);
  const composition = resolveCompositionPolicy(theme, background, active);
  return <AppBackgroundLayer
    background={background.surfacePolicy && !active ? { ...background, mode: "solid" } : background}
    presetImagePath={preset ? cachedWallpaperPath(background.presetId, cache) : ""}
    tone={composition.wallpaperTone}
    toneColor={composition.wallpaperToneColor}
    sidebarWidth={0}
  />;
}
