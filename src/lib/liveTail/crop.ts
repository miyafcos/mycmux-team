export interface LiveTailTool {
  description: string | null;
  elapsedSec: number | null;
  commandRow: string | null;
  outputLines: number | null;
}

export interface LiveTailCrop {
  readable: boolean;
  state: "working" | "done" | "error" | "unreadable" | "unknown";
  rows: string[];
  marker: string | null;
  elapsedSec: number | null;
  tokens: number | null;
  tool: LiveTailTool | null;
  doneAt: string | null;
  doneElapsedSec: number | null;
  doneDay: string | null;
  shells: number;
  error: string | null;
  reason?: "empty_screen" | "marker_missing" | "malformed_spinner" | "read_failed";
}

const GLYPHS = "\u00b7\u2722\u2733\u2736\u273b\u273d*";
const DURATION = /(?:\d+h\s*)?(?:\d+m\s*)?\d+s/;
const CLAUDE_SPINNER = new RegExp(`^[${GLYPHS}]\\s+[^\\s\u2026]+\u2026(?:\\s+\\((.*)\\))?\\s*$`);
const CLAUDE_DONE = new RegExp(`^[${GLYPHS}]\\s+\\S+ for ((?:\\d+h\\s*)?(?:\\d+m\\s*)?(?:\\d+s)?)\\s+\u00b7\\s+done\\s+(\\d{1,2}:\\d{2})(?:\\s+\\(([^)]*)\\))?(?:\\s+\u00b7\\s+(\\d+)\\s+shells?\\s+still running)?`);
const TOOL_HEAD = /^(?:\u25cf\s+)?(.+?)\s+\u00b7\s+((?:\d+h\s*)?(?:\d+m\s*)?\d+s)\s*$/;
const TOOL_TAIL = /\(((?:\d+h\s*)?(?:\d+m\s*)?\d+s)(?:\s+\u00b7\s+(\d+)\s+lines?)?\)\s*$/;
const COMMAND = /^\u23bf\s+\$\s/;
const CLAUDE_EVENT = /^\u25cf\s+\S/;
const BG_HINT = /^(?:\(ctrl\+b to run in background\)|\u2026 \+\d+ lines.*)\s*$/;
const SEPARATOR = /^[\u2500\u2501]{8,}\s*$/;
const ABOVE_BOX_NOISE = /^(?:\u23bf\s+Tip:|new task\?|\u203b recap:)/;
const CODEX_SPINNER = /^\u2022\s+Working\s+\(([^\u2022)]+?)\s+\u2022\s+esc to interrupt\)(.*)$/;
const CODEX_DONE = /^Worked for (.+?)\s+\u2022\s+(.+?)\s*$/;
const CODEX_EVENT = /^\u2022\s+(?!Working\s\()\S/;
const COLLAPSED = /^\+ (?:\d+ lines? \(ctrl\+t to expand\)|Show details)\s*$/;
const API_ERROR = /API Error: (\d{3})(?:\s+(\w+))?/;
// Grok ends its status row with the turn's clock and a stop button.
const GROK_SPINNER = /^[/|\\\u2800-\u28ff-]\s+\S.*\s\[stop\]$/;
const GROK_ELAPSED = /\s((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)(?:\s+\u2193\s*[\d.]+[km]?)?\s+\[stop\]$/;
const GROK_DONE = /^Worked for (\d[\d.hms\s]*[hms])$/;
const GROK_HOOK_NOISE = /^\u2666 .*\bhooks?\b.* failed, ignored:/;
const GROK_HEADER = /\u2502 \[Dashboard\]\s*$/;
const AGY_SPINNER = /^[\u2800-\u28ff]\s+\S/;
const AGY_ELAPSED = /(?:\.\.\.|\u2026)\s*((?:\d+h\s*)?(?:\d+m\s*)?\d+s)$/;
const AGY_EVENT = /^[\u25cf\u25cb\u25b8]\s+\S/;
const CODEX_CHROME = [
  /^\d+\s*(?:Ready|Working|Waiting|Thinking|Starting)?\s*$/,
  /^[\u203a\u00bb]\s/,
  /^(?:Context \d+% used|\d+% used|GPT-|gpt-)/,
  /^\u2514 Tip:/,
  /^\u2022 You have \d+ usage limit reset/,
  /^\u2022 Hook failed\s*$/,
  /^\u2514 hook timed out/,
];

export function durationSeconds(text: string | null | undefined): number | null {
  if (!text) return null;
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)([hms])/g)];
  return parts.length ? Math.floor(parts.reduce((sum, part) => sum + Number(part[1]) * ({ h: 3600, m: 60, s: 1 }[part[2]] ?? 0), 0)) : null;
}

