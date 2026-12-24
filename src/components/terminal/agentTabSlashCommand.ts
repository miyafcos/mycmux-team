import { IMAGE_PATH_LINE } from "../../lib/composerMessageMatch";
import { findAgentTabSlashCandidate, type AgentTabSlashSuggestion } from "./agentTabSlashSuggest";

/**
 * A slash command is a single line beginning with an ASCII command name. On macOS a pasted image is sent as its path
 * alone, which begins the same way: `/Users/...` is a file, while `/review docs/a.png` is still a command.
 */
export function isAgentTabSlashCommand(text: string): boolean {
  const line = text.trim();
  return !/[\r\n\u2028\u2029]/.test(text) && /^\/[a-z]/i.test(line)
    && !(/^\/[^\s/]+\//.test(line) && IMAGE_PATH_LINE.test(line));
}

/** Classify the sent token, including aliases, even without a suggestion pick. */
export function agentTabSlashCommandOpensTerminal(text: string, candidates: readonly AgentTabSlashSuggestion[]): boolean {
  const name = text.trim().split(/\s/, 1)[0].slice(1);
  const command = findAgentTabSlashCandidate(name, candidates);
  return !command || command.kind === "local" || command.kind === "local-jsx";
}
