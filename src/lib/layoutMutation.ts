import { reconcileSplitColumnsForPanes } from "./layoutColumns";
import { reconcileSplitLayoutMetrics, type SplitInsertHint } from "./layoutMetrics";
import {
  applyActiveTabFields,
  clearPinIfMissing,
  withPinnedTabFirst,
} from "./paneTabState";
import type { Pane, PaneTab, Workspace } from "../types/workspace";

export type LayoutMutation =
  | {
    kind: "move-tabs";
    operationId: string;
    tabIds: string[];
    anchorTabId: string;
    /** A minimap bundle keeps each source pane as a separate destination pane. */
    preserveSourcePanes?: boolean;
    to:
      | { workspaceId: string; paneId: string }
      | { workspaceId: string; newPane: { column: number; row: number } }
      | { workspaceId: string; split: { paneId: string; zone: "left" | "right" | "up" | "down" } };
    sourceLayoutRevision: LayoutRevision;
  }
  | { kind: "close-tabs"; operationId: string; tabIds: string[] };

/**
 * A layout revision is an opaque value captured when a drag starts and
 * recomputed immediately before its atomic commit. The string form is used by
 * the minimap because the workspace stores do not otherwise own a revision.
 */
export type LayoutRevision = number | string;

/**
 * Captures only structural layout state. Labels and telemetry may change while
 * a drag is in progress without making its destination stale.
 */
export function layoutStructureRevision(workspaces: readonly Workspace[]): string {
  return JSON.stringify(workspaces.map((workspace) => ({
    id: workspace.id,
    panes: workspace.panes.map((pane) => ({ id: pane.id, tabs: pane.tabs.map((tab) => tab.id) })),
    splitColumns: workspace.splitColumns,
    columnWidths: workspace.columnWidths,
    rowHeightsPerCol: workspace.rowHeightsPerCol,
    columnDividerPins: workspace.columnDividerPins,
    rowDividerPinsPerCol: workspace.rowDividerPinsPerCol,
  })));
}

export interface MutationSummary {
  moved: string[];
  closed: string[];
  skipped: string[];
  ignoredAnchorTabId?: string;
  removedPanes: string[];
  retainedEmptyPanes: string[];
  removedColumns: number;
  affectedWorkspaces: string[];
  staleRevision: boolean;
}

const emptySummary = (): MutationSummary => ({
  moved: [],
  closed: [],
  skipped: [],
  removedPanes: [],
  retainedEmptyPanes: [],
  removedColumns: 0,
  affectedWorkspaces: [],
  staleRevision: false,
});

function cloneWorkspace(workspace: Workspace): Workspace {
  return {
    ...workspace,
    panes: workspace.panes.map((pane) => ({ ...pane, tabs: [...pane.tabs] })),
    splitColumns: workspace.splitColumns?.map((column) => [...column]),
    columnWidths: workspace.columnWidths ? [...workspace.columnWidths] : undefined,
    rowHeightsPerCol: workspace.rowHeightsPerCol?.map((rows) => [...rows]),
    columnDividerPins: workspace.columnDividerPins ? [...workspace.columnDividerPins] : undefined,
    rowDividerPinsPerCol: workspace.rowDividerPinsPerCol?.map((pins) => [...pins]),
  };
}

export function paneColumnsInVisualOrder(workspaces: readonly Workspace[]): Pane[][] {
  return workspaces.flatMap(workspace => {
    const panesById = new Map(workspace.panes.map(pane => [pane.id, pane]));
    const columns = reconcileSplitColumnsForPanes(workspace.splitColumns, [...panesById.keys()]);
    return columns.map(column => column.map(id => panesById.get(id)!));
  });
}

export function tabsInVisualOrder(workspaces: readonly Workspace[]): PaneTab[] {
  return paneColumnsInVisualOrder(workspaces).flatMap(column => column.flatMap(pane => pane.tabs));
}

interface TabGroup {
  tabs: PaneTab[];
  activeTab: PaneTab;
}

/** Keep visual column/row order even when the pane storage or click order differs. */
export function selectedTabColumns(
  columns: Pane[][], include: (tab: PaneTab) => boolean, anchorTabId: string,
): TabGroup[][] {
  const selected = columns.map(column => column.flatMap(pane => {
    const tabs = pane.tabs.filter(include);
    return tabs.length ? [{ tabs, activeTabId: pane.activeTabId }] : [];
  })).filter(column => column.length > 0);

  const singlePane = selected.length === 1 && selected[0].length === 1;
  return selected.map(column => column.map(({ tabs, activeTabId }) => ({
    tabs,
    activeTab: (singlePane ? undefined : tabs.find(tab => tab.id === activeTabId))
      ?? tabs.find(tab => tab.id === anchorTabId) ?? tabs[0],
  })));
}

function appendUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}

function appendAffected(summary: MutationSummary, workspaceId: string): void {
  appendUnique(summary.affectedWorkspaces, workspaceId);
}

function cleanNonEmptyPane(pane: Pane, preferActiveTab = false): Pane {
  const withoutStalePin = clearPinIfMissing(pane);
  const pinned = withoutStalePin.pinnedTabId
    ? withoutStalePin.tabs.find((tab) => tab.id === withoutStalePin.pinnedTabId)
    : undefined;
  const currentActiveTab = withoutStalePin.tabs.find((tab) => tab.id === withoutStalePin.activeTabId);
  const activeTab = (preferActiveTab ? currentActiveTab : undefined)
    ?? pinned
    ?? currentActiveTab
    ?? withoutStalePin.tabs[withoutStalePin.tabs.length - 1];
  return withPinnedTabFirst(applyActiveTabFields(withoutStalePin, activeTab));
}

function cleanWorkspace(
  current: Workspace,
  previous: Workspace,
  summary: MutationSummary,
  insertHint?: SplitInsertHint,
  mergeTargetPaneId?: string,
): Workspace[] {
  const panes = current.panes.flatMap((pane) => {
    if (pane.tabs.length === 0) {
      appendUnique(summary.removedPanes, pane.id);
      return [];
    }
    // A merge keeps the incoming group active, including when a different tab is pinned.
    return [cleanNonEmptyPane(pane, pane.id === mergeTargetPaneId)];
  });

  const splitColumns = reconcileSplitColumnsForPanes(
    current.splitColumns,
    panes.map((pane) => pane.id),
  );
  const previousColumns = reconcileSplitColumnsForPanes(
    previous.splitColumns,
    previous.panes.map((pane) => pane.id),
  );
  const beforeColumnCount = previous.splitColumns?.filter((column) => column.length > 0).length ?? 0;
  summary.removedColumns += Math.max(0, beforeColumnCount - splitColumns.length);
  if (panes.length === 0) return [];
  return [{
    ...current,
    panes,
    splitColumns,
    ...reconcileSplitLayoutMetrics(previousColumns, previous, splitColumns, insertHint),
  }];
}

function paneFromTabGroup(id: string, { tabs, activeTab }: TabGroup): Pane {
  return applyActiveTabFields({
    id,
    agentId: activeTab.agentId,
    sessionId: activeTab.sessionId,
    tabs,
    activeTabId: activeTab.id,
  }, activeTab);
}

