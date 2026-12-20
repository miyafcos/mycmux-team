export interface TerminalColors {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export type ThemeGroup = "calm-dark" | "vivid-dark" | "light";
export type ThemeColorScheme = "dark" | "light";

export interface ThemeStatusColors {
  working: string;
  waiting: string;
  done: string;
  error: string;
  stall: string;
}

export type ThemeTweakColorKey =
  | "chrome.background"
  | "chrome.surface"
  | "chrome.border"
  | "chrome.text"
  | "chrome.textMuted"
  | "chrome.textDim"
  | "chrome.accent"
  | "chrome.hover"
  | "chrome.selected"
  | "chrome.danger"
  | "terminal.background"
  | "terminal.foreground"
  | "terminal.cursor"
  | "terminal.selectionBackground"
  | "terminal.black"
  | "terminal.red"
  | "terminal.green"
  | "terminal.yellow"
  | "terminal.blue"
  | "terminal.magenta"
  | "terminal.cyan"
  | "terminal.white"
  | "terminal.brightBlack"
  | "terminal.brightRed"
  | "terminal.brightGreen"
  | "terminal.brightYellow"
  | "terminal.brightBlue"
  | "terminal.brightMagenta"
  | "terminal.brightCyan"
  | "terminal.brightWhite"
  | "status.working"
  | "status.waiting"
  | "status.done"
  | "status.error"
  | "notification";

export interface ThemeTweaks {
  enabled: boolean;
  colors: Partial<Record<ThemeTweakColorKey, string>>;
  background: ThemeBackgroundSettings;
  /** Pre-Hanabi background, saved atomically with the auto-selected scene. */
  hanabiBackgroundRestore?: ThemeBackgroundSettings;
}

export type ThemeBackgroundMode = "solid" | "preset" | "image" | "scene";

export type HanabiSceneId = "winter-night" | "summer-seaside" | "sakura-night" | "harbor-night" | "onsen-autumn"
  | "harbor-dawn" | "lantern-river" | "firefly-marsh" | import("../lib/hanabiScenes").IllustrationId;

export interface ThemeBackgroundSettings {
  mode: ThemeBackgroundMode;
  /** Omitted for existing profiles and whenever the dashboard is opaque. */
  showOnDashboard?: boolean;
  /** Unknown scene modes fall back to solid in older clients. */
  sceneId?: HanabiSceneId;
  /** Missing on older settings; enabled by default during normalization. */
  completionFireworks?: boolean;
  /** Set only by a user background/surface edit; prevents theme recommendations overwriting it. */
  backgroundCustomized?: boolean;
  /** Missing in older profiles. Only a fresh background or explicit adoption opts in. */
  surfacePolicy?: "readable-v1" | "direct-v2";
  /** Scene controls are independent of stored photo adjustments. */
  sceneOpacity?: number;
  sceneTone?: number;
  presetId: string;
  imagePath: string;
  imageOpacity: number;
  imageBlur: number;
  /**
   * Signed wallpaper tone. Negative moves the wallpaper toward black, positive
   * moves it toward the active theme's paper colour, 0 leaves it alone. It
   * replaces the black-only `imageDim`; settings persisted with `imageDim` are
   * migrated by `normalizeThemeBackground()`.
   */
  wallpaperTone: number;
  panelOpacity: number;
  terminalOpacity: number;
  /**
   * When true, chrome and terminal surfaces paint fully opaque with the theme
   * colour even if a wallpaper is present. False keeps the glass default.
   */
  solidSurfaces: boolean;
}

export interface ThemeDefinition {
  id: string;
  name: string;
  group: ThemeGroup;
  description: string;
  colorScheme: ThemeColorScheme;
  terminal: TerminalColors;
  chrome: {
    background: string;
    surface: string;
    border: string;
    text: string;
    textMuted: string;
    textDim: string;
    accent: string;
    hover: string;
    selected: string;
    danger: string;
  };
  status: ThemeStatusColors;
  notification: string;
}
