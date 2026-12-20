import { layoutStructureRevision } from "../../lib/layoutMutation";
import type { PaneDragItem } from "../../stores/paneDragStore";
import { useWorkspaceLayoutStore } from "../../stores/workspaceLayoutStore";
import { useUiStore } from "../../stores/uiStore";
import { paneContainsSession, useWorkspaceListStore } from "../../stores/workspaceListStore";

/** The dashboard can temporarily clear activePaneId. Remember the current
 * workspace's last session, and use the per-workspace record for other blocks. */
export function addMinimapTab(workspaceId: string, activeSession: string | null): string | undefined {
  const list = useWorkspaceListStore.getState();
  const workspace = list.getWorkspace(workspaceId);
  if (!workspace) return;
  const recent = list.activeWorkspaceId === workspaceId ? useUiStore.getState().lastActivePaneId : null;
  const pane = [activeSession, recent, list.lastActivePaneByWorkspace[workspaceId]]
    .map(id => workspace.panes.find(candidate => paneContainsSession(candidate, id)))
    .find(Boolean) ?? workspace.panes[0];
  if (!pane) return;
  useWorkspaceLayoutStore.getState().addTabToPane(workspaceId, pane.id, undefined, "launcher", { preserveFocus: true });
  const next = useWorkspaceListStore.getState().getWorkspace(workspaceId)?.panes.find(p => p.id === pane.id);
  return next && next.activeTabId !== pane.activeTabId ? next.activeTabId : undefined;
}

export function minimapTabDragItem(workspaceId: string, paneId: string, tabId: string, label: string, selected: ReadonlySet<string>): PaneDragItem {
  const origin = { surface: "minimap" as const, workspaceId, paneId, label };
  return selected.size > 1 && selected.has(tabId)
    ? { ...origin, kind: "tab-bundle", anchorTabId: tabId, tabIds: [...selected] }
    : { ...origin, kind: "tab", tabId };
}

export function moveMinimapItemToNewWorkspace(item: PaneDragItem): boolean {
  const layoutStore = useWorkspaceLayoutStore.getState();
  const listStore = useWorkspaceListStore.getState();
  if (item.kind === "tab-bundle" && item.sourceLayoutRevision !== undefined
    && item.sourceLayoutRevision !== layoutStructureRevision(listStore.workspaces)) return false;
  const workspaceId = crypto.randomUUID();
  const workspaceName = `Workspace ${listStore.workspaces.length + 1}`;

  if (item.kind === "tab") {
    return layoutStore.moveTabToNewWorkspace(
        item.workspaceId,
        item.paneId,
        item.tabId,
        workspaceId,
        workspaceName,
        { activate: false, nameSource: "auto" },
      );
  }
  if (item.kind === "tab-bundle") {
    return layoutStore.moveTabsToNewWorkspace(
      item.workspaceId,
      item.paneId,
      item.tabIds,
      item.anchorTabId,
      workspaceId,
      workspaceName,
      { activate: false, nameSource: "auto", includeOtherPanes: true },
    );
  }
  return layoutStore.movePaneToNewWorkspace(
    item.workspaceId,
    item.paneId,
    workspaceId,
    workspaceName,
    { activate: false, nameSource: "auto" },
  );
}
