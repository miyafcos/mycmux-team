import { create } from "zustand";
import { migrateSurfaceOpacity } from "../lib/theme/readingSurfaces";
import {
  DEFAULT_THEME_BACKGROUND,
  READABLE_THEME_BACKGROUND,
  hanabiRecommendedBackground,
  normalizeHanabiBackgroundRestore,
  normalizeThemeBackground,
} from "../lib/themeBackgrounds";
import type { ThemeBackgroundSettings, ThemeDefinition, ThemeTweakColorKey, ThemeTweaks } from "../types";
import { DEFAULT_THEME_ID, getTheme, resolveThemeId } from "../components/theme/themeDefinitions";
import { stackBreaksBoxDrawing, stackFallsBackEntirely, type UiFontSource } from "../lib/fontAvailability";
import {
  DEFAULT_THEME_TWEAKS,
  THEME_TWEAK_GROUPS,
  THEME_TWEAK_PRESET_SCOPE,
  applyThemeTweaks,
  normalizeThemeColor,
  normalizeThemeTweaks,
  readThemeColor,
} from "../lib/themeTweaks";

export interface TerminalFontPreset {
  id: string;
  label: string;
  value: string;
  sample: string;
  description: string;
  tags: string[];
  recommendedLineHeight?: number;
}

// The first family ships with the app (see the @font-face block at the top of
// global.css), so this resolves to identical glyphs on Windows and macOS. It
// used to name JetBrains Mono first, which no stock macOS install carries:
// measured on the Mac on 2026-09-10, none of the families any preset named were
// present and every stack fell through to Menlo, whose 0.6em halfwidth advance
// does not divide the 1.0em fullwidth one and so misaligns Japanese tables and
// box drawing by roughly 3px per character.
export const DEFAULT_TERMINAL_FONT_FAMILY =
  "'UDEV Gothic NF', 'BIZ UDGothic', ui-monospace, 'MS Gothic', monospace";

// The former Rust default was also the "JetBrains + Japanese" preset.
// A saved copy of that stack may be an explicit choice, so keep it.

const LEGACY_CASCADIA_FONT_FAMILY =
  "'Cascadia Mono', 'Cascadia Code', 'BIZ UDGothic', 'MS Gothic', monospace";
const LEGACY_CONSOLAS_FONT_FAMILY = "Consolas, 'BIZ UDGothic', 'MS Gothic', monospace";
const LEGACY_MEIRYO_FONT_FAMILY = "'Meiryo', 'Meiryo UI', 'BIZ UDGothic', 'Cascadia Mono', monospace";
const LEGACY_YU_GOTHIC_FONT_FAMILY = "'Yu Gothic UI', 'Yu Gothic', 'BIZ UDGothic', 'Cascadia Mono', monospace";
const HG_GOTHIC_FONT_FAMILY = "'HGｺﾞｼｯｸM', 'HGPｺﾞｼｯｸM', 'BIZ UDGothic', 'MS Gothic', monospace";
const BIZ_READABLE_FONT_FAMILY = "'BIZ UDGothic', 'Cascadia Mono', 'JetBrains Mono', 'MS Gothic', monospace";
const BIZ_UDMINCHO_FONT_FAMILY =
  "'BIZ UDMincho', 'BIZ UDPMincho', 'Yu Mincho', 'MS Mincho', 'BIZ UDGothic', monospace";
// Retained only so an old saved value still migrates. It names 'SF Mono', which
// is not a family CSS can resolve on macOS -- the system exposes that face
// through the `ui-monospace` generic instead -- so every stack below it was
// dead weight and the whole thing silently resolved to Menlo.
const LEGACY_MAC_STYLE_FONT_FAMILY =
  "'SF Mono', 'Menlo', 'Monaco', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'BIZ UDGothic', 'Yu Gothic UI', monospace";