function base(): LiveTailCrop {
  return { readable: true, state: "working", rows: [], marker: null, elapsedSec: null, tokens: null, tool: null, doneAt: null, doneElapsedSec: null, doneDay: null, shells: 0, error: null };
}

export function unreadableLiveTail(reason: LiveTailCrop["reason"] = "read_failed", rows: string[] = []): LiveTailCrop {
  return { ...base(), readable: false, state: "unreadable", rows: rows.slice(-3), reason };
}

function trimBlankTail(rows: readonly string[]): string[] {
  let end = rows.length;
  while (end && !rows[end - 1].trim()) end -= 1;
  return rows.slice(0, end);
}

function claudeBody(rows: string[]): string[] {
  const separators = rows.flatMap((row, i) => SEPARATOR.test(row.trim()) && i >= rows.length - 12 ? [i] : []);
  const boundary = separators[separators.length >= 2 ? separators.length - 2 : separators.length - 1];
  const body = rows.slice(0, boundary ?? rows.length);
  let end = body.length;
  for (let i = body.length - 1; i >= Math.max(0, body.length - 5); i -= 1) {
    if (ABOVE_BOX_NOISE.test(body[i].trim())) end = i;
  }
  return body.slice(0, end);
}

function codexBody(rows: string[]): string[] {
  // The composer sits between two rules; from the upper one down is draft and hints.
  const rules = rows.flatMap((row, i) => SEPARATOR.test(row.trim()) ? [i] : []);
  const upper = rules[rules.length - 2];
  let end = upper !== undefined && /^(?:[\u203a\u00bb]|! )/.test(rows[upper + 1]?.trim() ?? "") ? upper : rows.length;
  while (end && (!rows[end - 1].trim() || CODEX_CHROME.some((pattern) => pattern.test(rows[end - 1].trim())))) end -= 1;
  return rows.slice(0, end);
}

function grokBody(rows: string[]): string[] {
  let end = rows.length;
  for (let i = rows.length - 2; i >= Math.max(0, rows.length - 24); i -= 1) {
    if (/^\s*\u250c\u2500/.test(rows[i]) && /^\s*\u2502\s*>/.test(rows[i + 1])) { end = i; break; }
  }
  // The data sharing offer stays between the transcript and the input box.
  for (let i = end - 1; i >= Math.max(0, end - 6); i -= 1) {
    if (rows[i].trim().startsWith("Help improve Grok")) { end = i; break; }
  }
  return rows.slice(0, end).filter((r) => !GROK_HOOK_NOISE.test(r.trim()) && !GROK_HEADER.test(r));
}

function agyBody(rows: string[]): string[] {
  const rules = rows.flatMap((row, i) => SEPARATOR.test(row.trim()) ? [i] : []);
  const [upper, lower] = rules.slice(-2);
  const body = lower !== undefined && lower >= rows.length - 4 && /^>(?:\s|$)/.test(rows[upper + 1] ?? "")
    ? rows.slice(0, upper) : rows;
  // Rules between turns carry no text.
  return body.filter((r) => !SEPARATOR.test(r.trim()));
}

function bodyRows(rows: string[], agentKind: string | null): string[] {
  if (agentKind === "claude" || agentKind === "claude-codex") return claudeBody(rows);
  if (agentKind === "codex") return codexBody(rows);
  if (agentKind === "grok") return grokBody(rows);
  if (agentKind === "antigravity" || agentKind === "agy") return agyBody(rows);
  return rows;
}

/** A screen with no status marker: its last rows, with no claim about the turn. */
function unmarked(body: string[]): LiveTailCrop {
  return { ...base(), state: "unknown", readable: body.length > 0, rows: body.filter((r) => r.trim()).slice(-3) };
}

function errorAbove(rows: string[]): { error: string; row: string } | null {
  for (const row of rows.slice(-4)) {
    const match = API_ERROR.exec(row);
    if (match) return { error: `API Error ${match[1]}${match[2] ? " " + match[2] : ""}`, row };
  }
  return null;
}

