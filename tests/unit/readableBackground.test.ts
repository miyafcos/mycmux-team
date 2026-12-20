import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_THEME_BACKGROUND,
  READABLE_THEME_BACKGROUND,
  isDefaultThemeBackground,
  normalizeThemeBackground,
  themeTweaksForLoad,
} from "../../src/lib/themeBackgrounds";
import { applyBackgroundPreset, resolveBackgroundPreset } from "../../src/lib/theme/backgroundPresets";
import { readingPlan } from "../../src/lib/theme/readingSurfaces";
import { displayedBackground, useThemeStore } from "../../src/stores/themeStore";

const current = useThemeStore.getState;
const saved = () => current().themeTweaks;
const visible = () => displayedBackground(current());
const converted = (background = READABLE_THEME_BACKGROUND) => {
  const { panelOpacity, terminalOpacity } = readingPlan(current().theme, { ...background, mode: "scene", surfacePolicy: "readable-v1" }).paint;
  return { ...background, surfacePolicy: "direct-v2" as const, panelOpacity, terminalOpacity };
};
const load = (themeTweaks: unknown, themeId = "mayonaka") => current().hydrateSettings({
  themeId, themeTweaks: themeTweaksForLoad(themeTweaks),
});
const reload = () => load(JSON.parse(JSON.stringify(saved())), current().themeId);
const old = {
  enabled: true, colors: { "chrome.accent": "#ff5500" },
  background: { mode: "scene", sceneId: "old-id", imageDim: 0.28, panelOpacity: 0.41, terminalOpacity: 0.34 },
};

beforeEach(() => load(old));

