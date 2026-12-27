import { AGENT_DISPLAY_NAMES } from "../../lib/agentDisplayKind";
import type { ComposerAgentLabelKind } from "../../lib/composerSend";

export const COMPOSER_LINE_HEIGHT = 20;
export const COMPOSER_MAX_ROWS = 6;
export const CONVERSATION_MAX_ROWS = 9;
/** Used only where the stylesheet's own limits cannot be read. */
export const COMPOSER_MIN_HEIGHT = COMPOSER_LINE_HEIGHT + 4;
export const COMPOSER_MAX_HEIGHT = COMPOSER_LINE_HEIGHT * CONVERSATION_MAX_ROWS;
export const COMPOSER_PLACEHOLDER = "メッセージを入力";
export const CONVERSATION_PLACEHOLDER = {
  next: "続きを書く",
  first: "頼みたいことを書く",
  answer: "ほかの答えを書く",
  card: "上の質問に答えてください",
  terminal: "端末で答えてください",
} as const;
export const COMPOSER_NEWLINE_HINT = "Shift+Enter で改行";
export const COMPOSER_SEND_LABEL = "送る";
export const COMPOSER_STOP = {
  label: "止める",
  name: "作業を止める",
  waiting: "止めています",
  failed: "止められませんでした。端末を確かめてください。",
} as const;

/** "opus-5.6" at "max" reads "Opus 5.6 max"; other names stay as the CLI spells them. */
export function composerModelLabel(model?: { name: string; effort?: string | null } | null): string | null {
  const name = model?.name?.trim();
  if (!name) return null;
  const shown = name.replace(/^(fable|haiku|mythos|opus|sonnet)-/, (_, family: string) => `${family[0].toUpperCase()}${family.slice(1)} `);
  return [shown, model?.effort?.trim()].filter(Boolean).join(" ");
}

export const TARGET_LABEL: Record<ComposerAgentLabelKind, string> = {
  claude: AGENT_DISPLAY_NAMES.claude,
  "claude-codex": AGENT_DISPLAY_NAMES["claude-codex"],
  codex: AGENT_DISPLAY_NAMES.codex,
  grok: AGENT_DISPLAY_NAMES.grok,
  omp: AGENT_DISPLAY_NAMES.omp,
  cursor: AGENT_DISPLAY_NAMES.cursor,
  antigravity: AGENT_DISPLAY_NAMES.antigravity,
  shell: "シェル",
};