// The macOS system faces, reached the way macOS actually exposes them.
const SYSTEM_MONO_FONT_FAMILY =
  "ui-monospace, SFMono-Regular, Menlo, 'Hiragino Sans', 'BIZ UDGothic', monospace";
const CASCADIA_BIZ_FONT_FAMILY =
  "'Cascadia Code', 'Cascadia Mono', 'BIZ UDGothic', 'Yu Gothic UI', 'MS Gothic', monospace";
const CONSOLAS_MEIRYO_FONT_FAMILY =
  "Consolas, 'Meiryo UI', Meiryo, 'BIZ UDGothic', 'MS Gothic', monospace";

export const TERMINAL_FONT_PRESETS: TerminalFontPreset[] = [
  {
    id: "jetbrains-ja",
    label: "UDEV Gothic (同梱)",
    value: DEFAULT_TERMINAL_FONT_FAMILY,
    sample: "Aa 0123 日本語",
    description: "標準。アプリに入っているので Windows と Mac で字面が揃う",
    tags: ["標準", "コード", "同梱"],
    recommendedLineHeight: 1.35,
  },
  {
    id: "hackgen-console",
    label: "HackGen Console (同梱)",
    value: "'HackGen Console NF', 'UDEV Gothic NF', 'BIZ UDGothic', ui-monospace, 'MS Gothic', monospace",
    sample: "Aa 0123 日本語",
    description: "白源。Hack の英数字と源柔ゴシックの日本語、Nerd Fonts のアイコン入り。Mac の端末で使い慣れた人向け",
    tags: ["コード", "同梱", "アイコン"],
    recommendedLineHeight: 1.4,
  },
  {
    id: "udev-gothic",
    label: "UDEV Gothic",
    value: "'UDEV Gothic NF', 'UDEV Gothic', 'BIZ UDGothic', 'MS Gothic', monospace",
    sample: "Aa 0123 日本語",
    description: "日本語=BIZ UDゴシック、英数字=JetBrains Mono",
    tags: ["日本語", "コード", "標準"],
    recommendedLineHeight: 1.35,
  },
  {
    id: "udev-gothic-35",
    label: "UDEV Gothic 35",
    value: "'UDEV Gothic 35NF', 'UDEV Gothic 35', 'BIZ UDGothic', 'MS Gothic', monospace",
    sample: "Aa 0123 日本語",
    description: "英数字が幅広の UDEV。英語ログ・パスが読みやすい",
    tags: ["日本語", "コード"],
    recommendedLineHeight: 1.4,
  },
  {
    id: "system-mono-ja",
    label: "macOS 標準 + ヒラギノ",
    value: SYSTEM_MONO_FONT_FAMILY,
    sample: "Aa 0123 日本語",
    description: "Mac 純正。英数字は美しいが、日本語の幅が半角2文字ぶんにならない",
    tags: ["macOS", "日本語"],
    recommendedLineHeight: 1.45,
  },
  {
    id: "cascadia-biz",
    label: "Cascadia + BIZ",
    value: CASCADIA_BIZ_FONT_FAMILY,
    sample: "Aa 0123 日本語",
    description: "丸み。Windows Terminal風で数字も読みやすい",
    tags: ["コード", "Windows"],
    recommendedLineHeight: 1.35,
  },
  {
    id: "consolas-meiryo",
    label: "Consolas + メイリオ",
    value: CONSOLAS_MEIRYO_FONT_FAMILY,
    sample: "Aa 0123 日本語",
    description: "軽め。古典的IDE風で画面に余白が出る",
    tags: ["軽い", "IDE風"],
    recommendedLineHeight: 1.3,
  },
  {
    id: "biz-readable",
    label: "BIZ UDゴシック",
    value: BIZ_READABLE_FONT_FAMILY,
    sample: "Aa 0123 日本語",
    description: "日本語重視。太めで表と説明文を追いやすい",
    tags: ["日本語", "表"],
    recommendedLineHeight: 1.4,
  },
  {
    id: "ms-gothic",
    label: "MSゴシック",
    value: "'MS Gothic', 'BIZ UDGothic', monospace",
    sample: "Aa 0123 日本語",
    description: "等幅。日本語表の列が揃いやすい",
    tags: ["等幅", "表", "日本語"],
    recommendedLineHeight: 1.35,
  },
  {
    id: "ud-kyokasho",
    label: "UD 教科書体",
    value: "'UD Digi Kyokasho N-R', 'UD Digi Kyokasho N', 'BIZ UDGothic', 'MS Gothic', monospace",
    sample: "Aa 0123 日本語",
    description: "教科書体。説明文の雰囲気がやわらかくなる",
    tags: ["教材", "印象変更"],
    recommendedLineHeight: 1.5,
  },
  {
    id: "biz-udmincho",
    label: "BIZ UD明朝",
    value: BIZ_UDMINCHO_FONT_FAMILY,
    sample: "Aa 0123 日本語",
    description: "明朝。文章が落ち着いて見える",
    tags: ["明朝", "印象変更"],
    recommendedLineHeight: 1.45,
  },
];

