import { emit } from "@tauri-apps/api/event";
import { isTerminalParsingCurrentOutput } from "../components/terminal/terminalCache";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { resolveAgentConversationKind } from "./agentConversationKind";
import { resolveDisplayAgentKind } from "./agentDisplayKind";

// Gemini (agy) has no hooks and no record mycmux reads, so its screen is all that
// tells whether it waits for the user. Only the kind and the time leave this file.

export type GeminiScreen = "approval" | "input" | "working" | "ready";
export type GeminiReport = "approval" | "input" | "done" | "none" | "unreadable";
export interface GeminiTurn {
  told: GeminiScreen | GeminiReport | null;
  /** A reply was seen being written and has not been reported as ended. */
  replying: boolean;
}

const QUESTION = /^(?:Question \d+\/\d+\b|(?:>\s*)?(?:\d+\.\s*)?Write-in\b)/;
const SELECTED_CHOICE = /^>\s*(?:\d+\.\s*)?(?:Yes|No)\b/;
const CHOICE = /^(?:\d+\.\s*)?(?:Yes|No)\b/;
const RULE = /^[─━]{8,}/;
const INPUT_ROW = /^>(?:$|\s(?!\s*(?:\d+\.\s*)?(?:Yes|No)\b))/;
const WORKING_FOOTER = /^esc to cancel(?: {2,}|$)/;
const READY_FOOTER = /^\? for shortcuts/;

/**
 * A dialog takes the place of the input box, so the same words with an input box
 * or its hint below them are part of the conversation.
 */
function inputBoxBelow(rows: readonly string[], from: number): boolean {
  return rows.some((row, index) => index > from
    && (READY_FOOTER.test(row) || (INPUT_ROW.test(row) && RULE.test(rows[index - 1]))));
}

export function readGeminiScreen(lines: readonly string[]): GeminiScreen | null {
  const rows = lines.map((line) => line.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "")).filter(Boolean);
  const asks = (test: (row: string, index: number) => boolean): boolean =>
    rows.some((row, index) => test(row, index) && !inputBoxBelow(rows, index));
  if (asks((row) => QUESTION.test(row))) return "input";
  if (asks((row, index) => SELECTED_CHOICE.test(row)
    && rows.slice(Math.max(0, index - 4), index + 5).some((other) => CHOICE.test(other)))) return "approval";
  const footer = rows[rows.length - 1] ?? "";
  if (WORKING_FOOTER.test(footer)) return "working";
  return READY_FOOTER.test(footer) ? "ready" : null;
}

/** `screen` is `null` when the rows say nothing either way: what was told stays. */
export function stepGeminiScreen(
  turn: GeminiTurn, screen: GeminiScreen | "unreadable" | null,
): { turn: GeminiTurn; report: GeminiReport | null } {
  const tell = (report: GeminiReport, told: GeminiTurn["told"], replying: boolean) =>
    ({ turn: { told, replying }, report });
  if (screen === null || (screen !== "ready" && screen === turn.told)) return { turn, report: null };
  if (screen === "working") return tell("none", "working", true);
  if (screen !== "ready") return tell(screen, screen, turn.replying);
  // A dialog that was answered before any reply (folder trust) ends no turn.
  if (turn.replying) return tell("done", "done", false);
  return turn.told === "approval" || turn.told === "input" || turn.told === "unreadable"
    ? tell("none", "none", false)
    : { turn, report: null };
}

const turns = new Map<string, GeminiTurn>();

function send(sessionId: string, attention: "approval" | "input" | "done" | "none", complete: boolean): void {
  void emit("mycmux:session-state-evidence", {
    session_id: sessionId,
    attention,
    attention_id: null,
    detail: null,
    observed_at: Date.now(),
    complete,
  }).catch(() => turns.delete(sessionId));
}

export function forgetGeminiScreen(sessionId: string): void {
  // The backend keeps "unreadable" until a complete reading; a tab that left Gemini gets no other one.
  if (turns.get(sessionId)?.told === "unreadable") send(sessionId, "none", true);
  turns.delete(sessionId);
}

/** Reads one screen of a Gemini tab and tells the backend what changed. `null` = the rows could not be read. */
export function observeGeminiScreen(sessionId: string, lines: readonly string[] | null): GeminiReport | null {
  const { turn, report } = stepGeminiScreen(
    turns.get(sessionId) ?? { told: null, replying: false },
    lines === null ? "unreadable" : readGeminiScreen(lines),
  );
  turns.set(sessionId, turn);
  if (report === null) return null;
  send(sessionId, report === "unreadable" ? "none" : report, report !== "unreadable");
  return report;
}

function isGeminiTab(sessionId: string): boolean {
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === sessionId);
      if (!tab) continue;
      const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
      const kind = resolveAgentConversationKind(
        volatileMetadata[sessionId],
        metadata[sessionId]?.agentKind,
        resolveDisplayAgentKind(tab.agentKind, tab.commandArgv, tab.launchEnv?.MYCMUX_LAUNCH_TARGET) ?? undefined,
      );
      return kind === "agy" || kind === "antigravity";
    }
  }
  return false;
}

export interface UndrawnGeminiDeps {
  /** Whether a mounted terminal is reading the current output, so its own scan sees it. */
  isDrawn?: (sessionId: string) => boolean;
  readTail: (sessionId: string) => Promise<string[]>;
  observe: (sessionId: string, lines: string[] | null) => void;
}

/** A tab no terminal draws is read from the backend's copy, only when its output grew. */
export function watchUndrawnGeminiTabs({ isDrawn = isTerminalParsingCurrentOutput, readTail, observe }: UndrawnGeminiDeps): () => void {
  const read = new Map<string, number>();
  const reading = new Set<string>();
  return usePaneMetadataStore.subscribe((state, previous) => {
    if (state.volatileMetadata === previous.volatileMetadata) return;
    for (const [sessionId, live] of Object.entries(state.volatileMetadata)) {
      const at = live.backendLastOutputAt;
      if (at === undefined || at <= (read.get(sessionId) ?? 0) || reading.has(sessionId)) continue;
      if (!isGeminiTab(sessionId) || isDrawn(sessionId)) continue;
      read.set(sessionId, at);
      reading.add(sessionId);
      void readTail(sessionId)
        .then((lines) => observe(sessionId, lines), () => observe(sessionId, null))
        .finally(() => reading.delete(sessionId));
    }
  });
}
