import type { AgentSessionKind, Pane, PaneTab } from "../types";
import { applyTabAccountToLaunchEnv, matchesCodexListSource } from "../components/terminal/terminalLaunchParams";

/** Pane defaults may supply shell settings. Collaboration and history sources belong to a tab. */
export function tabScopedLaunchEnv(tab: Pick<PaneTab, "launchEnv">, pane: Pick<Pane, "launchEnv">): Record<string, string> {
  if (tab.launchEnv) return { ...tab.launchEnv };
  const env = { ...pane.launchEnv };
  delete env.MYCMUX_CODEX_LIST_SOURCE;
  for (const key of Object.keys(env)) {
    if (/^MYCMUX_LAUNCH_(?:COLLAB(?:_|$)|SUBAGENT_MODELS?$|CODEX_COLLAB$)/i.test(key)) delete env[key];
  }
  return env;
}

export function buildTerminalPaneLaunchEnv(
  pane: Pick<Pane, "launchEnv">,
  activeTab: PaneTab | undefined,
  launchThroughLauncher: boolean,
  savedAgentSession: { kind: AgentSessionKind; sessionId: string } | null,
): Record<string, string> | undefined {
  if (!activeTab) return undefined;
  const env: Record<string, string> = {
    ...tabScopedLaunchEnv(activeTab, pane),
    MYCMUX_PANE_SESSION_ID: activeTab.sessionId,
    MYCMUX_TAB_ID: activeTab.id,
  };
  if (launchThroughLauncher || activeTab.agentId === "shell-starter") {
    env.__CMUX_LAUNCHER_DONE = "1";
  }
  if (savedAgentSession && !env.MYCMUX_HANDOFF) {
    env.MYCMUX_AGENT_KIND = savedAgentSession.kind;
    env.MYCMUX_SESSION_ID = savedAgentSession.sessionId;
    env.MYCMUX_RESUME = savedAgentSession.kind;
  } else if (activeTab.agentId === "claude-code") {
    env.MYCMUX_AGENT_KIND = "claude";
  }
  const kind = env.MYCMUX_LAUNCH_TARGET ?? savedAgentSession?.kind ?? activeTab.agentKind
    ?? (activeTab.agentId === "claude-code" ? "claude" : activeTab.agentId);
  if (env.MYCMUX_CODEX_LIST_SOURCE && (kind !== "codex" || env.MYCMUX_RESUME !== "codex"
    || activeTab.agentAccountId !== undefined || env.MYCMUX_HANDOFF
    || !matchesCodexListSource(env.MYCMUX_CODEX_LIST_SOURCE, env.MYCMUX_SESSION_ID))) {
    delete env.MYCMUX_CODEX_LIST_SOURCE;
  }
  applyTabAccountToLaunchEnv(env, kind, activeTab.agentAccountId);
  return env;
}
