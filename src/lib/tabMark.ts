/**
 * Which mark a tab shows, for every tab -- agent or Web.
 *
 * A Web tab holds no PTY, so the two things `resolveDisplayAgentKind` reads --
 * `agentKind` and the PTY command -- are both empty, and such a tab used to
 * fall back to a bare chip with no mark at all. The preset id is what the
 * launcher already dispatched on, so one map answers both surfaces and the tab
 * keeps the mark its launcher row showed.
 *
 * The kind is the family a preset belongs to (colour, grouping) and the label
 * is the vendor's: a ChatGPT tab sits with Codex but is not badged "Codex".
 * Where the family's mark is another product's, `icon` names the one to draw.
 */
import type { PaneTab } from "../types/workspace";
import { AGENT_DISPLAY_NAMES, normalizeDisplayAgentKind, resolveDisplayAgentKind, type DisplayAgentKind } from "./agentDisplayKind";
import { agentKindColor, type AgentKindColor } from "./agentKindColors";

/** Everything `AgentKindIcon` can draw: the agent kinds plus the Web-only vendors. */
export type ArtifactMarkKind = "html" | "markdown" | "text" | "pdf" | "word" | "excel" | "powerpoint" | "office";
export type TabMarkKind = DisplayAgentKind | "gemini" | "notebooklm" | "browser" | ArtifactMarkKind;

export type WebIconKind = "chatgpt" | "claude-web";

export type MarkSource = "live" | "saved" | "preset";

export interface TabMark {
  source: MarkSource;
  /** Saved marks describe a stopped or not yet started PTY. */
  dormant: boolean;
  kind: TabMarkKind;
  /** What AgentKindIcon draws instead of `kind`; only some Web tabs carry one. */
  icon?: WebIconKind;
  /** Vendor name for the badge and the accessible name. */
  label: string;
  color: AgentKindColor;
}

/**
 * Keyed by the preset ids `src-tauri/src/commands/webpane.rs` defines;
 * `tests/test_web_preset_mark_contract.py` keeps the two lists level.
 */
export const WEB_PRESET_MARKS: Record<string, { kind: TabMarkKind; icon?: WebIconKind; label: string }> = {
  browser: { kind: "browser", label: "ブラウザ" },
  chatgpt: { kind: "codex", icon: "chatgpt", label: "ChatGPT" },
  dots: { kind: "codex", icon: "chatgpt", label: "ChatGPT dots" },
  gemini: { kind: "gemini", label: "Gemini" },
  grok: { kind: "grok", label: "Grok" },
  claude: { kind: "claude", icon: "claude-web", label: "Claude" },
  notebooklm: { kind: "notebooklm", label: "NotebookLM" },
};

/** Marks the agent palette carries no entry for -- the Web-only vendors. */
const WEB_MARK_COLORS: Record<"gemini" | "notebooklm" | "browser", AgentKindColor> = {
  // Gemini's own violet, the middle stop of the mark's gradient.
  gemini: { fg: "#9b72cb", bg: "rgba(155, 114, 203, 0.10)" },
  // NotebookLM blue, lifted off Antigravity's #4285f4 so the two read apart.
  notebooklm: { fg: "#5b9bf8", bg: "rgba(91, 155, 248, 0.10)" },
  // The generic browser has no vendor: a neutral slate, not a brand colour.
  browser: { fg: "#9aa7b4", bg: "rgba(154, 167, 180, 0.10)" },
};

/** Fixed document colours, independent of the theme and agent palette. */
export const ARTIFACT_MARK_COLORS: Record<ArtifactMarkKind, AgentKindColor> = {
  html: { fg: "#607d8b", bg: "rgba(96, 125, 139, 0.10)" },
  markdown: { fg: "#707780", bg: "rgba(112, 119, 128, 0.10)" },
  text: { fg: "#0f766e", bg: "rgba(15, 118, 110, 0.10)" },
  pdf: { fg: "#c62828", bg: "rgba(198, 40, 40, 0.10)" },
  word: { fg: "#185abd", bg: "rgba(24, 90, 189, 0.10)" },
  excel: { fg: "#107c41", bg: "rgba(16, 124, 65, 0.10)" },
  powerpoint: { fg: "#c84b14", bg: "rgba(200, 75, 20, 0.10)" },
  office: { fg: "#78628c", bg: "rgba(120, 98, 140, 0.10)" },
};

