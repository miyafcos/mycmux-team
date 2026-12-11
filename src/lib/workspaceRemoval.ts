import type { Workspace } from "../types";

export function hasWorkspaceTabs(workspace: Pick<Workspace, "panes">): boolean {
  return workspace.panes.some(pane => pane.tabs.length > 0);
}

export function lostLastWorkspaceTab(before: Workspace | undefined, after: Pick<Workspace, "panes">): boolean {
  return before !== undefined && !hasWorkspaceTabs(after) && hasWorkspaceTabs(before);
}

/** Prefer the next surviving sidebar row, then the previous one. */
export function adjacentWorkspace<T extends { id: string }>(
  before: readonly { id: string }[],
  after: readonly T[],
  removedId: string,
): T | undefined {
  const index = before.findIndex(workspace => workspace.id === removedId);
  if (index < 0) return after[after.length - 1];
  const remaining = new Map(after.map(workspace => [workspace.id, workspace]));
  for (const candidate of [...before.slice(index + 1), ...before.slice(0, index).reverse()]) {
    const neighbor = remaining.get(candidate.id);
    if (neighbor) return neighbor;
  }
  return after[0];
}
