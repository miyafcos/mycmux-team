import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildThemeVars } from "../../src/components/layout/themeVars";
import { DEFAULT_THEME_ID, getTheme } from "../../src/components/theme/themeDefinitions";
import { fontStackWithFallback, UI_FONT_FALLBACK } from "../../src/lib/fontAvailability";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { DEFAULT_TERMINAL_FONT_FAMILY, useThemeStore } from "../../src/stores/themeStore";

const initial = useThemeStore.getState();
const MAC_UI = '-apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
const THEME_INPUT = {
  theme: getTheme(DEFAULT_THEME_ID),
  background: DEFAULT_THEME_BACKGROUND,
  fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
  fontSize: 14,
  lineHeight: 1.35,
  uiDensity: "standard" as const,
  uiFontScale: 1,
};

afterEach(() => {
  useThemeStore.setState(initial);
});

describe("UI font source", () => {
  it("keeps a missing selection unset after loading and when resetting", () => {
    useThemeStore.getState().setUiFontSource("terminal");
    useThemeStore.getState().hydrateSettings({});
    expect(useThemeStore.getState().uiFontSource).toBeNull();
    useThemeStore.getState().setUiFontSource("system");
    useThemeStore.getState().setUiFontSource(null);
    expect(useThemeStore.getState().uiFontSource).toBeNull();
  });

  it.each(["system", "terminal"] as const)("reads the explicit %s choice", (source) => {
    useThemeStore.getState().hydrateSettings({ uiFontSource: source });
    expect(useThemeStore.getState().uiFontSource).toBe(source);
  });

  it("retains a saved source from a newer version without using it for display", () => {
    useThemeStore.getState().hydrateSettings({ uiFontSource: "future-source" });
    const uiFontSource = useThemeStore.getState().uiFontSource;
    expect(uiFontSource).toBe("future-source");
    const mac = { ...THEME_INPUT, uiFontSource, isMac: true };
    expect(buildThemeVars(mac)["--cmux-font-ui"]).toBe(MAC_UI);
  });

  it.each([
    ["Mac", true, MAC_UI],
    ["Windows/Linux", false, fontStackWithFallback(DEFAULT_TERMINAL_FONT_FAMILY, UI_FONT_FALLBACK)],
  ] as const)("uses the injected %s default for a profile with no selection", (_platform, isMac, expected) => {
    const vars = { ...THEME_INPUT, isMac };
    expect(buildThemeVars(vars)["--cmux-font-ui"]).toBe(expected);
  });

  it.each([
    ["Mac", true, MAC_UI],
    ["Windows/Linux", false, UI_FONT_FALLBACK],
  ] as const)("uses the %s system stack for the UI and its dashboard alias", (_platform, isMac, expected) => {
    const options = { ...THEME_INPUT, isMac };
    const terminal = buildThemeVars({ ...options, uiFontSource: "terminal" });
    const system = buildThemeVars({ ...options, uiFontSource: "system" });
    expect(system["--cmux-dash-ui-font"]).toBe(system["--cmux-font-ui"]);
    expect(system).toEqual({ ...terminal, "--cmux-font-ui": expected, "--cmux-dash-ui-font": expected });
    expect(system["--cmux-dash-body-font"]).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  });

  it("keeps the historical JetBrains + Japanese preset on load and explicit selection", () => {
    const old = "'JetBrainsMono Nerd Font Mono', 'JetBrains Mono', 'Geist Mono', 'SF Mono', 'BIZ UDGothic', 'MS Gothic', monospace";
    useThemeStore.getState().hydrateSettings({ fontFamily: old });
    expect(useThemeStore.getState().fontFamily).toBe(old);
    useThemeStore.getState().setFontFamily(old);
    expect(useThemeStore.getState().fontFamily).toBe(old);
  });

  it("routes the library-level save and both hydrations through the original preference", () => {
    const source = readFileSync(new URL("../../src/components/layout/SocketListener.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/ui_font_source:\s*themeState\.uiFontSource\s*\?\?\s*undefined/);
    expect(source.match(/uiFontSource:\s*(?:data\.)?settings\.ui_font_source/g)).toHaveLength(2);
  });

  it("keeps inline and fenced code monospace inside the tab conversation", () => {
    const css = readFileSync(new URL("../../src/components/dashboard/Conversation.css", import.meta.url), "utf8");
    const panel = readFileSync(new URL("../../src/components/terminal/TerminalTranscriptPanel.tsx", import.meta.url), "utf8");
    expect(panel).toContain("terminal-transcript-panel--tab cmux-conversation");
    expect(css).toMatch(/\.cmux-conversation \.cmux-dashboard-markdown-inline-code\s*\{[^}]*font-family:\s*var\(--cmux-font-mono\)/);
    expect(css).toMatch(/\.cmux-conversation \.cmux-dashboard-markdown-code\s*\{[^}]*font-family:\s*var\(--cmux-font-mono\)/);
  });
});
