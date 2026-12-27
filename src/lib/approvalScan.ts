import { findComposer } from "./workingIndicators";

// Approval-prompt detection patterns. Pattern index is used as the
// notification key so the same approval fires only once per occurrence.
export const APPROVAL_PATTERNS: readonly RegExp[] = [
  /\ballow\b.*\?.*\(y\/n\)/i, // Claude Code tool approval.
  /do you want to (proceed|continue|make this edit|run)\b/i, // Direct action confirmation.
  /would you like to (proceed|continue)\b/i, // Plan or continuation confirmation.
  /would you like to run the following command\?/i, // Codex command approval.
  /^\s*(?:\u2502\s*)?ask user question(?:\s*\u2502)?\s*$/i, // AskUserQuestion box title.
  /hook \w+ requires confirmation/i, // Hook confirmation prompt.
  // Anchored at line start so prose that merely mentions the phrase cannot
  // match; the leading class absorbs box-drawing borders without naming them.
  /^[^A-Za-z]*type your (answer|response)\b/i, // Open answer prompt.
  /shift\s*\+\s*tab to approve/i, // Plan approval footer.
  /^\s*(?:[\u276F\u203A\u25B6>]\s*)?\d+\.\s*(?:yes|no)\b/i, // Explicit yes/no choice.
  /\(y\/n\)\s*[?:]?\s*$/i, // Trailing interactive y/n prompt.
  /\[y\/N\]\s*$/, // Shell-style default-no prompt.
  // Folder trust. Grok: "Do you trust the contents of this directory?"; agy: the
  // same about "this project", or "Trust this folder?"; Codex 0.177.4: the latter.
  /^\s*(?:\u2502\s*)?(?:do you trust the contents of this (?:directory|project)|trust this folder)\?/i,
  // Codex: what an MCP server asks (a narrow terminal cuts the row off), a restricted folder,
  // and any other approval.
  /^\s*field \d+\/\d+(?: \(\d+(?: [a-z ]*\)?)?)?\s*$/i,
  /^\s*(?:[\u276F\u203A\u25B6>]\s*)?\d+\.\s*open (?:restricted|existing task)\b/i,
  /^\s*press enter to confirm or esc to cancel\b/i,
  // The keys below what an MCP server asks, and its request to do something in the browser.
  /^\s*(?:\S+ ){1,3}to submit(?: all| answer)?(?: \|.*)? \| esc to cancel\s*$/i,
  /^\s*(?:[\u276F\u203A\u25B6>]\s*)?\d+\.\s*(?:open (?:link|sign-in url)|i (?:finished|already signed in))\s*$/i,
] as const;

// Below this width a CLI breaks one question over several rows.
export const NARROW_COLS = 60;

// Include the unnumbered folder choices and the footer of a clipped dialog.
export function isChoiceRow(line: string): boolean {
  return /^(?:[\u2502\u2503|]\s*)?[\u276f\u203a\u25b6>]\s*(?:\d+\.(?:\s|$)|(?:yes|no)(?:,|$))/i.test(line)
    || /^(?:press )?enter to (?:select|confirm)\b/i.test(line);
}

