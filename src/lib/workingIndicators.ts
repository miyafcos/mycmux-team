// What a terminal screen tells about work that is still running, and the input box that
// separates the transcript from what is being typed.

import { sessionDraft } from "./inputLineDraft";
import type { MessageSendGuard } from "./livebrief";

// Screen text that only a running turn draws.
export const WORKING_INDICATOR_PATTERNS: readonly RegExp[] = [
  /esc to interrupt/i,
  // Grok: "... 35s \u219343.9k [stop]" on its status row.
  /(?:\ds|\u2193\s*[\d.]+[km]?)\s+\[stop\]\s*$/i,
  // agy's footer. Lowercase with a wide gap, so Claude's "Esc to cancel \u00b7" dialogs do not match.
  /^esc to cancel {2,}\S/,
];

export interface PromptMatch {
  input: string;
}

// What an empty Codex 0.177.4 composer shows.
const CODEX_PLACEHOLDERS: ReadonlySet<string> = new Set(["Ask Codex to do anything", "Ask a follow-up question"]);

/** A narrow terminal cuts the words off at its edge. `width` is that of the row they are in. */
export function isCodexPlaceholder(text: string, width = Infinity): boolean {
  if (CODEX_PLACEHOLDERS.has(text)) return true;
  // Codex reserves two cells before the text and one after it. The reader trims a space at the cut.
  return text.length >= 3 && [...CODEX_PLACEHOLDERS].some(words => words.startsWith(text)
    && (text.length + 3 >= width || words.slice(0, width - 3).trimEnd() === text));
}

export function isClippedCodexPlaceholder(text: string, width?: number): boolean {
  // A shorter rule cannot be the edge of the row containing the marker and these words.
  return width !== undefined && text.length + 2 <= width
    && !CODEX_PLACEHOLDERS.has(text) && isCodexPlaceholder(text, width);
}

export type CodexDraftGuard = Pick<MessageSendGuard, "sessionId" | "inputRevision" | "lastEnterRevision" | "clearedInputRevision">;

// The renderer can miss input on reload, and the PTY can still be waiting for local keystrokes.
export function codexDraftConflict(guard: CodexDraftGuard, placeholder: boolean): boolean {
  const draft = sessionDraft(guard.sessionId);
  if (!draft.clean || draft.text || draft.pending || draft.inPaste) return true;
  if (!placeholder || guard.inputRevision === 0) return false;
  return guard.inputRevision == null || (guard.lastEnterRevision !== guard.inputRevision
    && guard.clearedInputRevision !== guard.inputRevision);
}

function codexInput(text: string, width?: number): string {
  const input = text.trim();
  return isCodexPlaceholder(input, width) ? "" : input;
}