export const FONT_SIZE_MIN = 8;
export const FONT_SIZE_MAX = 24;

export type UiDensity = "compact" | "standard" | "relaxed";
export const UI_FONT_SCALE_DEFAULT = 1;
export const UI_FONT_SCALE_MIN = 0.7;
export const UI_FONT_SCALE_MAX = 1.5;
export const UI_FONT_SCALE_STEP = 0.05;

// Chrome-wide density axis, independent from the color theme. "standard" must
// stay byte-identical to the historical static tokens in global.css — existing
// users see no change (guarded by tests/unit/uiDensity.test.ts).
export const UI_DENSITY_TOKENS: Record<
  UiDensity,
  { fontXs: string; fontSm: string; fontMd: string; lineHeightUi: string; spaceScale: number }
> = {
  compact: { fontXs: "11px", fontSm: "12px", fontMd: "13px", lineHeightUi: "1.25", spaceScale: 0.85 },
  standard: { fontXs: "11px", fontSm: "12px", fontMd: "13px", lineHeightUi: "normal", spaceScale: 1 },
  relaxed: { fontXs: "12px", fontSm: "13px", fontMd: "15px", lineHeightUi: "1.8", spaceScale: 1.25 },
};

export function normalizeUiDensity(value: unknown): UiDensity {
  return value === "compact" || value === "relaxed" ? value : "standard";
}

export function normalizeUiFontScale(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return UI_FONT_SCALE_DEFAULT;
  const clamped = Math.max(UI_FONT_SCALE_MIN, Math.min(UI_FONT_SCALE_MAX, value));
  return Number((Math.round(clamped / UI_FONT_SCALE_STEP) * UI_FONT_SCALE_STEP).toFixed(2));
}

export interface ThemeSnapshot {
  themeId: string;
  themeTweaks: ThemeTweaks;
}

type BackgroundSelection = Pick<ThemeTweaks, "background" | "hanabiBackgroundRestore">;

/** The values a settings slider shows while it is dragged. */
interface DragSizes {
  fontSize?: number;
  lineHeight?: number;
  chatFontSize?: number;
  uiFontScale?: number;
}

/** "Small / medium / large" sets all of these at once. */
export const QUICK_SIZES = {
  small: { fontSize: 12, chatFontSize: 13, uiFontScale: 0.95, uiDensity: "compact" },
  medium: { fontSize: 14, chatFontSize: 14, uiFontScale: 1, uiDensity: "standard" },
  large: { fontSize: 16, chatFontSize: 18, uiFontScale: 1.15, uiDensity: "relaxed" },
} as const;