// The shell, or the command that starts the next CLI.
const SHELL_ROWS: readonly RegExp[] = [
  /^[$\u279c](?:\s|$)/,
  /^PS [^>]*>(?:\s|$)/,
  /^[a-z]:\\[^>]*>/i,
  /^\S+@\S+[^$#%>]*[$#%>](?:\s|$)/,
  /[$#%>\u276f\u279c\u03bb]\s(?:.*\s)?(?:claude|claude-codex|codex|grok)(?:\.cmd|\.exe)?(?:\s|$)/,
  /^Claude Code didn't start because\b/,
];
const BARE_SHELL_ROW = /^(?:.*\s)?[$#%>\u276f\u279c\u03bb]$/;

// A CLI that ends while it asks leaves the prompt on the screen. How many rows from the
// top belong to it: down to the shell below a choice.
export function finishedRows(lines: readonly string[]): number {
  const rows = lines.map(line => line.trim());
  const choice = rows.findIndex(isChoiceRow);
  if (choice < 0) return 0;
  let last = rows.length - 1;
  while (!rows[last]) last--;
  for (let i = last; i > choice; i--) {
    if (isChoiceRow(rows[i]) || /^\d+\.\s/.test(rows[i])) continue;
    if (SHELL_ROWS.some(pattern => pattern.test(rows[i])) || (i === last && BARE_SHELL_ROW.test(rows[i]))) return i + 1;
  }
  return 0;
}

const PROMPT = /^[\u276f\u203a\u00bb](?:\s|$)/;
const RULE = /^[\u2500\u2501]{3,}/;

// What Codex writes under its editor: hints, modes, the goal, the model and the context.
const CODEX_HINTS: readonly RegExp[] = [
  /^(?:\u2190 for agents|\? for shortcuts|tab to queue(?: message)?|paste pending\b.*|esc (?:twice )?to interrupt)$/i,
  /^(?:insert|normal|replace|shell mode|plan mode(?: \(.*\))?|ide(?: context)?)$/i,
  /^(?:pursuing goal|goal (?:paused|stalled|hit|unmet|achieved|abandoned))\b|^(?:\u221e|persistent \()/i,
  /^(?:context \d+% used|\d+% context left|\u26a0 \d+ warnings?|gpt-[\w.-]+(?:\s.*)?)$/i,
];
// It also says for a moment what a key did or would do.
const CODEX_NOTICE = /^(?:esc (?:esc|again) to edit|\S+(?: \+ \S+)? again to quit|copied selection|try pasting|find:|browsing)\b|^\? \/ esc close$/i;

const footerParts = (row: string) => row.split(/\s+[\u00b7|]\s+|\s{2,}/);

// A menu or a question takes the place of the editor and of these rows. A draft can hold the same words.
function isMenuFooter(row: string): boolean {
  return !PROMPT.test(row) && footerParts(row).some(part => /^(?:press )?enter\b|^esc (?:back|close|skip|dismiss)\b|\bto (?:navigate|submit)\b/i.test(part));
}

function isCodexFooter(row: string): boolean {
  return CODEX_NOTICE.test(row)
    || (!isMenuFooter(row) && footerParts(row).some(part => CODEX_HINTS.some(hint => hint.test(part))));
}

// A transcript or a diff takes the whole screen of Codex, also while it asks something.
export function coversPrompt(lines: readonly string[]): boolean {
  const [keys = "", close = ""] = lines.filter(line => line.trim()).slice(-2);
  return [keys, close].some(line => /^\s*q (?:close|to quit)\b/i.test(line))
    // The user can choose another key to close it.
    || (/\bto scroll\b/i.test(keys) && /^\s*\S.* close\b/i.test(close));
}

// Codex: a question the reply does not wait for, opened in place of the editor. What is typed
// goes into its answer, and a number picks one.
export function opensCodexQuestion(lines: readonly string[]): boolean {
  const keys = lines.map(line => line.trim()).filter(Boolean).slice(-3).join("  ");
  return /\S skip\s{2,}(?:option \d+\/\d+\s{2,})?\S.* (?:main prompt|prev question)(?:\s{2,}\S.* (?:next question|queued messages))?$/i.test(keys);
}

// Only the editor sits between two rules, whatever a longer draft in it reads like.
// (findComposer knows the box with a single row.)
function hasRuledDraft(rows: readonly string[]): boolean {
  for (let i = rows.length - 2; i > 0; i--) {
    if (!PROMPT.test(rows[i]) || !RULE.test(rows[i - 1])) continue;
    const below = rows.slice(i + 1);
    const end = below.findIndex(line => RULE.test(line));
    return end >= 0 && !below.slice(end + 1).some(isChoiceRow);
  }
  return false;
}

// A menu uses the same cursor glyph as the editor. Look at the bottom prompt,
// since the transcript above it can still contain the entire previous menu.
export function hasPromptComposer(lines: readonly string[]): boolean {
  const rows = lines.map(line => line.trim()).filter(Boolean);
  const box = findComposer(rows);
  if (box?.ready && !rows.slice(box.start + 3).some(isChoiceRow)) return true;
  if (hasRuledDraft(rows)) return true;
  // The bottom row vouches for a draft without rules, even "\u203a yes" or a long one.
  if (isCodexFooter(rows[rows.length - 1] ?? "") && !isMenuFooter(rows[rows.length - 2] ?? "")) return true;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (isChoiceRow(row)) return false;
    if (!PROMPT.test(row)) continue;
    const footer = rows.slice(i + 1);
    if (footer.some(line => /^(?:-- (?:INSERT|NORMAL) --|\? for shortcuts\b)/i.test(line))) return true;
    return /^[\u203a\u00bb]/.test(row) && footer.every(isCodexFooter);
  }
  return false;
}

// Scan lines for an approval pattern. Returns a 1-based pattern index or 0.
export function scanForApproval(lines: string[], cols = Infinity, wrapped: readonly boolean[] = []): number {
  return findApprovalMatch(lines, cols, wrapped)?.patternId ?? 0;
}

// The matched words survive unrelated redraws. Keep them local to the terminal.
export function findApprovalMatch(lines: readonly string[], cols: number, wrapped: readonly boolean[], newestFirst = false) {
  // The record tells of that question, so its choices are not an approval too.
  if (opensCodexQuestion(lines)) return null;
  const from = finishedRows(lines);
  return matchRows(from ? lines.slice(from) : lines, cols, from ? wrapped.slice(from) : wrapped, newestFirst);
}

function matchRows(lines: readonly string[], cols: number, wrapped: readonly boolean[], newestFirst: boolean) {
  const index = (offset: number) => newestFirst ? lines.length - 1 - offset : offset;
  for (let offset = 0; offset < lines.length; offset++) {
    const text = lines[index(offset)];
    const patternId = scanRow(text);
    if (patternId) return { patternId, text };
  }
  // Grok clips the end of the folder question but keeps both shortcut keys.
  const choice = lines.findIndex((line, i) => /^\s*Yes, proceed\s+y\s*$/.test(line)
    && /^\s*No, quit\s+n\s*$/.test(lines[i + 1] ?? ""));
  if (choice >= 0 && lines.some((line) => /^\s*Grok Build\b/.test(line))) {
    return { patternId: 12, text: lines[choice] };
  }
  if (cols >= NARROW_COLS) return null;
  for (let offset = 0; offset < lines.length; offset++) {
    const at = index(offset);
    let joined = lines[at];
    if (!joined.trim()) continue;
    let sameLine = true;
    for (let next = at + 1; next < at + 4 && next < lines.length; next++) {
      if (!lines[next].trim()) break;
      sameLine &&= wrapped[next] === true;
      joined += " " + lines[next];
      const found = scanRow(joined);
      // A lone list number and a new row starting with "No" are not a choice.
      if (found && (found !== 9 || sameLine)) return { patternId: found, text: joined };
    }
  }
  return null;
}

function scanRow(line: string): number {
  return APPROVAL_PATTERNS.findIndex(pattern => pattern.test(line)) + 1;
}

export function findApprovalPromptDetail(
  lines: string[],
  matchedPatternId: number,
): string | null {
  if (matchedPatternId <= 0) return null;
  for (const line of lines) {
    if (scanForApproval([line]) !== matchedPatternId) continue;
    const detail = line.replace(/[\r\n]+/g, " ").trim();
    return detail || null;
  }
  return null;
}

export function resolveWaitingTransition(
  prev: { waiting: boolean; absentStreak: number },
  matchedPatternId: number,
): { waiting: boolean; absentStreak: number; clear: boolean } {
  if (matchedPatternId > 0) {
    return { waiting: true, absentStreak: 0, clear: false };
  }

  const absentStreak = prev.absentStreak + 1;
  const clear = prev.waiting && absentStreak >= 2;
  return {
    waiting: prev.waiting && !clear,
    absentStreak,
    clear,
  };
}