function completed(marker: string, above: string[], at: string | null, day: string | null, shells: number, elapsed: string): LiveTailCrop {
  const error = errorAbove(above);
  return { ...base(), state: error ? "error" : "done", marker, doneAt: at, doneElapsedSec: error ? null : durationSeconds(elapsed), doneDay: day, shells,
    error: error?.error ?? null, rows: [...(error ? [error.row] : above.slice(-1)), marker] };
}

function cropClaude(rows: string[]): LiveTailCrop {
  const body = claudeBody(rows);
  if (!body.length) return unreadableLiveTail("empty_screen");
  // Inspect the newest marker first so an older working row cannot outrank a
  // completed turn on the same screen.
  for (let i = body.length - 1; i >= Math.max(0, body.length - 8); i -= 1) {
    const line = body[i].trim();
    const done = CLAUDE_DONE.exec(line);
    if (done && i >= body.length - 6) {
      return completed(body[i], body.slice(0, i).filter((r) => r.trim()), done[2], done[3] ?? null, Number(done[4] ?? 0), done[1]);
    }
    const spinner = CLAUDE_SPINNER.exec(line);
    if (!spinner) continue;
    const inner = spinner[1] ?? "";
    const tokens = /\u2193\s*([\d.]+)(k|m)?\s*tokens/.exec(inner);
    const result = { ...base(), marker: body[i], elapsedSec: durationSeconds(DURATION.exec(inner)?.[0]),
      tokens: tokens ? Number(tokens[1]) * (tokens[2] === "k" ? 1_000 : tokens[2] === "m" ? 1_000_000 : 1) : null };
    const above = body.slice(0, i).filter((r) => r.trim() && !BG_HINT.test(r.trim()));
    let head = -1;
    for (let j = above.length - 1; j >= Math.max(0, above.length - 8); j -= 1) {
      if (COMMAND.test(above[j].trim()) && j > 0 && TOOL_HEAD.test(above[j - 1].trim())) { head = j - 1; break; }
    }
    if (head < 0) {
      for (let j = above.length - 1; j >= Math.max(0, above.length - 8); j -= 1) {
        if (CLAUDE_EVENT.test(above[j].trim())) { head = j; break; }
      }
    }
    if (head >= 0) {
      result.rows.push(above[head]);
      const th = TOOL_HEAD.exec(above[head].trim());
      const cmd = above.findIndex((r, j) => j > head && COMMAND.test(r.trim()));
      if (th || cmd >= 0) {
        const tail = above.slice(head).map((r) => TOOL_TAIL.exec(r.trim())).find((m) => m !== null);
        result.tool = { description: th?.[1] ?? null, elapsedSec: durationSeconds(th?.[2] ?? tail?.[1]),
          commandRow: cmd >= 0 ? above[cmd] : null, outputLines: tail?.[2] === undefined ? null : Number(tail[2]) };
        if (cmd >= 0) result.rows.push(above[cmd]);
      } else if (head + 1 < above.length) result.rows.push(above[head + 1]);
    } else result.rows.push(...above.slice(-2));
    result.rows.push(body[i]);
    return result;
  }
  return unreadableLiveTail("marker_missing", body.filter((r) => r.trim()).slice(-2));
}

function cropCodex(rows: string[]): LiveTailCrop {
  const body = codexBody(rows);
  if (!body.length) return unreadableLiveTail("empty_screen");
  for (let i = body.length - 1; i >= Math.max(0, body.length - 6); i -= 1) {
    const line = body[i].trim();
    const done = CODEX_DONE.exec(line);
    if (done) {
      const above = body.slice(0, i).filter((r) => r.trim() && !COLLAPSED.test(r.trim()) && !CODEX_CHROME.some((p) => p.test(r.trim())));
      return completed(body[i], above, done[2], /^(.+?) at \d{1,2}:\d{2}$/.exec(done[2])?.[1] ?? null, 0, done[1]);
    }
    const spinner = CODEX_SPINNER.exec(line);
    if (!spinner) {
      if (/esc to interrupt\)/.test(line)) return unreadableLiveTail("malformed_spinner", [body[i]]);
      continue;
    }
    const result = { ...base(), marker: body[i], elapsedSec: durationSeconds(spinner[1]),
      shells: Number(/(\d+) background terminals? running/.exec(spinner[2])?.[1] ?? 0) };
    const above = body.slice(0, i).filter((r) => r.trim() && !COLLAPSED.test(r.trim()));
    let event = -1;
    for (let j = above.length - 1; j >= Math.max(0, above.length - 11); j -= 1) {
      if (CODEX_EVENT.test(above[j].trim())) { event = j; break; }
    }
    if (event >= 0) {
      result.rows.push(above[event]);
      if (event + 1 < above.length && /^\u2514\s/.test(above[event + 1].trim())) result.rows.push(above[event + 1]);
    } else result.rows.push(...above.slice(-1));
    result.rows.push(body[i]);
    return result;
  }
  return unreadableLiveTail("marker_missing", body.filter((r) => r.trim()).slice(-2));
}

