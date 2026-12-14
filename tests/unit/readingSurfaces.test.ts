import { describe, expect, it } from "vitest";
import { getTheme, THEMES } from "../../src/components/theme/themeDefinitions";
import { contrastRatio, mixHex, relativeLuminance } from "../../src/components/theme/colorContrast";
import { DEFAULT_THEME_BACKGROUND, THEME_BACKGROUND_PRESETS } from "../../src/lib/themeBackgrounds";
import { readingPlan, shownPercent, storedOpacity } from "../../src/lib/theme/readingSurfaces";
import { applyBackgroundPreset } from "../../src/lib/theme/backgroundPresets";
import { resolveMinimumContrastRatio } from "../../src/stores/compositionStore";

const scene = { ...DEFAULT_THEME_BACKGROUND, surfacePolicy: "readable-v1" as const, mode: "scene" as const, panelOpacity: 0.55, terminalOpacity: 0.25 };
const sources = [
  scene,
  { ...scene, mode: "image" as const, imagePath: "local.webp" },
  ...THEME_BACKGROUND_PRESETS.map(({ id }) => ({ ...scene, mode: "preset" as const, presetId: id })),
];

describe("readable surfaces", () => {
  it("round-trips every visible 1% step without a dead zone", () => {
    const mismatch = [];
    for (let min = 10; min <= 100; min++) {
      for (let value = min; value <= 100; value++) {
        if (shownPercent(storedOpacity(value, min), min) !== value) mismatch.push([min, value]);
      }
    }
    expect(mismatch).toEqual([]);
  });

  it.each(["hanabi", "geppaku"])("keeps opaque and unavailable backgrounds opaque in %s", id => {
    const theme = getTheme(id);
    for (const [bg, available] of [
      [DEFAULT_THEME_BACKGROUND, true], [{ ...scene, solidSurfaces: true }, true],
      [{ ...scene, mode: "preset" as const }, false],
    ] as const) {
      expect(readingPlan(theme, bg, available)).toMatchObject({
        paint: { panelOpacity: 1, terminalOpacity: 1 }, sidebar: 1, vars: {},
      });
    }
  });

  it.each([
    ["hanabi", 87, 73, 77, 89, 87],
    ["geppaku", 94, 85, 90, 95, 93],
  ] as const)("uses the same worst pixel for all sources in %s", (id, terminal, panel, side, shownTerm, shownPanel) => {
    for (const source of sources) {
      const plan = readingPlan(getTheme(id), source);
      expect(plan).toMatchObject({
        terminalMin: terminal, panelMin: panel, paint: { terminalOpacity: shownTerm / 100, panelOpacity: shownPanel / 100 },
      });
      expect(readingPlan(getTheme(id), { ...source, panelOpacity: 0.1 }).sidebar).toBe(side / 100);
      expect(plan).not.toHaveProperty("guard");
    }
  });

  it("keeps legacy values on screen and honours the entire stored range", () => {
    const { surfacePolicy: _policy, ...old } = scene;
    const plan = readingPlan(getTheme("hanabi"), old);
    expect(plan.paint).toBe(old);
    expect(plan).toMatchObject({ panelMin: 10, terminalMin: 10, sidebar: old.panelOpacity, vars: {} });
    for (let m = 10; m <= 100; m++) {
      const steps = Array.from({ length: 91 }, (_, n) => shownPercent((n + 10) / 100, m));
      expect(steps[0]).toBe(m);
      expect(steps[90]).toBe(100);
      expect([...new Set(steps)]).toEqual(Array.from({ length: 101 - m }, (_, i) => m + i));
      expect(steps).toEqual([...steps].sort((a, b) => a - b));
    }
  });

  it("uses opaque paint for an unmeasurable user colour and preserves all stored values", () => {
    const theme = getTheme("hanabi");
    const custom = { ...theme, chrome: { ...theme.chrome, text: "rgba(250, 248, 250, .85)" } };
    const input = Object.freeze({ ...scene, completionFireworks: false });
    expect(readingPlan(custom, input)).toMatchObject({
      paint: { panelOpacity: 1, terminalOpacity: 1, completionFireworks: false }, limited: true,
    });
    expect(input).toEqual({ ...scene, completionFireworks: false });
  });

  it.each(["hanabi", "geppaku"])("falls back to opaque if a custom ink crosses its paper in %s", id => {
    const theme = getTheme(id);
    const chrome = { ...theme.chrome, text: theme.chrome.background };
    const terminal = { ...theme.terminal, foreground: theme.terminal.background };
    for (const tweaked of [{ ...theme, chrome }, { ...theme, terminal }]) {
      expect(readingPlan(tweaked, scene)).toMatchObject({
        limited: true, terminalMin: 100, panelMin: 100, sidebar: 1, paint: { panelOpacity: 1, terminalOpacity: 1 },
      });
    }
  });

  it("bounds the default ANSI reference and text for all built-in themes at minimum", () => {
    const misses: string[] = [];
    for (const theme of THEMES) {
      const isLight = theme.colorScheme === "light";
      const edge = isLight ? "#000000" : "#ffffff";
      const ref = relativeLuminance(theme.terminal.background) + 0.05;
      const min = resolveMinimumContrastRatio({ mediaActive: true, isLight });
      for (const source of sources) {
        const input = Object.freeze({ ...source, panelOpacity: 0.1, terminalOpacity: 0.1 });
        const plan = readingPlan(theme, input);
        const { terminalOpacity, panelOpacity } = plan.paint;
        const at = relativeLuminance(mixHex(edge, theme.terminal.background, terminalOpacity)) + 0.05;
        const terminal = isLight ? at / (ref / min) : (ref * min) / at;
        const panel = contrastRatio(theme.chrome.text, mixHex(edge, theme.chrome.surface, panelOpacity));
        if (terminal < 4.5 || panel < 4.5 || plan.sidebar < panelOpacity || plan.sidebar > 1) {
          misses.push([theme.id, source.mode, source.presetId, terminal, panel].join(" "));
        }
      }
    }
    expect(misses).toEqual([]);
  });

  it("orders the three choices and keeps the original selection", () => {
    for (const theme of [getTheme("hanabi"), getTheme("geppaku")]) {
      for (const bg of sources) {
        const [clear, standard, solid] = (["clear", "frosted", "solid"] as const)
          .map(id => readingPlan(theme, { ...bg, ...applyBackgroundPreset(id) }).paint);
        expect(clear.terminalOpacity).toBeLessThan(standard.terminalOpacity);
        expect(clear.panelOpacity).toBeLessThan(standard.panelOpacity);
        expect(standard.terminalOpacity).toBeLessThan(solid.terminalOpacity);
        expect(standard.panelOpacity).toBeLessThan(solid.panelOpacity);
        expect(clear.mode).toBe(bg.mode);
        expect(clear.sceneId).toBe(bg.sceneId);
        expect(clear.presetId).toBe(bg.presetId);
      }
    }
  });
});