interface ThemeState {
  themeId: string;
  theme: ThemeDefinition;
  fontSize: number;
  fontFamily: string;
  lineHeight: number;
  themeTweaks: ThemeTweaks;
  previousThemeSnapshot: ThemeSnapshot | null;
  /** Window-local only. Autosave and theme undo always use the committed themeTweaks. */
  backgroundPreview: BackgroundSelection | null;
  /** Window-local, never saved: the screen follows a slider that has not been let go yet. */
  dragPreview: (DragSizes & { background?: ThemeBackgroundSettings }) | null;
  previewDrag: (values: (DragSizes & { background?: Partial<ThemeBackgroundSettings> }) | null) => void;
  uiDensity: UiDensity;
  uiFontScale: number;
  /** The saved preference. Null follows the OS, and strings from newer versions round-trip. */
  uiFontSource: string | null;
  /** Conversation text size in px; `null` until the user changes it. */
  chatFontSize: number | null;
  setChatFontSize: (size: number | null) => void;
  /**
   * The stack hydration replaced because this machine can resolve none of it,
   * or null. Hydration runs before the autosave subscription is attached, so a
   * repair made there would live only in memory and be redone on every launch;
   * the owner of persistence reads this, saves once, and clears it.
   */
  fontFamilyRepairedFrom: string | null;

  setTheme: (id: string) => void;
  restoreThemeSnapshot: () => void;
  setUiDensity: (density: UiDensity) => void;
  setUiFontScale: (scale: number) => void;
  setUiFontSource: (source: UiFontSource | null) => void;
  applyQuickSize: (size: "small" | "medium" | "large") => void;
  setFontSize: (size: number) => void;
  adjustFontSize: (delta: number) => void;
  setFontFamily: (fontFamily: string) => void;
  clearFontFamilyRepair: () => void;
  setLineHeight: (lineHeight: number) => void;
  setThemeTweakEnabled: (enabled: boolean) => void;
  setThemeTweakColor: (key: ThemeTweakColorKey, color: string) => void;
  applyThemeTweakPreset: (colors: Partial<Record<ThemeTweakColorKey, string>>) => void;
  setThemeBackground: (background: Partial<ThemeBackgroundSettings>) => void;
  resetThemeBackground: () => void;
  restoreBackground: (selection: BackgroundSelection) => void;
  previewReadableBackground: () => void;
  adoptBackgroundPreview: () => void;
  cancelBackgroundPreview: () => void;
  clearThemeTweakColor: (key: ThemeTweakColorKey) => void;
  resetThemeTweaks: () => void;
  hydrateSettings: (settings: { themeId?: string; fontSize?: number; fontFamily?: unknown; lineHeight?: unknown; themeTweaks?: unknown; uiDensity?: unknown; uiFontScale?: unknown; uiFontSource?: unknown; chatFontSize?: unknown }) => void;
}

const ALL_THEME_TWEAK_COLOR_KEYS = Array.from(
  new Set<ThemeTweakColorKey>(
    THEME_TWEAK_GROUPS.flatMap((group) => group.fields.map((field) => field.key)),
  ),
);

export function resolveTheme(themeId: string, tweaks: ThemeTweaks): ThemeDefinition {
  return applyThemeTweaks(getTheme(themeId), tweaks);
}

function themeToTweakColors(theme: ThemeDefinition): Partial<Record<ThemeTweakColorKey, string>> {
  return Object.fromEntries(
    ALL_THEME_TWEAK_COLOR_KEYS.map((key) => [key, readThemeColor(theme, key)]),
  ) as Partial<Record<ThemeTweakColorKey, string>>;
}

function normalizeStoredThemeTweaks(input: unknown): ThemeTweaks {
  const tweaks = normalizeThemeTweaks(input);
  const record = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : {};
  const restore = tweaks.background.mode === "scene"
    ? normalizeHanabiBackgroundRestore(record.hanabiBackgroundRestore) : undefined;
  return restore && restore.surfacePolicy === tweaks.background.surfacePolicy
    ? { ...tweaks, hanabiBackgroundRestore: restore }
    : tweaks;
}

