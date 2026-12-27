import type { AgentDefinition, AgentSessionKind, Pane, PaneTab, Workspace } from "../types";
import { hasSessionStarted } from "./agentDormancy";
import { normalizeDisplayAgentKind, resolveDisplayAgentKind } from "./agentDisplayKind";
import { agentIdForSessionKind } from "./agentSessionConfig";
import { requiresLauncherDispatch } from "./launcherDispatch";
import { buildLaunchArgs } from "./terminalLaunchArgs";
import { buildTerminalPaneLaunchEnv, tabScopedLaunchEnv } from "./terminalPaneLaunchEnv";

interface TerminalPaneAgents {
  getAgent(id: string): AgentDefinition | undefined;
  getDefaultAgent(integratedShell?: boolean): AgentDefinition;
}

function resolveSavedAgentSession(tab: PaneTab): { kind: AgentSessionKind; sessionId: string } | null {
  if (tab.agentKind && tab.agentSessionId) {
    return { kind: tab.agentKind, sessionId: tab.agentSessionId };
  }
  if (tab.claudeSessionId) {
    return { kind: "claude", sessionId: tab.claudeSessionId };
  }
  return null;
}

/**
 * A command handed to a tab opens a conversation. Once the tab has that conversation,
 * starting it again resumes it; running the command would repeat the first request.
 */
export function withoutSpentCommand<T extends PaneTab | undefined>(tab: T, pane: Pick<Pane, "launchEnv">): T {
  if (!tab?.commandArgv?.length || (tab.launchEnv ?? pane.launchEnv)?.MYCMUX_LAUNCH_TARGET === "shell") return tab;
  const saved = resolveSavedAgentSession(tab);
  return saved ? { ...tab, commandArgv: undefined, agentId: agentIdForSessionKind(saved.kind) ?? tab.agentId } : tab;
}

/**
 * The agent of a tab whose conversation cannot be named: starting it would open a new
 * conversation in the place of the old one. Null when there is nothing to ask.
 */
export function unnamedConversationKind(pane: Pick<Pane, "launchEnv">, tab: PaneTab): AgentSessionKind | null {
  const env = tab.launchEnv ?? pane.launchEnv;
  const target = env?.MYCMUX_LAUNCH_TARGET;
  if (target === "shell" || env?.MYCMUX_HANDOFF || resolveSavedAgentSession(tab)) return null;
  const kind = resolveDisplayAgentKind(tab.agentKind, tab.commandArgv, target)
    ?? normalizeDisplayAgentKind(target)
    ?? normalizeDisplayAgentKind(tab.agentId === "claude-code" ? "claude" : tab.agentId);
  return kind === "claude" || kind === "codex" || kind === "grok" || kind === "claude-codex" ? kind : null;
}

/** A tab that ran before and cannot continue. The caller checks that its terminal is gone. */
export function findUnnamedConversation(workspaces: Workspace[], sessionId: string) {
  if (!hasSessionStarted(sessionId)) return null;
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === sessionId);
      if (!tab) continue;
      const kind = unnamedConversationKind(pane, tab);
      return kind ? { pane, tab, kind } : null;
    }
  }
  return null;
}

/** The agent alone: no first request, no skill and no handoff. */
export function buildNewConversationLaunch(
  pane: Pick<Pane, "cwd" | "launchEnv">,
  tab: PaneTab,
  kind: AgentSessionKind,
  agents: TerminalPaneAgents,
) {
  const env = tabScopedLaunchEnv(tab, pane);
  for (const key of Object.keys(env)) {
    if (key === "MYCMUX_LAUNCH_SKILL" || key.startsWith("MYCMUX_HANDOFF")) delete env[key];
  }
  const launch = buildTerminalPaneLaunch(pane, { ...tab, agentKind: kind, agentId: agentIdForSessionKind(kind) ?? tab.agentId,
    commandArgv: undefined, initialPrompt: undefined, codexRestoreReason: undefined, launchEnv: env }, agents);
  return { command: launch.launchCommand, args: launch.launchArgs, cwd: launch.paneCwd, launchEnv: launch.launchEnv };
}

/** UI mounts and explicit restored-tab starts share one side-effect-free launch plan. */
export function buildTerminalPaneLaunch(
  pane: Pick<Pane, "cwd" | "launchEnv">,
  openedTab: PaneTab | undefined,
  agents: TerminalPaneAgents,
) {
  const activeTab = withoutSpentCommand(openedTab, pane);
  const paneCwd = activeTab?.cwd ?? pane.cwd;
  const resolvedAgentId = activeTab?.agentId;
  const shellOnly = (activeTab?.launchEnv ?? pane.launchEnv)?.MYCMUX_LAUNCH_TARGET === "shell";
  const savedAgentSession = activeTab && !shellOnly ? resolveSavedAgentSession(activeTab) : null;
  const launchThroughLauncher = Boolean(
    activeTab
    && !activeTab.commandArgv?.length
    && (requiresLauncherDispatch(activeTab.launchEnv ?? pane.launchEnv)
      || (activeTab.agentAccountId !== undefined && ["claude", "codex", "grok"].includes((activeTab.launchEnv ?? pane.launchEnv)?.MYCMUX_LAUNCH_TARGET
        ?? savedAgentSession?.kind ?? activeTab.agentKind ?? (resolvedAgentId === "claude-code" ? "claude" : resolvedAgentId) ?? ""))
      || (resolvedAgentId === "shell" && (savedAgentSession?.kind === "codex" || activeTab.codexRestoreReason))),
  );
  const agent = resolvedAgentId
    ? (launchThroughLauncher ? agents.getDefaultAgent(shellOnly) : agents.getAgent(resolvedAgentId) ?? agents.getDefaultAgent())
    : null;
  const launchCommand = activeTab?.commandArgv?.[0] ?? agent?.command ?? "";
  const launchArgs = activeTab?.commandArgv?.length
    ? activeTab.commandArgv.slice(1)
    : (shellOnly || launchThroughLauncher) && agent
    ? agent.args
    : agent
    ? buildLaunchArgs(
        agent.command,
        agent.args,
        resolvedAgentId,
        savedAgentSession,
        activeTab?.id,
        activeTab?.cwd ?? paneCwd,
        activeTab?.initialPrompt,
      )
    : [];
  const launchEnv = buildTerminalPaneLaunchEnv(pane, activeTab, launchThroughLauncher, savedAgentSession);
  return { paneCwd, resolvedAgentId, agent, savedAgentSession, launchCommand, launchArgs, launchEnv,
    ...(!shellOnly && activeTab?.codexRestoreReason ? { restoreReason: activeTab.codexRestoreReason } : {}) };
}