export function matchPromptLine(line: string): PromptMatch | null {
  const claudeIndex = line.lastIndexOf("❯");
  if (claudeIndex >= 0) return { input: line.slice(claudeIndex + 1).trim() };
  const codex = line.match(/^\s*[›»](?:\s(.*))?$/);
  if (codex) return { input: codexInput(codex[1] ?? "") };
  const patterns = [
    /^\s*PS\s+[A-Za-z]:\\[^>\r\n]*>\s*(.*)$/i,
    /^\s*(?:[A-Za-z]:\\|\\\\)[^>\r\n]*>\s*(.*)$/,
    /^\s*(?:[\w.-]+@[\w.-]+(?::[^\r\n$#]{0,120})?|[~/.\\:\w-]{0,120})?[$#]\s*(.*)$/,
  ];
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (match) return { input: (match[1] ?? "").trim() };
  }
  return null;
}

export interface Composer {
  /** First row of the input area; everything from here down is not output. */
  start: number;
  /** The unsent draft, "" when the box is empty. */
  input: string;
  /** The same visible words could also have been typed by the user. */
  codexPlaceholder?: boolean;
  /** False when the box alone does not prove that the CLI waits for input. */
  ready: boolean;
}

const BOX_RULE = /^[─━]{8,}/;

/** Grok draws a framed box with its key hints as the last row. */
function findGrokComposer(rows: readonly string[]): Composer | null {
  const hints = rows[rows.length - 1] ?? "";
  if (!hints.includes("Ctrl+x:shortcuts") || !/^\s*└─.*┘\s*$/.test(rows[rows.length - 2] ?? "")) return null;
  let top = rows.length - 3;
  while (top >= 0 && /^\s*│.*│\s*$/.test(rows[top])) top -= 1;
  if (!/^\s*┌─.*┐\s*$/.test(rows[top] ?? "")) return null;
  const inner = rows.slice(top + 1, -2).map((row) => row.trim().slice(1, -1).trim());
  if (!inner[0]?.startsWith(">")) return null;
  const typed = [inner[0].slice(1), ...inner.slice(1)].join("").trim();
  // A suggestion is drawn inside an empty box; "Enter:send" appears once something was typed.
  const suggestion = hints.includes("accept suggestion") && !hints.includes("Enter:send");
  let start = top;
  for (let i = top - 1; i >= Math.max(0, top - 6); i -= 1) {
    if ((rows[i] ?? "").trim().startsWith("Help improve Grok")) start = i;
  }
  return { start, input: suggestion ? "" : typed, ready: !hints.includes("Ctrl+c:cancel") };
}

/** Claude, Codex and agy draw the prompt row between two rules, with hints below. */
function findRuledComposer(rows: readonly string[]): Composer | null {
  for (let i = rows.length - 2; i >= Math.max(1, rows.length - 6); i -= 1) {
    if (!BOX_RULE.test(rows[i - 1]) || !BOX_RULE.test(rows[i + 1])) continue;
    const footer = rows.slice(i + 2);
    const agy = rows[i].match(/^>(?:\s(.*))?$/);
    if (agy) {
      if (footer.length > 1) return null;
      return { start: i - 1, input: (agy[1] ?? "").trim(), ready: footer[0]?.startsWith("? for shortcuts") === true };
    }
    const agent = rows[i].match(/^([❯›»])(?:\s(.*))?$/);
    if (!agent) continue;
    // A shell prompt below means the agent has left and this box is old output.
    if (footer.length > 4 || footer.some((row) => matchPromptLine(row) !== null)) return null;
    const text = (agent[2] ?? "").trim();
    const input = agent[1] === "❯" ? text : codexInput(text, rows[i - 1].trimEnd().length);
    return { start: i - 1, input, ready: true, ...(input !== text ? { codexPlaceholder: true } : {}) };
  }
  return null;
}

export function findComposer(tail: readonly string[]): Composer | null {
  let end = tail.length;
  while (end > 0 && !(tail[end - 1] ?? "").trim()) end -= 1;
  const rows = tail.slice(0, end);
  return findGrokComposer(rows) ?? findRuledComposer(rows);
}

// The rows above the input box. findComposer reads a box with one typed row only; a longer
// draft still sits between two rules, and must not push the rows above it out of reach.
function aboveInput(tail: readonly string[]): readonly string[] {
  const composer = findComposer(tail);
  if (composer) return tail.slice(0, composer.start);
  let prompt = tail.length - 1;
  while (prompt > 0 && !/^[❯›»](\s|$)/.test(tail[prompt])) prompt -= 1;
  const framed = prompt > 0 && BOX_RULE.test(tail[prompt - 1]) && tail.slice(prompt + 1).some((row) => BOX_RULE.test(row));
  return framed ? tail.slice(0, prompt - 1) : tail;
}

// Codex's footer or working row: "... · 1 background terminal running · /ps to view".
const BACKGROUND_TERMINALS = /(?:^|·)\s*(\d+) background terminals? running\s*(?:·|…|$)/;

/** Commands Codex left running, as its screen names them; 0 when it names none. */
export function backgroundTerminalCount(tail: readonly string[]): number {
  // Only the rows just above the input box: an earlier reply may quote the same words.
  const rows = aboveInput(tail).filter((row) => row.trim()).slice(-4);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const found = BACKGROUND_TERMINALS.exec(rows[i].trim());
    if (found) return Number(found[1]);
  }
  return 0;
}

/** The turn is over, but the screen names commands the CLI left running: closing the tab would stop them. */
export function hasBackgroundCommands(tail: readonly string[]): boolean {
  const above = aboveInput(tail);
  // An earlier turn's row keeps the count it ended with, so only the latest one tells what runs now.
  let done = above.length - 1;
  while (done >= 0 && !/^\s*[·✢✳✶✻✽*]\s+\S.* for .*\d+s\b.* · done /.test(above[done])) done -= 1;
  if (done >= 0 && /· \d+ \S.* still running\b/.test(above.slice(done, done + 2).map((line) => line.trim()).join(" "))) return true;
  return backgroundTerminalCount(tail) > 0;
}

// Grok 1.0.116 names the work it left running on its own row above the input box
// ("◎  1 command still running"), or at the end of a "Worked for" row by the box.
// The status row's first symbol moves with time (○ ◎ ◉, or · ○ • with fewer symbols).
const GROK_STATUS_START = /^[○◎◉·•]\s+\d/;
const GROK_STATUS_RUNNING = /^([○◎◉·•]\s+\d+\s.*?\bstill running)(?:\s+·.*|\s{2}.*)?$/;
const GROK_MARKER_RUNNING = /^Worked for [^·]+·\s*\d+\s.*?\bstill running\b/;

/**
 * The row of a Grok screen that says work is still running, or null. The same words
 * anywhere else are transcript text: a status row has nothing but its own wrapped
 * words between it and the box.
 */
export function grokRunningLine(screen: readonly string[]): string | null {
  let end = screen.length;
  while (end > 0 && !(screen[end - 1] ?? "").trim()) end -= 1;
  const rows = screen.slice(0, end);
  const composer = findGrokComposer(rows);
  if (!composer) return null;
  const trimmed = (part: readonly string[]) => part.map((row) => row.trim()).filter(Boolean);
  const above = trimmed(rows.slice(0, composer.start));
  // An offer block ("Help improve Grok") may sit between the output and the box.
  const offer = trimmed(rows.slice(composer.start));
  const parts = [above, offer.slice(0, offer.findIndex((row) => row.startsWith("┌")))];
  const status = parts.flatMap((part) => {
    const starts = part.map((row) => GROK_STATUS_START.test(row));
    let start = starts.lastIndexOf(true);
    if (start < 0) return [];
    // A wrapped row can go on as "· 1 loop ...": it began just above, on a row still unfinished.
    if (part[start].startsWith("·")) {
      start = [start - 2, start - 1].find((i) => starts[i] && !part[i].includes("still running")) ?? start;
    }
    // The offer's own rows may follow the status row, so try the shortest join first.
    for (let length = 1; length <= 3; length += 1) {
      const match = part.slice(start, start + length).join(" ").match(GROK_STATUS_RUNNING);
      // One symbol for the reason text, whichever frame the screen was read on.
      if (match && (part !== above || start + length >= part.length)) return [match[1].replace(/^./, "◎")];
    }
    return [];
  })[0];
  const named = parts.map((part) => {
    const last = part[part.length - 1] ?? "";
    if (/^Worked for \d/.test(last)) return last.match(GROK_MARKER_RUNNING)?.[0];
    const previous = part[part.length - 2] ?? "";
    // Only an unfinished marker can wrap onto the row next to the input.
    if (!/^Worked for \d/.test(previous) || !previous.includes("·") || GROK_MARKER_RUNNING.test(previous)) return;
    return `${previous} ${last}`.match(GROK_MARKER_RUNNING)?.[0];
  }).find(Boolean);
  return (status ?? named)?.replace(/\s+/g, " ") ?? null;
}
