// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FontList } from "../../src/components/theme/ThemeFontSettings";
import { resetFontAvailabilityCache } from "../../src/lib/fontAvailability";
import { DEFAULT_TERMINAL_FONT_FAMILY, TERMINAL_FONT_PRESETS } from "../../src/stores/themeStore";

const HACKGEN_STACK =
  "'HackGen Console NF', 'UDEV Gothic NF', 'BIZ UDGothic', ui-monospace, 'MS Gothic', monospace";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  resetFontAvailabilityCache();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetFontAvailabilityCache();
});

const list = (fontFamily: string, setFontFamily = vi.fn(), setLineHeight = vi.fn()) => act(() => root.render(
  <FontList fontFamily={fontFamily} setFontFamily={setFontFamily} setLineHeight={setLineHeight} />,
));
const cards = () => [...container.querySelectorAll("button")];

describe("HackGen font picker integration", () => {
  it("shows HackGen after bundled UDEV and applies its family and line height", () => {
    const setFontFamily = vi.fn();
    const setLineHeight = vi.fn();
    list(DEFAULT_TERMINAL_FONT_FAMILY, setFontFamily, setLineHeight);

    // JetBrains Mono comes first; the bundled faces keep their order.
    const names = cards().map((card) => card.querySelector("span")!.textContent!);
    const udev = names.findIndex((name) => name.startsWith("UDEV Gothic (同梱)"));
    const hackgen = names.findIndex((name) => name.startsWith("HackGen Console (同梱)"));
    expect(hackgen).toBeGreaterThanOrEqual(0);
    expect(udev).toBeGreaterThanOrEqual(0);

    act(() => cards()[hackgen].click());

    expect(setFontFamily).toHaveBeenCalledExactlyOnceWith(HACKGEN_STACK);
    expect(setLineHeight).toHaveBeenCalledExactlyOnceWith(1.4);
  });

  it("marks a restored HackGen selection active", () => {
    list(HACKGEN_STACK);
    const pressed = cards().filter((card) => card.getAttribute("aria-pressed") === "true");
    expect(pressed).toHaveLength(1);
    expect(pressed[0].textContent).toContain("HackGen Console (同梱)");
  });
});

describe("font list", () => {
  it.each([
    { installed: ["MS Gothic"], missing: true },
    { installed: ["MS Gothic", "UDEV Gothic 35"], missing: false },
    { installed: ["UDEV Gothic 35NF"], missing: false },
  ])("distinguishes the named UDEV Gothic 35 faces from their fallbacks ($installed)", ({ installed, missing }) => {
    const context = {
      font: "",
      measureText() {
        return { width: installed.some((name) => this.font.includes(`"${name}"`)) ? 120 : 100 };
      },
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    resetFontAvailabilityCache();
    list(DEFAULT_TERMINAL_FONT_FAMILY);
    const face = cards().find((card) => card.textContent?.startsWith("UDEV Gothic 35"))!;
    expect(face.textContent?.includes("この PC に無い")).toBe(missing);
  });

  it.each([
    DEFAULT_TERMINAL_FONT_FAMILY,
    '"Custom Fixture Font", monospace',
  ])("draws one sample per face, with %s saved", (fontFamily) => {
    list(fontFamily);
    const custom = fontFamily.startsWith('"Custom');
    expect(cards()).toHaveLength(custom ? 11 : 10);
    expect(cards().every((card) => card.textContent!.includes("0Oo 1lI あア亜 ├─┤"))).toBe(true);
    expect(cards()[0].textContent!.startsWith("カスタム")).toBe(custom);
    // The descriptions moved to the tooltip.
    expect(container.textContent).not.toContain(TERMINAL_FONT_PRESETS[0].description);
  });
});
