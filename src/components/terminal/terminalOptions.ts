import type { ITerminalOptions, ITheme } from "@xterm/xterm";
import { colorWithOpacity } from "../../lib/theme/colorPrimitives";
import { ANSI_KEYS, withAnsiContrastFloor } from "./terminalThemeColors";
import { applyContrastFloor, contrastRatio, isHexColor } from "../theme/colorContrast";

export function withTerminalOpacity(theme: ITheme, opacity: number, mediaActive: boolean): ITheme {
  return {
    ...theme,
    // Keep the RGB contrast reference even when CSS paints media underneath.
    background: colorWithOpacity(theme.background, mediaActive ? 0 : opacity),
  };
}

/** Every live/capture theme goes through the same contrast and opacity policy. */
export function resolveTerminalTheme(theme: ITheme, opacity: number, mediaActive: boolean, backdrop?: string): ITheme {
  if (mediaActive && backdrop && isHexColor(backdrop)) {
    // DOM and WebGL use the transparent background's RGB for 256-colour
    // and true-colour contrast. Keep alpha zero: the scene is painted once.
    const ink = contrastRatio("#ffffff", backdrop) >= contrastRatio("#000000", backdrop) ? "#ffffff" : "#000000";
    const palette: Record<string, string> = {};
    for (const key of ANSI_KEYS) {
      const color = theme[key];
      if (typeof color === "string" && isHexColor(color)) palette[key] = applyContrastFloor(color, ink, backdrop, 7);
    }
    return withTerminalOpacity({ ...theme, ...palette, background: backdrop, foreground: ink, cursor: ink, cursorAccent: backdrop }, opacity, true);
  }
  return withTerminalOpacity(withAnsiContrastFloor(theme, mediaActive), opacity, mediaActive);
}

export interface TerminalOptionsInput {
  fontSize: number;
  fontFamily: string;
  lineHeight: number;
  theme: ITheme;
  minimumContrastRatio: number;
  cursorBlink: boolean;
  windowsBuildNumber?: number;
}

/** The live terminal's options, unchanged; captures override only interaction. */
export function buildTerminalOptions(input: TerminalOptionsInput): ITerminalOptions {
  return {
    cursorBlink: input.cursorBlink,
    cursorStyle: "block",
    fontSize: input.fontSize,
    fontFamily: input.fontFamily,
    fontWeight: 500,
    fontWeightBold: 700,
    letterSpacing: 0,
    lineHeight: input.lineHeight,
    rescaleOverlappingGlyphs: true,
    customGlyphs: true,
    theme: input.theme,
    allowTransparency: true,
    allowProposedApi: true,
    altClickMovesCursor: false,
    macOptionClickForcesSelection: true,
    scrollback: 5000,
    smoothScrollDuration: 0,
    rightClickSelectsWord: true,
    minimumContrastRatio: input.minimumContrastRatio,
    ...(input.windowsBuildNumber !== undefined
      ? { windowsPty: { backend: "conpty", buildNumber: input.windowsBuildNumber } }
      : {}),
  };
}
