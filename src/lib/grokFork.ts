import { resolveDisplayAgentKind } from "./agentDisplayKind";

export function isGrokContinueCommand(argv?: readonly string[]): boolean {
  if (!argv?.length || resolveDisplayAgentKind(undefined, argv) !== "grok") return false;
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--continue" || arg === "-c") return true;
  }
  return false;
}

/** Grok takes the copy's conversation id on its command line, so mycmux can choose it up front. */
export function grokForkArgv(sourceSessionId: string, newSessionId: string): string[] {
  return ["grok", "--no-alt-screen", "--permission-mode", "auto", "--resume", sourceSessionId, "--fork-session", "--session-id", newSessionId];
}

/** True once the conversation a fork command creates is bound to its tab. */
export function isSpentGrokFork(
  commandArgv: readonly string[] | undefined,
  agentSessionId: string | undefined,
): boolean {
  return Boolean(agentSessionId)
    && commandArgv?.[0] === "grok"
    && commandArgv.includes("--fork-session")
    && commandArgv[commandArgv.indexOf("--session-id") + 1] === agentSessionId;
}
