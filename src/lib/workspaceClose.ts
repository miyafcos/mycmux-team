import {
  confirmArtifactDiscard, discardArtifactDrafts, hasDirtyArtifactDrafts, unsavedArtifactDraftError, type ArtifactDiscardConsent,
} from "../stores/artifactDraftStore";
import { closeContext, type CloseContext } from "../stores/closedPaneStore";
import { useComposerStore } from "../stores/composerStore";
import { useToastStore } from "../stores/toastStore";
import type { PaneTab } from "../types";
import { paneTabKind } from "./paneKindCapabilities";
import {
  agentWireTrialBoot, cancelTrialClose, confirmFreshTrialClose, finalizeTrialClose,
  captureTrialCloseOwners, prepareTrialClose, requireCompleteTrialClose, stoppedTrialCloseOwners, wireTabs,
  type TrialCloseResult,
} from "./agentWireProduct";

function releaseClosedTabImages(tabs: readonly PaneTab[]) {
  const composer = useComposerStore.getState();
  for (const { sessionId } of tabs) {
    if (composer.dashboardImagesBySession[sessionId]) composer.setDashboardImages(sessionId, []);
  }
}

/**
 * The destructive half of closing a workspace, shared by the GUI gesture
 * (AppShell, after confirmPaneClose) and the socket command (workspace.close,
 * which has no dialog and refuses the active workspace instead).
 *
 * Reads the workspace fresh from the store: panes can be added while a caller
 * awaits its confirmation, and a stale snapshot would skip their session kill
 * while still removing the workspace.
 */
export interface WorkspaceCloseResult {
  closed: boolean;
  name: string | null;
  paneCount: number;
  tabCount: number;
  killedSessionIds: string[];
  undoRecorded: number;
}

export async function closeWorkspaceAfterConfirmation(
  workspaceId: string,
  prepared?: TrialCloseResult,
  approvedDrafts: ArtifactDiscardConsent | "cli" = new Set(),
): Promise<WorkspaceCloseResult> {
  // Read before any await, while the caller's mark is still up.
  const closed = closeContext([workspaceId], approvedDrafts === "cli" ? "command" : "button");
  const stores = await import("../stores/workspaceStore");
  const owners = stores.useWorkspaceListStore.getState().getWorkspace(workspaceId)?.panes.flatMap(pane => pane.tabs.map(tab => tab.id)) ?? [];
  if (approvedDrafts === "cli") {
    if (hasDirtyArtifactDrafts(owners)) throw new Error(unsavedArtifactDraftError);
  } else if (hasDirtyArtifactDrafts(owners, approvedDrafts) && !await confirmArtifactDiscard(owners, approvedDrafts)) {
    return { closed: false, name: null, paneCount: 0, tabCount: 0, killedSessionIds: [], undoRecorded: 0 };
  }
  if (agentWireTrialBoot()) return closeTrialWorkspace(workspaceId, prepared, approvedDrafts, closed);
  const [{ pushClosedWorkspace }, { evictTerminalCache }, ipc, { tabHasPty }, { toConfig }] = await Promise.all([
    import("../stores/closedPaneStore"),
    import("../components/terminal/XTermWrapper"),
    import("./ipc"),
    import("./tabLifecycle"),
    import("../components/layout/SocketListener"),
  ]);
  const { useWorkspaceListStore, useUiStore, usePaneMetadataStore } = stores;
  const { killSession, removeWorkspaceScrollback } = ipc;
  const listState = useWorkspaceListStore.getState();
  const ws = listState.getWorkspace(workspaceId);
  if (!ws) {
    return { closed: false, name: null, paneCount: 0, tabCount: 0, killedSessionIds: [], undoRecorded: 0 };
  }
  const currentOwners = ws.panes.flatMap(pane => pane.tabs.map(tab => tab.id));
  if (approvedDrafts === "cli" && hasDirtyArtifactDrafts(currentOwners)) throw new Error(unsavedArtifactDraftError);
  // Record the workspace's tabs before their sessions die so
  // Ctrl+Shift+T can undo the close. Bounded by
  // CLOSED_WORKSPACE_BULK_LIMIT (half the history) — one gesture must not
  // flush every individually-closed pane. The focused session ranks
  // first so the most recently used tab comes back first.
  const focusedSessionId = listState.activeWorkspaceId === workspaceId
    ? useUiStore.getState().activePaneId
    : listState.lastActivePaneByWorkspace[workspaceId] ?? null;
  const snapshot = toConfig(ws);
  const undoRecorded = pushClosedWorkspace(ws, focusedSessionId, closed);
  const killedSessionIds: string[] = [];
  for (const pane of ws.panes) {
    for (const tab of pane.tabs) {
      if (tab.type === "web" && tab.presetId === "browser") usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
      if (!tabHasPty(tab)) continue;
      evictTerminalCache(tab.sessionId);
      killSession(tab.sessionId).catch((err) =>
        console.warn("[mycmux] killSession failed", tab.sessionId, err),
      );
      usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
      killedSessionIds.push(tab.sessionId);
    }
  }
  // Remove synchronously with the kill snapshot so a spawn cannot add an
  // unaccounted-for tab while scrollback cleanup is pending.
  useWorkspaceListStore.getState().removeWorkspace(workspaceId);
  for (const pane of ws.panes) releaseClosedTabImages(pane.tabs);
  discardArtifactDrafts(currentOwners);
  await removeWorkspaceScrollback(workspaceId, killedSessionIds, undefined, killedSessionIds, snapshot).catch((err) =>
    console.warn("[mycmux] removeWorkspaceScrollback failed", workspaceId, err),
  );
  return {
    closed: true,
    name: ws.name,
    paneCount: ws.panes.length,
    tabCount: ws.panes.reduce((count, pane) => count + pane.tabs.length, 0),
    killedSessionIds,
    undoRecorded,
  };
}