function cropGrok(rows: string[]): LiveTailCrop {
  const body = grokBody(rows).filter((r) => r.trim() && r.trim() !== "\u2502");
  for (let i = body.length - 1, seen = 0; i >= 0 && seen < 6; i -= 1) {
    const line = body[i].trim();
    // Boxed notes such as the recap are drawn below the completion row.
    if (line.startsWith("\u2502")) continue;
    seen += 1;
    // A prompt below the last marker starts a newer turn.
    if (/^>\s/.test(line)) break;
    const done = GROK_DONE.exec(line);
    if (done) return completed(body[i], body.slice(0, i), null, null, 0, done[1]);
    if (!GROK_SPINNER.test(line)) continue;
    return { ...base(), marker: body[i], elapsedSec: durationSeconds(GROK_ELAPSED.exec(line)?.[1]), rows: body.slice(Math.max(0, i - 1), i + 1) };
  }
  return unmarked(body);
}

function cropAgy(rows: string[]): LiveTailCrop {
  const body = agyBody(rows).filter((r) => r.trim());
  for (let i = body.length - 1; i >= Math.max(0, body.length - 3); i -= 1) {
    const line = body[i].trim();
    if (!AGY_SPINNER.test(line)) continue;
    const above = body.slice(0, i);
    // A tool row above the latest prompt belongs to an earlier turn.
    const turn = above.slice(above.map((r) => /^>\s/.test(r.trim())).lastIndexOf(true) + 1);
    const event = turn.slice(-8).reverse().find((r) => AGY_EVENT.test(r.trim())) ?? above[above.length - 1];
    return { ...base(), marker: body[i], elapsedSec: durationSeconds(AGY_ELAPSED.exec(line)?.[1]),
      rows: event === undefined ? [body[i]] : [event, body[i]] };
  }
  // agy draws no completion row, so an idle screen never claims "done".
  return unmarked(body);
}

/** Select existing rows verbatim; only parsed evidence is normalized. */
export function cropLiveTail(rawRows: readonly string[], agentKind: string | null): LiveTailCrop {
  const rows = trimBlankTail(rawRows);
  if (agentKind === "claude" || agentKind === "claude-codex") return cropClaude(rows);
  if (agentKind === "codex") return cropCodex(rows);
  if (agentKind === "grok") return cropGrok(rows);
  if (agentKind === "antigravity" || agentKind === "agy") return cropAgy(rows);
  return unmarked(rows);
}

/** Reuse the parser's completion markers without changing its selected rows. */
export function isLiveTailDoneRow(row: string, agentKind: string | null): boolean {
  const pattern = agentKind === "claude" || agentKind === "claude-codex" ? CLAUDE_DONE
    : agentKind === "codex" ? CODEX_DONE : agentKind === "grok" ? GROK_DONE : null;
  return pattern?.test(row.trim()) ?? false;
}

/** Return existing body rows without terminal input boxes or footer hints. */
export function liveTailBodyRows(rawRows: readonly string[], agentKind: string | null, max: number): string[] {
  const limit = Math.floor(max);
  if (!(limit > 0)) return [];
  const body = bodyRows(trimBlankTail(rawRows), agentKind);
  return body.filter(row => row.trim()).slice(-limit);
}

/** A successful screen read need not contain an agent's running/done marker.
 * Resumed answers and changed TUI formats still have useful verbatim text. */
export function cropLiveTailScreen(rawRows: readonly string[], agentKind: string | null): LiveTailCrop {
  const crop = cropLiveTail(rawRows, agentKind);
  if (crop.readable) return crop;
  const body = bodyRows(trimBlankTail(rawRows), agentKind);
  return { ...base(), state: "unknown", rows: body.filter(row => row.trim()).slice(-3) };
}
