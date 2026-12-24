import type { PaneVolatileMetadata } from "../stores/paneMetadataStore";

export type DisplayAgentKind = "claude" | "codex" | "claude-codex" | "grok" | "antigravity" | "hermes" | "omp" | "cursor";

/** What every screen calls each CLI. */
export const AGENT_DISPLAY_NAMES: Record<DisplayAgentKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  "claude-codex": "claude-codex",
  grok: "Grok",
  antigravity: "agy",
  hermes: "Hermes",
  omp: "Oh My Pi",
  cursor: "Cursor",
};

/** CLIs the process monitor recognizes but whose conversation record mycmux cannot read. */
export function isRecordlessAgentKind(kind: string | null | undefined): boolean {
  const displayKind = normalizeDisplayAgentKind(kind);
  return displayKind === "antigravity" || displayKind === "hermes" || displayKind === "omp" || displayKind === "cursor";
}

export const COMMAND_DISPLAY_KINDS: Record<string, DisplayAgentKind> = {
  agy: "antigravity",
  claude: "claude",
  "claude-codex": "claude-codex",
  "claude-codex-native": "claude-codex",
  codex: "codex",
  grok: "grok",
  // Hermes is launched by full path (hermes.exe), so the basename is what
  // identifies it here -- the launchers set no MYCMUX_AGENT_KIND for it.
  hermes: "hermes",
  omp: "omp",
  "cursor-agent": "cursor",
};

/**
 * Launch targets whose catalog row carries no `agentKind`, so a pane started
 * from the launcher menu has nothing else to identify it by: the PTY's own
 * command is the launcher shell, and Rust's process detection only knows the
 * four session kinds. `MYCMUX_LAUNCH_TARGET` is what the launcher dispatched
 * on, and the tab keeps it in `launchEnv`.
 */
export const LAUNCH_TARGET_DISPLAY_KINDS: Record<string, DisplayAgentKind> = {
  agy: "antigravity",
  "agy-resume": "antigravity",
  hermes: "hermes",
  omp: "omp",
  cursor: "cursor",
};

/** Recognize only display kinds; unknown persisted strings are not evidence. */
export function normalizeDisplayAgentKind(kind: string | null | undefined): DisplayAgentKind | null {
  if (kind === "agy") return "antigravity";
  return kind === "claude" || kind === "codex" || kind === "claude-codex"
    || kind === "grok" || kind === "antigravity" || kind === "hermes" || kind === "omp" || kind === "cursor"
    ? kind : null;
}

/** The trusted PTY snapshot can precede the saved conversation ID or supersede it. */
export function presentationAgentSessionId(
  kind: string | undefined,
  live: PaneVolatileMetadata | undefined,
  saved: string | undefined,
): string | undefined {
  if ((kind !== "claude" && kind !== "claude-codex") || !live?.liveAgentObservationKnown
    || !live.ptyAlive || !live.liveAgentSessionId) return saved;
  if (live.liveAgentKind === kind || (kind === "claude-codex" && live.liveAgentKind === "claude")) {
    return live.liveAgentSessionId;
  }
  return undefined;
}

export function isPtyDetectableAgentKind(kind: string | null | undefined): boolean {
  const displayKind = normalizeDisplayAgentKind(kind);
  return displayKind !== null && displayKind !== "cursor";
}

export function resolveDisplayAgentKind(
  agentKind: string | null | undefined,
  commandArgv?: readonly string[] | null,
  launchTarget?: string | null,
): DisplayAgentKind | null {
  const knownKind = normalizeDisplayAgentKind(agentKind);
  if (knownKind) return knownKind;

  const command = commandArgv?.[0]
    ?.replace(/^.*[\\/]/, "")
    .replace(/\.(exe|cmd|bat|com)$/i, "")
    .toLowerCase();
  const fromCommand = command && Object.prototype.hasOwnProperty.call(COMMAND_DISPLAY_KINDS, command)
    ? COMMAND_DISPLAY_KINDS[command] : null;
  if (fromCommand) return fromCommand;
  return launchTarget && Object.prototype.hasOwnProperty.call(LAUNCH_TARGET_DISPLAY_KINDS, launchTarget)
    ? LAUNCH_TARGET_DISPLAY_KINDS[launchTarget] : null;
}