export function displayedBackground(state: ThemeState): ThemeBackgroundSettings {
  return state.dragPreview?.background ?? state.backgroundPreview?.background ?? state.themeTweaks.background;
}

function patchedBackground(state: ThemeState, patch: Partial<ThemeBackgroundSettings>): BackgroundSelection {
  const selection = state.backgroundPreview ?? state.themeTweaks;
  const edited = Object.keys(patch).some(key => key !== "completionFireworks" && key !== "showOnDashboard" && key !== "backgroundCustomized");
  return {
    background: normalizeThemeBackground({
      ...selection.background,
      ...(patch.panelOpacity !== undefined || patch.terminalOpacity !== undefined
        ? { ...migrateSurfaceOpacity(state.theme, selection.background), surfacePolicy: "direct-v2" } : {}),
      ...patch,
      ...(edited ? { backgroundCustomized: true } : {}),
    }),
    hanabiBackgroundRestore: edited ? undefined : selection.hanabiBackgroundRestore,
  };
}

function initialBackground(background: ThemeBackgroundSettings, theme: ThemeDefinition): ThemeBackgroundSettings {
  return background.surfacePolicy ? migrateSurfaceOpacity(theme, READABLE_THEME_BACKGROUND) : DEFAULT_THEME_BACKGROUND;
}

// Never copy colours into the preview. Changes elsewhere in the dialog survive
// both adoption and cancellation, and a reset can explicitly drop the memo.
function commitBackground(tweaks: ThemeTweaks, selection: BackgroundSelection): ThemeTweaks {
  return normalizeStoredThemeTweaks({
    ...tweaks,
    background: selection.background,
    hanabiBackgroundRestore: selection.hanabiBackgroundRestore,
  });
}

// A background change settles or cancels its drag, never a text-size drag.
function replaceBackgroundPreview(state: ThemeState, backgroundPreview: BackgroundSelection | null) {
  return { backgroundPreview, dragPreview: state.dragPreview?.background ? null : state.dragPreview };
}

function updateBackground(state: ThemeState, selection: BackgroundSelection): Partial<ThemeState> {
  return state.backgroundPreview
    ? replaceBackgroundPreview(state, selection)
    : { themeTweaks: commitBackground(state.themeTweaks, selection), ...replaceBackgroundPreview(state, null) };
}

function migrateLegacyThemeSettings(themeId: string | undefined, themeTweaksInput: unknown): ThemeTweaks {
  const resolvedThemeId = resolveThemeId(themeId ?? DEFAULT_THEME_ID);
  const themeTweaks = normalizeStoredThemeTweaks(themeTweaksInput ?? DEFAULT_THEME_TWEAKS);

  if (resolvedThemeId === DEFAULT_THEME_ID) {
    return themeTweaks;
  }

  const legacyThemeColors = themeToTweakColors(getTheme(resolvedThemeId));
  return normalizeStoredThemeTweaks({
    ...themeTweaks,
    enabled: true,
    colors: {
      ...legacyThemeColors,
      ...themeTweaks.colors,
    },
    background: themeTweaks.background,
  });
}

function normalizeFontFamily(value: unknown): string {
  if (typeof value !== "string") {
    return DEFAULT_TERMINAL_FONT_FAMILY;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 180 || /[\r\n]/.test(trimmed)) {
    return DEFAULT_TERMINAL_FONT_FAMILY;
  }
  if (
    trimmed === LEGACY_CASCADIA_FONT_FAMILY ||
    trimmed === LEGACY_MEIRYO_FONT_FAMILY ||
    trimmed === LEGACY_YU_GOTHIC_FONT_FAMILY
  ) {
    return BIZ_READABLE_FONT_FAMILY;
  }
  if (trimmed === LEGACY_CONSOLAS_FONT_FAMILY) {
    return BIZ_UDMINCHO_FONT_FAMILY;
  }
  if (trimmed === LEGACY_MAC_STYLE_FONT_FAMILY) {
    return DEFAULT_TERMINAL_FONT_FAMILY;
  }
  if (trimmed === HG_GOTHIC_FONT_FAMILY) {
    return BIZ_READABLE_FONT_FAMILY;
  }
  return trimmed;
}