const ARTIFACT_MARK_LABELS: Record<ArtifactMarkKind, string> = {
  html: "HTML", markdown: "Markdown", text: "Text", pdf: "PDF",
  word: "Word", excel: "Excel", powerpoint: "PowerPoint", office: "Office",
};

export function tabMarkColor(kind: TabMarkKind): AgentKindColor {
  return agentKindColor(kind)
    ?? WEB_MARK_COLORS[kind as keyof typeof WEB_MARK_COLORS]
    ?? ARTIFACT_MARK_COLORS[kind as ArtifactMarkKind];
}

export type TabMarkInput = Pick<
  PaneTab,
  "type" | "presetId" | "agentKind" | "commandArgv" | "launchEnv" | "sourceKind" | "sourcePath" | "lastProcess"
>;

export function tabMarkSource(tab: TabMarkInput, ptyAlive: boolean): MarkSource {
  return tab.type === "web" || tab.type === "browser" ? "preset" : ptyAlive ? "live" : "saved";
}

type LiveCli = { liveAgentKind?: string | null; liveAgentSeen?: boolean; ptyAlive?: boolean };

/** A PTY that has not shown a CLI yet. One whose CLI has exited keeps `liveAgentSeen`. */
export function isCliStarting(live: LiveCli | undefined): boolean {
  return live?.ptyAlive === true && !live.liveAgentKind && !live.liveAgentSeen;
}

/** The mark of a tab on screen. While its CLI starts, that is the one it was opened for. */
export function observedTabMark(tab: TabMarkInput, live: LiveCli | undefined): TabMark | null {
  if (!isCliStarting(live)) return resolveTabMark(tab, live?.liveAgentKind, live?.ptyAlive === true);
  const mark = resolveTabMark(tab);
  return mark && { ...mark, dormant: false };
}

/** A running PTY uses only live identity, including an explicit null. */
export function resolveTabMark(
  tab: TabMarkInput,
  liveAgentKind?: string | null,
  ptyAlive = liveAgentKind !== undefined,
): TabMark | null {
  if (tab.type === "web") {
    // An unknown preset still gets the globe: a Web tab is never mark-less.
    const preset = WEB_PRESET_MARKS[tab.presetId ?? ""] ?? WEB_PRESET_MARKS.browser;
    return { ...preset, color: tabMarkColor(preset.kind), source: "preset", dormant: false };
  }
  if (tab.type === "browser") {
    let kind: ArtifactMarkKind;
    if (tab.sourceKind === "office") {
      const path = tab.sourcePath ?? "";
      kind = /\.(?:doc|docx|docm|dot|dotx|dotm)$/i.test(path) ? "word"
        : /\.(?:xls|xlsx|xlsm|xlsb|xlt|xltx|xltm)$/i.test(path) ? "excel"
        : /\.(?:ppt|pptx|pptm|pot|potx|potm|pps|ppsx|ppsm)$/i.test(path) ? "powerpoint"
        : "office";
    } else if (
      tab.sourceKind === "html"
      || tab.sourceKind === "markdown"
      || tab.sourceKind === "text"
      || tab.sourceKind === "pdf"
    ) {
      kind = tab.sourceKind;
    } else {
      return null;
    }
    return { kind, label: ARTIFACT_MARK_LABELS[kind], color: tabMarkColor(kind), source: "preset", dormant: false };
  }
  // A stopped agy tab has no saved conversation and no launch target left, only its mark.
  const kind = ptyAlive ? normalizeDisplayAgentKind(liveAgentKind) : resolveDisplayAgentKind(
    tab.agentKind,
    tab.commandArgv,
    tab.launchEnv?.MYCMUX_LAUNCH_TARGET,
  ) ?? (tab.lastProcess === "agy" ? "antigravity" : null);
  if (!kind) return null;
  return { kind, label: AGENT_DISPLAY_NAMES[kind], color: tabMarkColor(kind),
    source: tabMarkSource(tab, ptyAlive), dormant: !ptyAlive };

}
