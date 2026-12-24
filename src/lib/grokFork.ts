/** Grok takes the copy's conversation id on its command line, so mycmux can choose it up front. */
export function grokForkArgv(sourceSessionId: string, newSessionId: string): string[] {
  return ["grok", "--no-alt-screen", "--resume", sourceSessionId, "--fork-session", "--session-id", newSessionId];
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
