import { AGENT_DISPLAY_NAMES } from "../../lib/agentDisplayKind";
import type { ComposerAgentLabelKind } from "../../lib/composerSend";

export const COMPOSER_LINE_HEIGHT = 20;
export const COMPOSER_MAX_ROWS = 6;
export const COMPOSER_MIN_HEIGHT = COMPOSER_LINE_HEIGHT + 4;
export const COMPOSER_MAX_HEIGHT = COMPOSER_LINE_HEIGHT * COMPOSER_MAX_ROWS;
export const COMPOSER_PLACEHOLDER = "メッセージを入力";
export const COMPOSER_NEWLINE_HINT = "Shift+Enter で改行";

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
