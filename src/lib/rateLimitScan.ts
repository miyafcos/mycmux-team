import { normalizeDisplayAgentKind } from "./agentDisplayKind";

export type RateLimitScan =
  | { kind: "none" }
  | { kind: "near-limit"; evidence: string; resetsAt?: number }
  | { kind: "limit-reached"; evidence: string; resetsAt?: number };

const ANSI_ESCAPE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\)|[@-_])/g;
/** The CLIs whose screens are read. A shell's log saying "limit" stops nothing. */
const SCANNED_CLIS: ReadonlySet<string> = new Set(["claude", "codex", "claude-codex", "grok", "antigravity"]);
// A CLI draws its own notice from the start of a row, bare or behind its result
// or error mark. The same words further along a row, or indented as quoted
// output and wrapped prose are, are not a stop.
const notice = (body: string): RegExp => new RegExp(`^(?: ?|\\s*[⎿■⚠]\\s*)${body}`, "i");
// The words must end there or lead into the reset time, not into a sentence.
const NOTICE_END = String.raw`(?=$|\s*[.!|∙·•]|\s+resets\b)`;
const LIMIT_REACHED_PATTERNS: readonly RegExp[] = [
  notice(`(?:claude(?: ai)? )?usage limit reached${NOTICE_END}`),
  notice(`(?:5[ -]?hour|weekly) limit reached${NOTICE_END}`),
];
const NEAR_LIMIT_PATTERNS: readonly RegExp[] = [
  notice(String.raw`approaching rate limits?\b`),
  notice(String.raw`approaching (?:your )?(?:usage|5[ -]?hour) limit\b`),
];

function normalizeTail(tail: string): string {
  return tail.replace(ANSI_ESCAPE, "").replace(/\r\n?/g, "\n");
}

function matchingEvidence(text: string, patterns: readonly RegExp[]): string | null {
  return text.split("\n").find((line) => patterns.some((pattern) => pattern.test(line))) ?? null;
}

/** `tail` keeps each row's indentation; `cli` is the agent running in the terminal. */
export function scanRateLimit(tail: string, cli: string | null | undefined): RateLimitScan {
  const kind = normalizeDisplayAgentKind(cli);
  if (!kind || !SCANNED_CLIS.has(kind)) return { kind: "none" };
  const text = normalizeTail(tail);
  const reached = matchingEvidence(text, LIMIT_REACHED_PATTERNS);
  if (reached) return { kind: "limit-reached", evidence: reached.trim() };
  const near = matchingEvidence(text, NEAR_LIMIT_PATTERNS);
  if (near) return { kind: "near-limit", evidence: near.trim() };
  return { kind: "none" };
}
