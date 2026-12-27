// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundPresetSegment } from "../../src/components/theme/BackgroundPresetSegment";
import { appearanceStrings } from "../../src/lib/appearanceStrings";
import {
  CLEAR_PANEL_OPACITY,
  CLEAR_TERMINAL_OPACITY,
} from "../../src/lib/theme/backgroundPresets";
import { DEFAULT_THEME_BACKGROUND, READABLE_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { readingPlan } from "../../src/lib/theme/readingSurfaces";
import { compositeOver } from "../../src/lib/theme/oklab";
import { backgroundPixel } from "../../src/lib/theme/surfaceInk";
import { resolveTerminalTheme } from "../../src/components/terminal/terminalOptions";
import { useCompositionStore } from "../../src/stores/compositionStore";
import { useThemeStore } from "../../src/stores/themeStore";

function Harness() {
  const background = useThemeStore((s) => s.themeTweaks.background);
  const setThemeBackground = useThemeStore((s) => s.setThemeBackground);
  return <BackgroundPresetSegment background={background} available onChange={setThemeBackground} />;
}

describe("BackgroundPresetSegment writes the theme store", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useThemeStore.getState().hydrateSettings({
      themeId: "hanabi",
      themeTweaks: { background: { ...READABLE_THEME_BACKGROUND, mode: "scene" } },
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root.render(<Harness />);
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    useCompositionStore.setState({ mediaActive: false, terminalBackdrop: undefined });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const background = () => useThemeStore.getState().themeTweaks.background;
  const choices = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-set-seg button")];
  const choice = (label: string) => choices().find((button) => button.textContent === label)!;
  const pressed = () => choices().filter((button) => button.getAttribute("aria-pressed") === "true")
    .map((button) => button.textContent);
  const pick = (label: string) => act(() => { choice(label).click(); });
  const slider = (label: string) => host.querySelector<HTMLInputElement>(`input[type="range"][aria-label="${label}"]`)!;

  function drag(label: string, value: string) {
    const input = slider(label);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  }

  it("keeps both manual sliders through a preset value after reopening", () => {
    pick("透かす");
    pick("手動");
    drag("端末", "14");
    expect(background().terminalOpacity).toBe(0.14);
    act(() => root.render(null));
    act(() => root.render(<Harness />));
    const terminal = slider("端末");
    expect(terminal.value).toBe("14");
    const plus = terminal.nextElementSibling as HTMLButtonElement;
    for (const next of [15, 16]) {
      act(() => plus.click());
      expect(background().terminalOpacity).toBe(next / 100);
      expect(pressed()).toEqual(["手動"]);
      expect(slider("端末")).toBe(terminal);
      expect(slider("会話とパネル").value).toBe("25");
      expect(terminal.value).toBe(String(next));
    }
    pick("透かす");
    expect(slider("端末")).toBeNull();
    expect(background().terminalOpacity).toBe(0.15);
  });

  it("moves focus and applies each opacity choice with arrows, Home and End", () => {
    choice("標準").focus();
    function press(key: string, label: string) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(choice(label));
      expect(pressed()).toEqual([label]);
    }
    press("ArrowRight", "透かす");
    expect(background()).toMatchObject({ terminalOpacity: 0.15, panelOpacity: 0.25 });
    press("Home", "絵を隠す");
    expect(background().solidSurfaces).toBe(true);
    press("End", "手動");
    expect(background()).toMatchObject({ solidSurfaces: false, terminalOpacity: 0.15, panelOpacity: 0.25 });
    expect(slider("端末").value).toBe("15");
    press("ArrowUp", "透かす");
    press("ArrowLeft", "標準");
    expect(background()).toMatchObject({ terminalOpacity: 0.95, panelOpacity: 0.9 });
    press("ArrowDown", "透かす");
    expect(background().terminalOpacity).toBe(0.15);
  });

  it("offers four choices with the shipped standard pressed", () => {
    const group = host.querySelector('[role="group"]')!;
    expect(group.getAttribute("aria-label")).toBe(appearanceStrings.backgroundPresetAriaLabel);
    expect(choices().map((button) => button.textContent))
      .toEqual([appearanceStrings.backgroundPresetSolid, "標準", "透かす", "手動"]);
    expect(pressed()).toEqual(["標準"]);
    expect(background()).toMatchObject({
      panelOpacity: 0.90, terminalOpacity: 0.95, surfacePolicy: "direct-v2", solidSurfaces: false,
    });
  });

  it("opens the two sliders only by hand, and accepts 0% with advice", () => {
    const standard = readingPlan(useThemeStore.getState().theme, { ...READABLE_THEME_BACKGROUND, mode: "scene" }).paint;
    expect(slider("端末")).toBeNull();
    pick("手動");
    for (const label of ["端末", "会話とパネル"]) {
      expect([slider(label).min, slider(label).max]).toEqual(["0", "100"]);
      drag(label, "0");
    }
    expect(background()).toMatchObject({ panelOpacity: 0, terminalOpacity: 0 });
    expect(host.textContent).toContain("読みにく");
    pick("標準");
    expect(background()).toMatchObject({
      panelOpacity: standard.panelOpacity, terminalOpacity: standard.terminalOpacity,
    });
    expect(slider("端末")).toBeNull();
  });

  it("applies clear, then solid without rewriting opacities", () => {
    pick("透かす");
    expect(background()).toMatchObject({
      solidSurfaces: false, panelOpacity: CLEAR_PANEL_OPACITY, terminalOpacity: CLEAR_TERMINAL_OPACITY,
    });
    expect(pressed()).toEqual(["透かす"]);
    pick(appearanceStrings.backgroundPresetSolid);
    expect(background()).toMatchObject({
      solidSurfaces: true, panelOpacity: CLEAR_PANEL_OPACITY, terminalOpacity: CLEAR_TERMINAL_OPACITY,
    });
  });

  it("presses by hand for values outside the named choices", () => {
    pick("透かす");
    act(() => { useThemeStore.getState().setThemeBackground({ panelOpacity: 0.4, terminalOpacity: 0.3 }); });
    expect(pressed()).toEqual(["手動"]);
    expect([slider("端末").value, slider("会話とパネル").value]).toEqual(["30", "40"]);
    pick("透かす");
    expect(background()).toMatchObject({
      panelOpacity: CLEAR_PANEL_OPACITY, terminalOpacity: CLEAR_TERMINAL_OPACITY, solidSurfaces: false,
    });
  });

  it("shows the applied step on a selected legacy value at the edge of the preset tolerance", () => {
    act(() => { useThemeStore.getState().hydrateSettings({ themeId: "hanabi",
      themeTweaks: { background: { ...READABLE_THEME_BACKGROUND, mode: "scene", terminalOpacity: 0.615 } } }); });
    // At this edge v1 rounded to 94%, a whole step from the new 95% standard.
    expect(pressed()).toEqual(["手動"]);
    expect(slider("端末").value).toBe("94");
    expect(background().terminalOpacity).toBe(0.94);
  });

  it("keeps the live terminal ink readable as a hand-tuned light scene darkens and brightens", () => {
    act(() => {
      useThemeStore.getState().hydrateSettings({
        themeId: "geppaku",
        themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene", surfacePolicy: "direct-v2",
          sceneOpacity: 1, sceneTone: -0.85, terminalOpacity: 0 } },
      });
    });
    for (const [tone, ink] of [[-0.85, "#ffffff"], [0.85, "#000000"]] as const) {
      act(() => { useThemeStore.getState().setThemeBackground({ sceneTone: tone }); });
      const { theme, themeTweaks } = useThemeStore.getState();
      const { paint, terminalMin } = readingPlan(theme, themeTweaks.background);
      expect(paint.terminalOpacity * 100).toBeLessThan(terminalMin);
      const backdrop = compositeOver(theme.terminal.background, paint.terminalOpacity, backgroundPixel(theme, paint));
      act(() => { useCompositionStore.setState({ mediaActive: true, terminalBackdrop: backdrop }); });
      expect(resolveTerminalTheme(theme.terminal, paint.terminalOpacity, true, backdrop).foreground).toBe(ink);
    }
  });
});
