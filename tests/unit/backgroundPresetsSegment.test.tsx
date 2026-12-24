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
  return <BackgroundPresetSegment background={background} onChange={setThemeBackground} />;
}

describe("BackgroundPresetSegment writes the theme store", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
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

  function radios(): HTMLInputElement[] {
    return [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  }

  function radio(label: string): HTMLInputElement {
    const match = radios().find((button) => button.getAttribute("aria-label") === label);
    if (!match) {
      throw new Error(`radio "${label}" missing`);
    }
    return match;
  }

  it("accepts 0% with advice and restores exactly the former standard", () => {
    const standard = readingPlan(useThemeStore.getState().theme, { ...READABLE_THEME_BACKGROUND, mode: "scene" }).paint;
    const sliders = [...host.querySelectorAll<HTMLInputElement>(".bg-sliders input")];
    for (const field of sliders) {
      expect(field.min).toBe("0");
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "0");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(useThemeStore.getState().themeTweaks.background).toMatchObject({ panelOpacity: 0, terminalOpacity: 0 });
    expect(host.textContent).toContain("読みにく");
    act(() => radio("標準").click());
    expect(useThemeStore.getState().themeTweaks.background).toMatchObject({ panelOpacity: standard.panelOpacity, terminalOpacity: standard.terminalOpacity });
  });

  it("exposes a labelled radiogroup", () => {
    const group = host.querySelector('[role="radiogroup"]');
    expect(group?.getAttribute("aria-label")).toBe(appearanceStrings.backgroundPresetAriaLabel);
    expect(radios().map((button) => button.getAttribute("aria-label"))).toEqual([
      appearanceStrings.backgroundPresetSolid,
      "標準",
      "透かす",
    ]);
    expect(radio("標準").checked).toBe(true);
  });

  it("applies clear to the store on click", () => {
    act(() => {
      radio("透かす").click();
    });
    const background = useThemeStore.getState().themeTweaks.background;
    expect(background.solidSurfaces).toBe(false);
    expect(background.panelOpacity).toBe(CLEAR_PANEL_OPACITY);
    expect(background.terminalOpacity).toBe(CLEAR_TERMINAL_OPACITY);
    expect(radio("透かす").checked).toBe(true);
  });

  it("applies solid without rewriting opacities", () => {
    act(() => {
      radio("透かす").click();
    });
    act(() => {
      radio(appearanceStrings.backgroundPresetSolid).click();
    });
    const background = useThemeStore.getState().themeTweaks.background;
    expect(background.solidSurfaces).toBe(true);
    expect(background.panelOpacity).toBe(CLEAR_PANEL_OPACITY);
    expect(background.terminalOpacity).toBe(CLEAR_TERMINAL_OPACITY);
  });

  it("keeps hand tuning outside the three choices and returns to clear only by explicit selection", () => {
    act(() => {
      radio("透かす").click();
    });
    act(() => {
      useThemeStore.getState().setThemeBackground({ panelOpacity: 0.4, terminalOpacity: 0.3 });
    });
    expect(radios()).toHaveLength(3);
    expect(radios().some(input => input.checked)).toBe(false);
    expect(radios().filter(input => input.tabIndex === 0)).toHaveLength(1);
    expect(host.querySelector(".bg-status")?.textContent).toBe("手動調整");
    const custom = host.querySelector<HTMLElement>('[data-surface-thumbnail="custom"]')!;
    expect(custom).not.toBeNull();
    expect(custom.closest("label, button")).toBeNull();
    act(() => { custom.click(); });
    expect(useThemeStore.getState().themeTweaks.background).toMatchObject({ panelOpacity: 0.4, terminalOpacity: 0.3 });

    act(() => {
      radio("透かす").click();
    });
    const background = useThemeStore.getState().themeTweaks.background;
    expect(background.panelOpacity).toBe(CLEAR_PANEL_OPACITY);
    expect(background.terminalOpacity).toBe(CLEAR_TERMINAL_OPACITY);
    expect(background.solidSurfaces).toBe(false);
    expect(radios().map((button) => button.getAttribute("aria-label"))).not.toContain(
      "手動調整",
    );
  });

  it("matches the live terminal ink as a hand-tuned light scene darkens and brightens", () => {
    act(() => {
      useThemeStore.getState().hydrateSettings({
        themeId: "geppaku",
        themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene", surfacePolicy: "direct-v2",
          sceneOpacity: 1, sceneTone: -0.85, terminalOpacity: 0 } },
      });
    });
    const custom = host.querySelector<HTMLElement>('[data-surface-thumbnail="custom"] .bg-terminal')!;
    const solid = host.querySelector<HTMLElement>('[data-surface-thumbnail="solid"] .bg-terminal')!;
    const css = document.createElement("span").style;
    for (const [tone, ink] of [[-0.85, "#ffffff"], [0.85, "#000000"]] as const) {
      act(() => { useThemeStore.getState().setThemeBackground({ sceneTone: tone }); });
      const { theme, themeTweaks } = useThemeStore.getState();
      const { paint, terminalMin } = readingPlan(theme, themeTweaks.background);
      expect(paint.terminalOpacity * 100).toBeLessThan(terminalMin);
      // Publish the same composite as AppShell, after the settings update.
      const backdrop = compositeOver(theme.terminal.background, paint.terminalOpacity, backgroundPixel(theme, paint));
      act(() => { useCompositionStore.setState({ mediaActive: true, terminalBackdrop: backdrop }); });
      const terminal = resolveTerminalTheme(theme.terminal, paint.terminalOpacity, true, backdrop);
      expect(terminal.foreground).toBe(ink);
      css.color = ink;
      expect(custom.style.color).toBe(css.color);
      css.color = terminal.green!;
      expect(custom.querySelector<HTMLElement>("span:last-child")!.style.color).toBe(css.color);
      css.color = theme.terminal.foreground;
      expect(solid.style.color).toBe(css.color);
    }
  });

  it("shows identical art and words and applies the exact advertised opacities", () => {
    const cards = [...host.querySelectorAll<HTMLElement>("[data-surface-thumbnail]")];
    expect(cards.map(card => card.dataset.surfaceThumbnail)).toEqual(["solid", "frosted", "clear"]);
    expect(cards.map(card => card.querySelector("canvas")?.dataset.sceneThumbnail))
      .toEqual(["winter-night", "winter-night", "winter-night"]);
    expect(cards.map(card => card.textContent)).toEqual(Array(3).fill("端末観測データ32 件を確認会話午後の記録です。入力欄"));
    for (const card of cards) {
      const pair = card.closest("label")!.querySelector(".bg-pair")!.textContent;
      act(() => { card.click(); });
      const { theme, themeTweaks } = useThemeStore.getState();
      const { paint } = readingPlan(theme, themeTweaks.background);
      expect(pair).toBe(`端末 ${Math.round(paint.terminalOpacity * 100)}%会話 ${Math.round(paint.panelOpacity * 100)}%`);
      expect(card.closest("label")!.querySelector("input")!.checked).toBe(true);
    }
  });

  it("shows the applied step on a selected legacy value at the edge of the preset tolerance", () => {
    act(() => { useThemeStore.getState().hydrateSettings({ themeId: "hanabi",
      themeTweaks: { background: { ...READABLE_THEME_BACKGROUND, mode: "scene", terminalOpacity: 0.615 } } }); });
    // At this edge v1 rounded to 94%, a whole step from the new 95% standard.
    expect(radio("標準").checked).toBe(false);
    expect(host.querySelector(".bg-status")?.textContent).toBe("手動調整");
    expect(host.querySelector<HTMLInputElement>('.bg-sliders input[aria-label="端末"]')?.value).toBe("94");
    expect(useThemeStore.getState().themeTweaks.background.terminalOpacity).toBe(0.94);
  });

  it("keeps one tab stop and follows the same order in both directions", () => {
    let active = radio("標準");
    active.focus();
    for (const [key, label] of [
      ["ArrowRight", "透かす"], ["ArrowDown", "塗りつぶし"], ["ArrowUp", "透かす"],
      ["ArrowLeft", "標準"], ["Home", "塗りつぶし"], ["End", "透かす"],
    ]) {
      act(() => { active.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
      active = radio(label);
      expect(document.activeElement).toBe(active);
      expect(active.checked).toBe(true);
      expect(radios().filter(input => input.tabIndex === 0)).toEqual([active]);
    }
  });

  it("moves with arrow keys", () => {
    const group = host.querySelector('[role="radiogroup"]');
    const frosted = radio("標準");
    act(() => {
      frosted.focus();
      group?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const background = useThemeStore.getState().themeTweaks.background;
    expect(background.panelOpacity).toBe(CLEAR_PANEL_OPACITY);
    expect(background.terminalOpacity).toBe(CLEAR_TERMINAL_OPACITY);
    expect(radio("透かす").checked).toBe(true);
  });

  it("explains each pair of opacities and labels the current setting independently of the choices", () => {
    const group = host.querySelector('[role="radiogroup"]')!;
    const guide = document.getElementById(group.getAttribute("aria-describedby")!);
    expect(guide?.textContent).toContain("不透明度");
    expect(guide?.textContent).toContain("100%");
    for (const input of radios()) {
      const pair = document.getElementById(input.getAttribute("aria-describedby")!)!;
      expect(pair.closest("label")).toBe(input.closest("label"));
      expect([...pair.querySelectorAll("b")].map(n => n.textContent)).toEqual([
        expect.stringMatching(/^\d+%$/), expect.stringMatching(/^\d+%$/),
      ]);
    }
    const status = host.querySelector(".bg-status")!.closest('[role="status"]')!;
    expect(status.textContent).toContain("現在の設定");
    expect(status.textContent).toContain("標準");
    expect(status.closest("label, button, [tabindex]")).toBeNull();
    act(() => { useThemeStore.getState().setThemeBackground({ panelOpacity: 0.1 }); });
    expect(status.textContent).toContain("手動調整");
    expect(radios().every(radio => !radio.checked)).toBe(true);
  });

  it("shows the actual slider bounds, linked sidebar opacity and fixed input opacity", () => {
    act(() => { useThemeStore.getState().setThemeBackground({ panelOpacity: 0.1 }); });
    const { theme, themeTweaks } = useThemeStore.getState();
    const plan = readingPlan(theme, themeTweaks.background);
    const ranges = host.querySelectorAll<HTMLElement>(".bg-sliders .bg-range");
    expect(ranges).toHaveLength(2);
    ranges.forEach((range, index) => {
      const input = range.querySelector("input")!;
      const min = 0;
      expect(host.textContent).toContain(`${index === 0 ? plan.terminalMin : plan.panelMin}%`);
      expect(input.min).toBe(String(min));
      expect(input.max).toBe("100");
      expect([...range.querySelectorAll(".bg-bounds span")].map(n => n.textContent)).toEqual([`${min}%`, "100%"]);
      expect(range.querySelector("output")?.textContent).toBe(input.getAttribute("aria-valuetext"));
    });
    expect(plan.sidebar).toBe(plan.paint.panelOpacity);
    const meta = host.querySelector(".bg-meta")!;
    expect(meta.textContent).toContain("会話と同じ");
    expect(meta.textContent).toContain("固定");
    expect([...meta.querySelectorAll("b")].map(n => n.textContent)).toEqual([`${Math.round(plan.sidebar * 100)}%`, "100%"]);
    expect(meta.querySelector("input, button, [tabindex]")).toBeNull();
    act(() => { useThemeStore.getState().setThemeBackground({ surfacePolicy: undefined }); });
    expect(host.querySelector(".bg-meta")).toBeNull();
  });

  it("returns focus to the restored preset or manual slider when a reset control disappears", () => {
    const restore = () => {
      const button = host.querySelector<HTMLButtonElement>("button")!;
      act(() => { button.focus(); button.click(); });
    };
    act(() => { radio("透かす").click(); });
    act(() => { radio("塗りつぶし").click(); });
    restore();
    expect(document.activeElement).toBe(radio("透かす"));
    act(() => { useThemeStore.getState().setThemeBackground({ panelOpacity: 0.4 }); });
    act(() => { radio("塗りつぶし").click(); });
    restore();
    expect(document.activeElement).toBe(host.querySelector(".bg-sliders input"));
    expect(useThemeStore.getState().themeTweaks.background.panelOpacity).toBe(0.4);
    restore();
    expect(document.activeElement).toBe(radio("標準"));
    expect(radio("標準").checked).toBe(true);
  });

  it("starts from the shipped frosted default", () => {
    const background = useThemeStore.getState().themeTweaks.background;
    expect(background).toMatchObject({
      panelOpacity: 0.90,
      terminalOpacity: 0.95,
      surfacePolicy: "direct-v2",
      solidSurfaces: false,
    });
  });
});
