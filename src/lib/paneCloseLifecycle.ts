import type { Pane, Workspace } from "../types";
import { autoRefreshCrsmSessions } from "../components/CommandPalette/CrsmPalette";
import { prepareClosedWindow, pushClosedPaneTabs, type CloseContext } from "../stores/closedPaneStore";

/** A pane closed by itself records every tab it holds. */
export function beforePaneClose(pane: Pane, context: CloseContext): void {
  pushClosedPaneTabs(pane, context);
  void autoRefreshCrsmSessions().catch(() => undefined);
}

/** A closing window can still stay open, so call the result only once it cannot. */
export function beforeWindowClose(
  workspaces: readonly Workspace[],
  activeWorkspaceId: string | null,
  activeSessionId: string | null,
) {
  const record = prepareClosedWindow(workspaces, activeWorkspaceId, activeSessionId);
  return Object.assign(() => {
    const ids = record();
    void autoRefreshCrsmSessions().catch(() => undefined);
    return ids;
  }, { entries: record.entries, checkLeftovers: record.checkLeftovers });
}