export function normalizeLineHeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 1.35;
  }
  const clamped = Math.max(1, Math.min(2, value));
  return Math.round(clamped * 100) / 100;
}

export const CHAT_FONT_SIZE_MIN = 10;
export const CHAT_FONT_SIZE_MAX = 24;

/** `null` = never changed: each conversation view keeps its own calculation. */
export function normalizeChatFontSize(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(CHAT_FONT_SIZE_MIN, Math.min(CHAT_FONT_SIZE_MAX, Math.round(value)));
}

export function normalizeFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 14;
  }
  return Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, Math.round(value)));
}

export const useThemeStore = create<ThemeState>((set) => ({
  themeId: DEFAULT_THEME_ID,
  theme: getTheme(DEFAULT_THEME_ID),
  fontSize: 14,
  fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
  fontFamilyRepairedFrom: null,
  lineHeight: 1.35,
  themeTweaks: DEFAULT_THEME_TWEAKS,
  previousThemeSnapshot: null,
  backgroundPreview: null,
  dragPreview: null,
  uiDensity: "standard",
  uiFontScale: UI_FONT_SCALE_DEFAULT,
  uiFontSource: null,
  chatFontSize: null,

  setChatFontSize: (size) => {
    set({ chatFontSize: normalizeChatFontSize(size) });
  },

  setUiDensity: (density) => {
    set({ uiDensity: normalizeUiDensity(density) });
  },

  setUiFontSource: (uiFontSource) => set({ uiFontSource }),

  setUiFontScale: (scale) => {
    set({ uiFontScale: normalizeUiFontScale(scale) });
  },

  applyQuickSize: (size) => {
    const next = QUICK_SIZES[size];
    set((state) => (
      state.fontSize === next.fontSize
      && state.chatFontSize === next.chatFontSize
      && state.uiFontScale === next.uiFontScale
      && state.uiDensity === next.uiDensity
        ? state
        : next
    ));
  },

  previewDrag: (values) => {
    set((state) => {
      if (!values) return state.dragPreview ? { dragPreview: null } : state;
      const { background, ...sizes } = values;
      return { dragPreview: background ? { ...sizes, background: patchedBackground(state, background).background } : sizes };
    });
  },

  setTheme: (id) => {
    const nextThemeId = resolveThemeId(id);
    set((state) => {
      // Picking a theme is a clean switch: the chosen theme becomes the base
      // and the previous theme's per-key color tweaks are dropped. Background
      // tweaks (image / opacity) are preserved. The pre-switch state is kept
      // as a snapshot so the discard can be undone from the toast.
      let background = state.themeTweaks.background;
      let restore = state.themeTweaks.hanabiBackgroundRestore;
      if (nextThemeId === "hanabi" && state.themeId !== "hanabi") {
        const recommended = hanabiRecommendedBackground(background);
        if (recommended !== background) {
          restore = background;
          background = recommended;
        }
      } else if (state.themeId === "hanabi" && nextThemeId !== "hanabi" && restore) {
        background = { ...restore, completionFireworks: background.completionFireworks, showOnDashboard: background.showOnDashboard };
        restore = undefined;
      }
      const themeTweaks = normalizeStoredThemeTweaks({
        ...state.themeTweaks,
        colors: {},
        background,
        hanabiBackgroundRestore: restore,
      });
      return {
        themeId: nextThemeId,
        theme: resolveTheme(nextThemeId, themeTweaks),
        themeTweaks,
        ...replaceBackgroundPreview(state, null),
        previousThemeSnapshot: {
          themeId: state.themeId,
          themeTweaks: state.themeTweaks,
        },
      };
    });
  },

  restoreThemeSnapshot: () => {
    set((state) => {
      const snapshot = state.previousThemeSnapshot;
      if (!snapshot) {
        return state;
      }
      const themeTweaks = normalizeStoredThemeTweaks(snapshot.themeTweaks);
      return {
        themeId: snapshot.themeId,
        theme: resolveTheme(snapshot.themeId, themeTweaks),
        themeTweaks,
        ...replaceBackgroundPreview(state, null),
        previousThemeSnapshot: null,
      };
    });
  },

  setFontSize: (fontSize) => {
    set({ fontSize: normalizeFontSize(fontSize) });
  },

  adjustFontSize: (delta) => {
    set((state) => {
      const fontSize = normalizeFontSize(state.fontSize + delta);
      return fontSize === state.fontSize ? state : { fontSize };
    });
  },

  setFontFamily: (fontFamily) => {
    set({ fontFamily: normalizeFontFamily(fontFamily), fontFamilyRepairedFrom: null });
  },

  clearFontFamilyRepair: () => {
    set({ fontFamilyRepairedFrom: null });
  },

  setLineHeight: (lineHeight) => {
    set({ lineHeight: normalizeLineHeight(lineHeight) });
  },

  setThemeTweakEnabled: (enabled) => {
    set((state) => {
      const themeTweaks = normalizeStoredThemeTweaks({
        ...state.themeTweaks,
        enabled,
      });
      return {
        themeTweaks,
        theme: resolveTheme(state.themeId, themeTweaks),
      };
    });
  },

  setThemeTweakColor: (key, color) => {
    const normalizedColor = normalizeThemeColor(color);
    if (!normalizedColor) {
      return;
    }

    set((state) => {
      const themeTweaks = normalizeStoredThemeTweaks({
        ...state.themeTweaks,
        enabled: true,
        colors: {
          ...state.themeTweaks.colors,
          [key]: normalizedColor,
        },
        background: state.themeTweaks.background,
      });
      return {
        themeTweaks,
        theme: resolveTheme(state.themeId, themeTweaks),
      };
    });
  },

  applyThemeTweakPreset: (colors) => {
    set((state) => {
      const nextColors = { ...state.themeTweaks.colors };
      for (const key of THEME_TWEAK_PRESET_SCOPE) {
        delete nextColors[key];
      }
      const themeTweaks = normalizeStoredThemeTweaks({
        ...state.themeTweaks,
        enabled: true,
        colors: {
          ...nextColors,
          ...colors,
        },
        background: state.themeTweaks.background,
      });
      return {
        themeTweaks,
        theme: resolveTheme(state.themeId, themeTweaks),
      };
    });
  },

  setThemeBackground: (patch) => {
    set((state) => updateBackground(state, patchedBackground(state, patch)));
  },

  restoreBackground: (selection) => set(state => ({
    themeTweaks: commitBackground(state.themeTweaks, selection),
    ...replaceBackgroundPreview(state, null),
  })),
  resetThemeBackground: () => {
    set((state) => updateBackground(state, { background: initialBackground(displayedBackground(state), state.theme) }));
  },

  previewReadableBackground: () => {
    set((state) => {
      const { background, hanabiBackgroundRestore } = state.themeTweaks;
      if (state.backgroundPreview || background.surfacePolicy) return state;
      return replaceBackgroundPreview(state, {
        background: migrateSurfaceOpacity(state.theme, { ...background, surfacePolicy: "readable-v1" }),
        hanabiBackgroundRestore: hanabiBackgroundRestore
          ? migrateSurfaceOpacity(state.theme, { ...hanabiBackgroundRestore, surfacePolicy: "readable-v1" })
          : undefined,
      });
    });
  },

  adoptBackgroundPreview: () => {
    set((state) => state.backgroundPreview ? {
      themeTweaks: commitBackground(state.themeTweaks, state.backgroundPreview),
      ...replaceBackgroundPreview(state, null),
    } : state);
  },

  cancelBackgroundPreview: () => {
    set((state) => state.backgroundPreview || state.dragPreview?.background
      ? replaceBackgroundPreview(state, null) : state);
  },

  clearThemeTweakColor: (key) => {
    set((state) => {
      const colors = { ...state.themeTweaks.colors };
      delete colors[key];
      const themeTweaks = normalizeStoredThemeTweaks({
        ...state.themeTweaks,
        colors,
      });
      return {
        themeTweaks,
        theme: resolveTheme(state.themeId, themeTweaks),
      };
    });
  },

  resetThemeTweaks: () => {
    set((state) => ({
      themeTweaks: { ...DEFAULT_THEME_TWEAKS, background: initialBackground(state.themeTweaks.background, getTheme(state.themeId)) },
      theme: resolveTheme(state.themeId, DEFAULT_THEME_TWEAKS),
      ...replaceBackgroundPreview(state, null),
    }));
  },

  hydrateSettings: (settings) => {
    const nextThemeId = resolveThemeId(settings.themeId ?? DEFAULT_THEME_ID);
    const hydratedTweaks = migrateLegacyThemeSettings(settings.themeId, settings.themeTweaks);
    // A restore memo belongs only to the saved Hanabi scene, never to an old
    // unrelated theme or the previous in-memory snapshot of this window.
    const stored = nextThemeId === "hanabi" ? hydratedTweaks : normalizeThemeTweaks(hydratedTweaks);
    const theme = resolveTheme(nextThemeId, stored);
    // Only themeTweaksForLoad supplies the shared default when no background
    // was saved. A solid read from JSON can have identical values and still
    // needs its v1 policy for the memo created by a later switch to Hanabi.
    const input = settings.themeTweaks;
    const savedSolid = stored.background.mode === "solid" && input != null && typeof input === "object"
      && "background" in input && input.background !== READABLE_THEME_BACKGROUND;
    const themeTweaks = stored.hanabiBackgroundRestore || savedSolid ? stored : {
      ...stored,
      background: migrateSurfaceOpacity(theme, stored.background, true),
    };
    const nextFont = normalizeFontSize(settings.fontSize);
    const savedFontFamily = normalizeFontFamily(settings.fontFamily);
    // Two ways a saved stack stops working as a terminal font, both of which the
    // Mac hit with `'MS Gothic', 'BIZ UDGothic', monospace` carried over from the
    // Windows box. MS Gothic is not installed there at all. BIZ UDGothic is --
    // a real monospace face with correct 0.5em/1.0em proportions, which is why
    // nothing flagged it -- but it draws box-drawing glyphs at full width, and
    // the terminal lays them out as one cell, so every table, tree and progress
    // bar came apart. Falling back to the bundled face is visible and
    // correctable; rendering a setting nobody chose is neither.
    const absent = stackFallsBackEntirely(savedFontFamily);
    const rulesBroken = stackBreaksBoxDrawing(savedFontFamily);
    const savedStackIsUnusable = absent || rulesBroken;
    const nextFontFamily = savedStackIsUnusable
      ? DEFAULT_TERMINAL_FONT_FAMILY
      : savedFontFamily;
    const nextLineHeight = normalizeLineHeight(settings.lineHeight);
    set({
      themeId: nextThemeId,
      theme,
      fontSize: nextFont,
      fontFamily: nextFontFamily,
      lineHeight: nextLineHeight,
      themeTweaks,
      previousThemeSnapshot: null,
      backgroundPreview: null,
      dragPreview: null,
      uiDensity: normalizeUiDensity(settings.uiDensity),
      uiFontScale: normalizeUiFontScale(settings.uiFontScale),
      uiFontSource: typeof settings.uiFontSource === "string" ? settings.uiFontSource : null,
      chatFontSize: normalizeChatFontSize(settings.chatFontSize),
      fontFamilyRepairedFrom: nextFontFamily === savedFontFamily ? null : savedFontFamily,
    });
  },
}));