export function applyLayoutMutation(
  workspaces: Workspace[],
  mutation: LayoutMutation,
  currentLayoutRevision: LayoutRevision,
): { workspaces: Workspace[]; summary: MutationSummary } {
  const summary = emptySummary();
  const requested = [...new Set(mutation.tabIds)];
  if (mutation.kind === "move-tabs" && mutation.sourceLayoutRevision !== currentLayoutRevision) {
    summary.skipped.push(...requested);
    summary.staleRevision = true;
    return { workspaces: workspaces.map(cloneWorkspace), summary };
  }
  if (requested.length === 0) return { workspaces: workspaces.map(cloneWorkspace), summary };

  const requestedSet = new Set(requested);
  const seenSelected = new Set<string>();
  const takeTab = (tab: PaneTab) => {
    if (!requestedSet.has(tab.id) || seenSelected.has(tab.id)) return false;
    seenSelected.add(tab.id);
    return true;
  };
  const sourceGroups = mutation.kind === "move-tabs" && mutation.preserveSourcePanes
    ? selectedTabColumns(paneColumnsInVisualOrder(workspaces), takeTab, mutation.anchorTabId).flat()
    : undefined;
  const selectedTabs = sourceGroups?.flatMap(group => group.tabs) ?? tabsInVisualOrder(workspaces).filter(takeTab);
  const selectedIds = selectedTabs.map((tab) => tab.id);
  const selectedSet = new Set(selectedIds);
  summary.skipped.push(...requested.filter((id) => !selectedSet.has(id)));
  if (selectedTabs.length === 0) return { workspaces: workspaces.map(cloneWorkspace), summary };

  const originalsById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const result = workspaces.map(cloneWorkspace);

  if (mutation.kind === "close-tabs") {
    for (const workspace of result) {
      const changed = workspace.panes.some((pane) => pane.tabs.some((tab) => selectedSet.has(tab.id)));
      if (!changed) continue;
      workspace.panes = workspace.panes.map((pane) => ({
        ...pane,
        tabs: pane.tabs.filter((tab) => !selectedSet.has(tab.id)),
      }));
      appendAffected(summary, workspace.id);
    }
    summary.closed.push(...selectedIds);
    return {
      workspaces: result.flatMap((workspace) => {
        if (!summary.affectedWorkspaces.includes(workspace.id)) return workspace;
        const previous = originalsById.get(workspace.id);
        return previous ? cleanWorkspace(workspace, previous, summary) : workspace;
      }),
      summary,
    };
  }

  if (!selectedSet.has(mutation.anchorTabId)) summary.ignoredAnchorTabId = mutation.anchorTabId;
  const destination = result.find(workspace => workspace.id === mutation.to.workspaceId);
  const to = mutation.to;
  const targetId = "paneId" in to ? to.paneId : "split" in to ? to.split.paneId : undefined;
  const target = destination?.panes.find(pane => pane.id === targetId);
  if (!destination || (!("newPane" in to) && !target)) {
    summary.skipped.push(...selectedIds);
    return { workspaces: workspaces.map(cloneWorkspace), summary };
  }

  // The destination pane may itself supply selected tabs. Keep its position until all groups are placed.
  for (const workspace of result) {
    for (const pane of workspace.panes) {
      const remaining = pane.tabs.filter(tab => !selectedSet.has(tab.id));
      if (remaining.length === pane.tabs.length) continue;
      pane.tabs = remaining;
      appendAffected(summary, workspace.id);
    }
  }
  appendAffected(summary, destination.id);
  const columns = reconcileSplitColumnsForPanes(destination.splitColumns, destination.panes
    .filter(pane => !("newPane" in to) || pane.tabs.length > 0).map(pane => pane.id));
  const groups = sourceGroups ?? [{
    tabs: selectedTabs,
    activeTab: selectedTabs.find(tab => tab.id === mutation.anchorTabId) ?? selectedTabs[0],
  }];
  const mergeGroup = "paneId" in to
    ? groups.find(group => group.tabs.some(tab => tab.id === mutation.anchorTabId)) ?? groups[0]
    : undefined;
  const baseId = `pane-${mutation.operationId}`;
  const usedIds = new Set(destination.panes.map(pane => pane.id));
  let paneId = baseId;
  let suffix = 2;
  const paneIds = groups.map(group => {
    if (group === mergeGroup && target) {
      target.tabs = [...target.tabs, ...group.tabs];
      if (selectedSet.has(mutation.anchorTabId)) target.activeTabId = group.activeTab.id;
      return target.id;
    }
    while (usedIds.has(paneId)) paneId = `${baseId}-${suffix++}`;
    usedIds.add(paneId);
    destination.panes.push(paneFromTabGroup(paneId, group));
    return paneId;
  });

  let insertHint: SplitInsertHint | undefined;
  if ("newPane" in to) {
    const column = Math.max(0, Math.min(to.newPane.column, columns.length));
    if (column === columns.length) {
      columns.push(paneIds);
    } else {
      const row = Math.max(0, Math.min(to.newPane.row, columns[column].length));
      columns[column].splice(row, 0, ...paneIds);
    }
  } else if (target) {
    const column = columns.findIndex(ids => ids.includes(target.id));
    const row = columns[column].indexOf(target.id);
    const zone = "split" in to ? to.split.zone : "center";
    if (zone === "center") {
      // Place peers immediately above or below the merged group in their original order.
      columns[column].splice(row, 1, ...paneIds);
    } else if (zone === "left" || zone === "right") {
      columns.splice(column + (zone === "right" ? 1 : 0), 0, ...paneIds.map(id => [id]));
    } else {
      columns[column].splice(row + (zone === "down" ? 1 : 0), 0, ...paneIds);
    }
    const firstNewId = paneIds.find(id => id !== target.id);
    if (firstNewId) {
      const before = zone === "left" || zone === "up" || (zone === "center" && paneIds[0] !== target.id);
      insertHint = { insertedPaneId: firstNewId, sourcePaneId: target.id, side: before ? "before" : "after" };
    }
  }
  destination.splitColumns = columns;
  summary.moved.push(...selectedIds);

  return {
    workspaces: result.flatMap((workspace) => {
      if (!summary.affectedWorkspaces.includes(workspace.id)) return workspace;
      const previous = originalsById.get(workspace.id);
      if (!previous) return workspace;
      const hint = workspace.id === mutation.to.workspaceId ? insertHint : undefined;
      const mergeTargetPaneId = workspace.id === mutation.to.workspaceId && selectedSet.has(mutation.anchorTabId)
        && "paneId" in mutation.to ? mutation.to.paneId : undefined;
      return cleanWorkspace(workspace, previous, summary, hint, mergeTargetPaneId);
    }),
    summary,
  };
}
