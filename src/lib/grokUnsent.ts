import { getTurnMarkPersistSnapshot, hasSentTurn } from "../components/terminal/terminalTurnMarkers";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { findAgentSessionOwner } from "./agentResumeConflict";

/** When the workspace of this saved Grok tab was made, as long as nothing was ever sent from the tab. */
export function grokNoTurnsSince(sessionId: string, env: Record<string, string>): number | undefined {
  const owner = findAgentSessionOwner(useWorkspaceListStore.getState().workspaces, sessionId);
  if (!owner || owner.tab.id !== env.MYCMUX_TAB_ID || owner.tab.agentKind !== "grok"
    || owner.tab.agentSessionId !== env.MYCMUX_SESSION_ID || owner.tab.agentAccountId !== env.MYCMUX_LAUNCH_ACCOUNT
    || hasSentTurn(owner.tab.turnMarks) || hasSentTurn(getTurnMarkPersistSnapshot(sessionId))) return undefined;
  return owner.workspace.createdAt;
}