describe("reading surface migration", () => {
  it("leaves the store unmarked before successful hydration, including malformed and previously edited settings", () => {
    current().hydrateSettings({});
    expect(visible().surfacePolicy).toBeUndefined();
    for (const existing of [
      { background: {} }, { background: null }, { enabled: true }, { colors: { "chrome.text": "#ffffff" } },
      { background: { surfacePolicy: "unknown" } }, { background: { surfacePolicy: true } }, { enabled: "false" },
      null, 2, [],
    ]) {
      load(existing);
      expect(visible().surfacePolicy).toBeUndefined();
    }
  });

  it.each([undefined, {}, { enabled: false, colors: {} }])("initializes settings without a background once (%j)", settings => {
    load(settings);
    expect(visible()).toEqual(converted());
    reload();
    expect(visible()).toEqual(converted());
    current().setThemeBackground({ mode: "preset", presetId: "snowy" });
    expect(resolveBackgroundPreset(visible(), converted())).toBe("frosted");
    current().setThemeBackground(applyBackgroundPreset("clear"));
    current().setThemeBackground({ mode: "scene", sceneId: "winter-night" });
    expect(resolveBackgroundPreset(visible(), converted())).toBe("clear");
    expect(visible().surfacePolicy).toBe("direct-v2");
    reload();
    expect(resolveBackgroundPreset(visible(), converted())).toBe("clear");
  });

  it("keeps imageDim, the scene fallback and old values through cancellation, adoption and an older save", () => {
    expect(visible()).toMatchObject({
      mode: "scene", sceneId: "winter-night", wallpaperTone: -0.28, panelOpacity: 0.41, terminalOpacity: 0.34,
    });
    const before = saved();
    expect(visible().surfacePolicy).toBeUndefined();
    current().previewReadableBackground();
    expect(visible()).toEqual(converted(before.background));
    current().setThemeBackground({ panelOpacity: 0.54, sceneId: "summer-seaside", completionFireworks: false });
    expect(saved()).toBe(before);
    current().cancelBackgroundPreview();
    expect(visible()).toBe(before.background);
    current().previewReadableBackground();
    current().setThemeBackground({ terminalOpacity: 0.23 });
    current().setThemeTweakColor("chrome.accent", "#ddec00");
    const trial = visible();
    expect(saved().background).toEqual(before.background);
    current().adoptBackgroundPreview();
    expect(current().backgroundPreview).toBeNull();
    expect(saved().background).toEqual(trial);
    expect(saved().colors["chrome.accent"]).toBe("#ddec00");
    reload();
    expect(visible()).toEqual(trial);
    expect(visible()).toMatchObject({ surfacePolicy: "direct-v2", wallpaperTone: -0.28, terminalOpacity: 0.23 });
    const { surfacePolicy: _dropped, ...olderSave } = visible();
    load({ ...saved(), background: olderSave });
    reload();
    expect(visible()).toEqual(olderSave);
    expect(readingPlan(current().theme, visible()).paint.terminalOpacity).toBe(0.23);
  });

  it("drops a trial on a theme switch, undo or external hydration", () => {
    const original = saved();
    current().previewReadableBackground();
    current().setThemeBackground({ mode: "solid" });
    current().setTheme("geppaku");
    expect(current().backgroundPreview).toBeNull();
    expect(visible()).toEqual(original.background);
    current().previewReadableBackground();
    current().restoreThemeSnapshot();
    expect(current().backgroundPreview).toBeNull();
    expect(saved()).toEqual(original);
    current().previewReadableBackground();
    load({ background: READABLE_THEME_BACKGROUND });
    current().adoptBackgroundPreview();
    expect(visible()).toEqual(converted());
  });

  it("makes a trial reset temporary, and clears hidden edit marks and the restore memo on a real reset", () => {
    const before = saved();
    current().previewReadableBackground();
    current().resetThemeBackground();
    expect(visible()).toEqual(converted());
    expect(saved()).toBe(before);
    current().cancelBackgroundPreview();
    expect(visible()).toEqual(before.background);
    current().resetThemeBackground();
    expect(visible()).toEqual(DEFAULT_THEME_BACKGROUND);
    current().setThemeBackground({ mode: "solid" });
    expect(isDefaultThemeBackground(visible())).toBe(false);
    current().resetThemeBackground();
    expect(visible()).toEqual(DEFAULT_THEME_BACKGROUND);
    expect(saved().colors).toEqual(old.colors);
    current().setTheme("hanabi");
    expect(saved().hanabiBackgroundRestore).toEqual(DEFAULT_THEME_BACKGROUND);
    current().resetThemeBackground();
    expect(saved()).not.toHaveProperty("hanabiBackgroundRestore");
    expect(visible()).toEqual(DEFAULT_THEME_BACKGROUND);
    current().setTheme("mayonaka");
    current().setTheme("hanabi");
    expect(visible()).toMatchObject({ panelOpacity: 0.55, terminalOpacity: 0.25 });
  });

  it("preserves the adopted policy on both sides of the automatic Hanabi restore, including JSON and undo", () => {
    load({ background: DEFAULT_THEME_BACKGROUND });
    current().setTheme("hanabi");
    const before = saved();
    current().previewReadableBackground();
    current().setThemeBackground({ completionFireworks: false });
    expect(saved()).toBe(before);
    current().adoptBackgroundPreview();
    const restore = converted();
    expect(saved().hanabiBackgroundRestore).toEqual(restore);
    reload();
    const adopted = saved();
    current().setTheme("geppaku");
    expect(visible()).toEqual({ ...restore, completionFireworks: false });
    current().restoreThemeSnapshot();
    expect(saved()).toEqual(adopted);
    current().setTheme("mayonaka");
    expect(visible()).toEqual({ ...restore, completionFireworks: false });
    current().setTheme("hanabi");
    expect(resolveBackgroundPreset(visible(), converted())).toBe("frosted");
    expect(visible().mode).toBe("scene");
    current().setThemeBackground(applyBackgroundPreset("clear"));
    expect(saved().hanabiBackgroundRestore).toBeUndefined();
    reload();
    current().setTheme("geppaku");
    expect(visible()).toMatchObject({ mode: "scene", terminalOpacity: 0.15, surfacePolicy: "direct-v2" });
    current().resetThemeTweaks();
    expect(visible()).toEqual(converted());
  });

  it("never revives a dropped policy from a mismatched or damaged restore memo", () => {
    for (const restore of [READABLE_THEME_BACKGROUND, { ...DEFAULT_THEME_BACKGROUND, surfacePolicy: "unknown" }]) {
      load({ background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene" }, hanabiBackgroundRestore: restore }, "hanabi");
      expect(saved()).not.toHaveProperty("hanabiBackgroundRestore");
      current().setTheme("mayonaka");
      expect(visible().surfacePolicy).toBeUndefined();
      expect(normalizeThemeBackground(visible())).toEqual(visible());
    }
  });
});
