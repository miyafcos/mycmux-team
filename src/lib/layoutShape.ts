import type { Workspace } from "../types";

/**
 * The part of a window's layout that a rebuilt page cannot work out again: which
 * workspaces, panes and tabs exist, in which order, and how the panes are split
 * into columns. Cheap enough to compare on every change of the workspace list
 * (unlike the persistent-layout hash), so a change of it can be published at once
 * instead of after the usual delay.
 */
export function workspaceLayoutShape(workspaces: readonly Workspace[]): string {
  let shape = "";
  for (const workspace of workspaces) {
    shape += `${workspace.id}\u001f`;
    for (const pane of workspace.panes) {
      shape += `${pane.id}\u001e${pane.pinnedTabId ?? ""}\u001e`;
      for (const tab of pane.tabs) shape += `${tab.id}\u001d`;
      shape += "\u001c";
    }
    shape += (workspace.splitColumns ?? []).map(column => column.join("\u001d")).join("\u001c");
    shape += "\n";
  }
  return shape;
}

/** Compare IDs by position once the layout shape has been checked. */
export function paneSelectionChanged(current: readonly Workspace[], previous: readonly Workspace[]): boolean {
  return current.some((workspace, index) => workspace.panes.some((pane, position) =>
    pane.activeTabId !== previous[index]?.panes[position]?.activeTabId,
  ));
}
