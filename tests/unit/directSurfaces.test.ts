import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME_BACKGROUND, normalizeThemeBackground, READABLE_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { readingPlan } from "../../src/lib/theme/readingSurfaces";
import { applyBackgroundPreset } from "../../src/lib/theme/backgroundPresets";
import { displayedBackground, useThemeStore } from "../../src/stores/themeStore";
import { getTheme, THEMES } from "../../src/components/theme/themeDefinitions";

const current = useThemeStore.getState;
const scene = { ...READABLE_THEME_BACKGROUND, mode: "scene" as const, sceneId: "lantern-river" as const,
  panelOpacity: 0.25, terminalOpacity: 0.15, showOnDashboard: true };
const load = (background: unknown) => current().hydrateSettings({ themeId: "geppaku", themeTweaks: { background } });
const reload = () => current().hydrateSettings(JSON.parse(JSON.stringify({ themeId: current().themeId, themeTweaks: current().themeTweaks })));

describe("direct background opacity", () => {
  it("restores the original theme text and removes the edge on opaque light-panel popups", () => {
    const css = readFileSync(new URL("../../src/components/theme/themeBackground.css", import.meta.url), "utf8");
    const popup = css.match(/\[data-light-panel\] :is\(([^{}]*#update-panel[^{}]*)\)\s*\{([^{}]*)\}/);
    expect(css).toMatch(/\[data-light-panel\] \.pane-tabbar\[role="dialog"\]\s*\{\s*--pane-tabbar-bg: var\(--cmux-popover\)/);
    expect(popup).not.toBeNull();
    expect(popup?.[1]).toContain('[data-dnd-workspace-sidebar] [role="menu"]');
    expect(popup?.[1]).toContain('.pane-tabbar[role="dialog"]');
    expect(popup?.[1]).toContain('[data-cmux-title-bar] #update-panel');
    expect(popup?.[2]).toContain("text-shadow: none");
    for (const name of ["text", "text-secondary", "text-tertiary", "text-dim"]) {
      expect(css).toContain(`--panel-base-${name}: var(--cmux-${name})`);
      expect(popup?.[2]).toContain(`--cmux-${name}: var(--panel-base-${name})`);
    }
  });
  it("converts readable preferences once at the previous shown percentages, then keeps edits through reload and undo", () => {
    load(scene);
    const state = current();
    const before = readingPlan(state.theme, scene).paint;
    expect(before.panelOpacity).toBeGreaterThan(0.25);
    const oldSidebar = readingPlan(state.theme, scene).sidebar;
    expect(readingPlan(state.theme, state.themeTweaks.background).sidebar).toBe(oldSidebar);
    expect(state.themeTweaks.background).toEqual(oldSidebar > before.panelOpacity
      ? scene : { ...before, surfacePolicy: "direct-v2" });
    reload();
    expect(current().themeTweaks.background).toEqual(state.themeTweaks.background);
    current().setThemeBackground({ panelOpacity: 0 });
    expect(current().themeTweaks.background).toMatchObject({ surfacePolicy: "direct-v2", panelOpacity: 0, terminalOpacity: before.terminalOpacity });
    current().setThemeBackground({ panelOpacity: 0, terminalOpacity: 0.07, sceneOpacity: 0.57, sceneTone: 0.2 });
    const edited = current().themeTweaks.background;
    expect(edited).toMatchObject({ panelOpacity: 0, terminalOpacity: 0.07, sceneOpacity: 0.57, sceneTone: 0.2 });
    reload();
    current().setTheme("hanabi");
    current().restoreThemeSnapshot();
    expect(current().themeTweaks.background).toEqual(edited);
    expect(readingPlan(current().theme, edited).paint).toEqual(edited);
  });

  it("retains a legacy scene on load and cancel, including its previous picture controls", () => {
    const old = { ...DEFAULT_THEME_BACKGROUND, mode: "scene", imageOpacity: 0.27, wallpaperTone: -0.31, panelOpacity: 0.36 };
    load(old);
    expect(displayedBackground(current())).toEqual(old);
    current().previewReadableBackground();
    current().setThemeBackground({ terminalOpacity: 0, panelOpacity: 0, sceneTone: -0.12 });
    expect(displayedBackground(current())).toMatchObject({ panelOpacity: 0, terminalOpacity: 0 });
    current().cancelBackgroundPreview();
    expect(displayedBackground(current())).toEqual(old);
    current().setThemeBackground({ panelOpacity: 0 });
    reload();
    expect(displayedBackground(current())).toMatchObject({ surfacePolicy: "direct-v2", panelOpacity: 0, imageOpacity: 0.27, wallpaperTone: -0.31 });
  });

  it("paints all 101 slider positions unchanged even below the advisory contrast level", () => {
    for (const theme of [getTheme("geppaku"), THEMES.find(item => item.colorScheme === "light")!]) {
      for (let value = 0; value <= 100; value++) {
        const input = { ...scene, surfacePolicy: "direct-v2" as const, panelOpacity: value / 100, terminalOpacity: (100 - value) / 100 };
        const plan = readingPlan(theme, normalizeThemeBackground(input));
        expect(plan.paint).toEqual(input);
        expect(plan.sidebar).toBe(input.panelOpacity);
        expect(plan.panelMin).toBeGreaterThan(0);
        expect(plan.terminalMin).toBeGreaterThan(0);
      }
    }
  });

  it("does not overwrite opacity when custom colours cannot be measured", () => {
    const base = getTheme("geppaku");
    const plan = readingPlan({ ...base, chrome: { ...base.chrome, text: "var(--ink)" } },
      normalizeThemeBackground({ ...scene, surfacePolicy: "direct-v2", panelOpacity: 0, terminalOpacity: 0 }));
    expect(plan.limited).toBe(true);
    expect(plan.paint).toMatchObject({ panelOpacity: 0, terminalOpacity: 0 });
  });

  it("clears the black overlay and restores a full-strength scene with the clear example", () => {
    expect(applyBackgroundPreset("clear")).toMatchObject({ wallpaperTone: 0, sceneTone: 0, sceneOpacity: 1, solidSurfaces: false });
  });
});

it("keeps the sidebar at its own previous readable floor across reload for every theme", () => {
  for (const theme of THEMES) {
    const old = { ...scene, panelOpacity: 0.15 };
    const before = readingPlan(theme, old);
    current().hydrateSettings({ themeId: theme.id, themeTweaks: {background:old} });
    for (const round of [1,2]) {
      const next = readingPlan(current().theme, displayedBackground(current()));
      expect(next.sidebar, theme.id + round).toBe(before.sidebar);
      expect(next.paint.panelOpacity).toBe(before.paint.panelOpacity);
      expect(next.paint.terminalOpacity).toBe(before.paint.terminalOpacity);
      reload();
    }
  }
});

it.each([
  ["untouched", { ...READABLE_THEME_BACKGROUND }],
  ["edited", { ...READABLE_THEME_BACKGROUND, panelOpacity: 1, backgroundCustomized: true }],
] as const)("saves a 0.91.2-compatible Hanabi memo when starting on an %s readable solid", (_, solid) => {
  current().hydrateSettings({ themeId: "mayonaka", themeTweaks: { background: solid } });
  current().setTheme("hanabi");
  // 0.91.2 drops the restore memo if either policy is unknown or the pair differs.
  const saved = JSON.parse(JSON.stringify(current().themeTweaks));
  expect(saved.hanabiBackgroundRestore).toEqual(solid);
  expect(saved.background).toEqual({ ...solid, mode: "scene" });
  reload();
  current().setTheme("mayonaka");
  expect(current().themeTweaks.background).toEqual(solid);
  expect(current().themeTweaks.hanabiBackgroundRestore).toBeUndefined();

  current().setThemeBackground({ terminalOpacity: 0 });
  expect(current().themeTweaks.background).toMatchObject({ surfacePolicy: "direct-v2", terminalOpacity: 0 });
});

it("keeps a 0.91.2 Hanabi scene and solid restore memo through a font-only save", () => {
  const solid = { ...READABLE_THEME_BACKGROUND, panelOpacity: 1, backgroundCustomized: true };
  const automatic = { ...solid, mode: "scene" as const };
  current().hydrateSettings({
    themeId: "hanabi", themeTweaks: { background: automatic, hanabiBackgroundRestore: solid },
  });
  current().setFontSize(18);
  // 0.91.2 rejects the entire memo if its policy is unknown or differs from the scene's.
  const saved = JSON.parse(JSON.stringify(current().themeTweaks));
  expect(saved.background).toEqual(automatic);
  expect(saved.hanabiBackgroundRestore).toEqual(solid);
  reload();
  current().setTheme("mayonaka");
  expect(current().themeTweaks.background).toEqual(solid);
  expect(current().themeTweaks.hanabiBackgroundRestore).toBeUndefined();

  current().setTheme("hanabi");
  reload();
  expect(current().themeTweaks.hanabiBackgroundRestore).toEqual(solid);
  const before = readingPlan(current().theme, automatic).paint;
  current().setThemeBackground({ panelOpacity: 0 });
  expect(current().themeTweaks.background).toMatchObject({
    surfacePolicy: "direct-v2", panelOpacity: 0, terminalOpacity: before.terminalOpacity,
  });
  expect(current().themeTweaks.hanabiBackgroundRestore).toBeUndefined();
});

it("reloads a background round-tripped through a 0.91.2-shaped settings object", () => {
  load({ ...scene, surfacePolicy: "direct-v2", sceneOpacity: 0.47, sceneTone: -0.24,
    terminalOpacity: 0, panelOpacity: 0.15 });
  // Only fields understood by the old reader survive its save.
  const { surfacePolicy, sceneOpacity, sceneTone, showOnDashboard, ...legacy } = displayedBackground(current());
  expect([surfacePolicy, sceneOpacity, sceneTone, showOnDashboard]).toEqual(["direct-v2", 0.47, -0.24, true]);
  const saved = { ...legacy, terminalOpacity: Math.max(0.1, legacy.terminalOpacity) };
  load(JSON.parse(JSON.stringify(saved)));
  reload();
  expect(displayedBackground(current())).toEqual(saved);
  expect(readingPlan(current().theme, displayedBackground(current())).paint.terminalOpacity).toBe(0.1);
  current().setThemeBackground({ terminalOpacity: 0 });
  reload();
  expect(displayedBackground(current())).toMatchObject({
    mode: "scene", sceneId: "lantern-river", surfacePolicy: "direct-v2", terminalOpacity: 0, panelOpacity: 0.15,
  });
});