export async function prepareTrialWorkspaceClose(workspaceId: string, automatic = false): Promise<TrialCloseResult> {
  const { from } = closeContext([workspaceId], automatic ? "command" : "button");
  const { useWorkspaceListStore } = await import("../stores/workspaceStore");
  const state = useWorkspaceListStore.getState();
  if (automatic && state.activeWorkspaceId === workspaceId) throw new Error("workspace.close refuses the active workspace");
  const scope = { kind: "workspace", workspaceId } as const;
  const plan = await prepareTrialClose(scope, wireTabs(state.workspaces, scope), automatic, undefined, from);
  // Recheck after each automatic preparation, including a retry after a stale placement.
  if (automatic && useWorkspaceListStore.getState().activeWorkspaceId === workspaceId) {
    await cancelTrialClose(plan.operation);
    throw new Error("workspace.close refuses the active workspace");
  }
  return plan;
}

async function closeTrialWorkspace(
  workspaceId: string, prepared: TrialCloseResult | undefined, approvedDrafts: ArtifactDiscardConsent | "cli",
  closed: CloseContext,
): Promise<WorkspaceCloseResult> {
  const [stores, { pushClosedWorkspace, withClosedPaneOrder }, { evictTerminalCache }, ipc, { toConfig }] = await Promise.all([
    import("../stores/workspaceStore"),
    import("../stores/closedPaneStore"),
    import("../components/terminal/terminalCache"),
    import("./ipc"),
    import("../components/layout/SocketListener"),
  ]);
  const { useWorkspaceListStore, usePaneMetadataStore, useWorkspaceLayoutStore, useUiStore } = stores;
  const before = useWorkspaceListStore.getState();
  const workspace = before.getWorkspace(workspaceId);
  if (!workspace) throw new Error("trial_close_targets_changed");
  const scope = { kind: "workspace", workspaceId } as const;
  let plan = prepared ?? await prepareTrialWorkspaceClose(workspaceId, true);
  let owners = captureTrialCloseOwners(useWorkspaceListStore.getState().workspaces);
  const currentTabs = () => {
    const tabs = wireTabs(useWorkspaceListStore.getState().workspaces, scope);
    // A socket close has no discard consent, even for a draft edited during a retry.
    if (!prepared && hasDirtyArtifactDrafts(tabs.map(tab => tab.id))) throw new Error(unsavedArtifactDraftError);
    return tabs;
  };
  const receipt = await confirmFreshTrialClose(plan, currentTabs,
    () => prepareTrialWorkspaceClose(workspaceId, !prepared), fresh => {
      plan = fresh;
      owners = captureTrialCloseOwners(useWorkspaceListStore.getState().workspaces);
    }).catch(async error => {
    await cancelTrialClose(plan.operation).catch(() => {});
    throw error;
  });
  const live = useWorkspaceListStore.getState().getWorkspace(workspaceId);
  const stopped = stoppedTrialCloseOwners(receipt, live ? [live] : [], owners);
  const tabIds = live ? wireTabs([live], scope).map(tab => tab.id) : [];
  const approved: ArtifactDiscardConsent = approvedDrafts === "cli" ? new Set() : approvedDrafts;
  // A new edit can leave the tab, session and dirty flag unchanged. Check the
  // live drafts before either the whole workspace or individual tabs go away.
  const keptEdits = hasDirtyArtifactDrafts(tabIds, approved);
  const complete = receipt.phase === "complete" && live && stopped.length === receipt.targets.length
    && tabIds.length === stopped.length;
  const killedSessionIds: string[] = [];
  if (!complete || keptEdits) {
    if (receipt.phase === "partial" || receipt.phase === "complete") {
      for (const { workspace, pane, tab, epoch } of stopped) {
        // A complete receipt also marks documents stopped. Only a terminal
        // with a confirmed epoch needs removing if the workspace must stay.
        if (keptEdits && (epoch === null || hasDirtyArtifactDrafts([tab.id], approved))) continue;
        if (epoch !== null) {
          evictTerminalCache(tab.sessionId);
          killedSessionIds.push(tab.sessionId);
        }
        usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
        useWorkspaceLayoutStore.getState().removeTabFromPane(workspace.id, pane.id, tab.id);
        releaseClosedTabImages([tab]);
      }
      const remaining = useWorkspaceListStore.getState().getWorkspace(workspaceId);
      await cancelTrialClose(plan.operation);
      if (keptEdits) {
        if (approvedDrafts === "cli") throw new Error(unsavedArtifactDraftError);
        useToastStore.getState().pushToast("終了を待つ間に編集された資料があるため、ワークスペースを残しました。", "warning");
        return {
          closed: false, name: workspace.name, paneCount: (live?.panes.length ?? 0) - (remaining?.panes.length ?? 0),
          tabCount: killedSessionIds.length, killedSessionIds, undoRecorded: 0,
        };
      }
    }
    requireCompleteTrialClose(receipt);
    throw new Error("trial_close_targets_changed");
  }
  const snapshot = toConfig(live);
  const undoRecorded = withClosedPaneOrder(receipt.normalCloseOrder, () => pushClosedWorkspace(live, useUiStore.getState().activePaneId, closed));
  for (const { tab, epoch } of stopped) {
    if (tab.type === "web" && tab.presetId === "browser") usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    if (epoch === null) continue;
    evictTerminalCache(tab.sessionId);
    usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    killedSessionIds.push(tab.sessionId);
  }
  // Dormant and unopened terminals have a layout entry but no running session.
  const layoutSessionIds = live.panes.flatMap(pane =>
    pane.tabs.filter(tab => paneTabKind(tab) === "terminal").map(tab => tab.sessionId));
  useWorkspaceListStore.getState().removeWorkspace(workspaceId);
  const cleanup = ipc.removeWorkspaceScrollback(workspaceId, killedSessionIds, receipt.trialTabs, layoutSessionIds, snapshot);
  for (const pane of live.panes) releaseClosedTabImages(pane.tabs);
  discardArtifactDrafts(tabIds);
  await Promise.all([finalizeTrialClose(plan.operation), cleanup.catch(() => {})]);
  return {
    closed: true, name: workspace.name, paneCount: live.panes.length,
    tabCount: stopped.length + receipt.trialTabs.length, killedSessionIds, undoRecorded,
  };
}
