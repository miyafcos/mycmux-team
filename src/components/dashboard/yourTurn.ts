import type { Seat } from "../../lib/seat";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useToastStore } from "../../stores/toastStore";
import type { PaneTab, Workspace } from "../../types";

/** The tabs waiting for an answer, the longest wait first. */
export function yourTurnTargets(workspaces: readonly Workspace[], seats: Readonly<Record<string, Seat | undefined>>): PaneTab[] {
  const since = (tab: PaneTab) => seats[tab.sessionId]?.since ?? 0;
  return workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs))
    .filter((tab) => {
      const seat = seats[tab.sessionId];
      return tab.lifecycle !== "declared" && (tab.type ?? "terminal") === "terminal"
        && seat?.kind === "needs_answer" && !seat.dormant && !seat.done_marked;
    })
    .sort((left, right) => since(left) - since(right));
}

export function openYourTurn(target: PaneTab | undefined): void {
  const view = useDashboardViewStore.getState();
  useDashboardViewStore.setState({ yourTurnTabId: null });
  view.setQuery(""); view.setWorkspaceFilter(null); view.setAgentFilter(null); view.setStateFilter(null);
  view.openView();
  if (target) {
    view.setSelectedTabId(target.id);
    if (useDashboardViewStore.getState().selectedTabId !== target.id) {
      useDashboardViewStore.setState({ yourTurnTabId: target.id });
    }
  }
  else useToastStore.getState().pushToast("いま回答が必要な質問・承認はありません。", "info");
}
