import { listen } from "@tauri-apps/api/event";
import { AGENT_DISPLAY_NAMES, resolveDisplayAgentKind } from "./agentDisplayKind";
import {
  acknowledgeTrialRecovery, agentWireTrialBoot, claimTrialRecovery, readTrialClosedTabs, releaseTrialRecovery,
  restoreTrialTab, trialAgentNames, type AgentWirePlace, type TrialClosedTab, type TrialRecoveryTab,
} from "./agentWireProduct";
import type { PaneConfig } from "./ipc";
import { beginLayoutOperation, isPreparingLayoutQuit } from "./layoutQuit";
import { reopenLatestClosedTab, reopenTrialInRegularWindow } from "./closedTabRestore";
import { isDetachedDashboardHost } from "./dashboardHost";
import { applyStructuralActivation } from "./focusController";
import { isAppShellClosing } from "./mainDashboardRequests";
import { closedPaneOrder, loadClosedPanes, peekClosedPane, type ClosedFrom, type ClosedPaneEntry } from "../stores/closedPaneStore";
import { paneContainsSession, useWorkspaceListStore } from "../stores/workspaceListStore";
import { useUiStore } from "../stores/uiStore";
import { refreshTrialWindow, selectTrialTab, trialError, useTrialConversationStore } from "../stores/trialConversationStore";

type ClosedSelection = { kind: "normal"; entry: ClosedPaneEntry }
  | { kind: "trial"; entry: TrialClosedTab }
  | { kind: "recovery"; entry: TrialRecoveryTab };

export function selectClosedTab(): ClosedSelection | null {
  const normal = peekClosedPane();
  if (agentWireTrialBoot()) {
    const { ready, refreshing, closed } = useTrialConversationStore.getState();
    if (!ready || refreshing) return null;
    const order = normal && closedPaneOrder(normal);
    if (closed && (!normal || (order
      ? BigInt(closed.order) > BigInt(order)
      : (closed.display?.closedAt ?? 0) > normal.closedAt))) {
      return closed.kind === "recovery" ? { kind: "recovery", entry: closed } : { kind: "trial", entry: closed };
    }
  }
  return normal ? { kind: "normal", entry: normal } : null;
}

export interface TrialClosedEntry {
  id: string;
  order: string;
  closedAt: number;
  name: string;
  service: string;
  workspaceName: string;
  from: ClosedFrom;
  lostConversation: boolean;
  saved: TrialClosedTab | TrialRecoveryTab;
}

function closedId(row: TrialClosedTab | TrialRecoveryTab): string {
  return row.kind === "recovery" ? "recovery:" + row.snapshot.reopenId : "trial:" + row.tabId + ":" + row.order;
}

export async function listTrialClosedEntries(): Promise<TrialClosedEntry[]> {
  if (!agentWireTrialBoot()) return [];
  const saved = await readTrialClosedTabs();
  return saved.map((row): TrialClosedEntry => {
    const common = { saved: row, order: row.order, closedAt: row.display?.closedAt ?? 0, from: row.display?.from ?? "button" };
    if (row.kind === "recovery") {
      const { tab, workspaceName } = row.snapshot;
      const kind = resolveDisplayAgentKind(tab.agent_kind ?? (tab.claude_session_id ? "claude" : undefined));
      const service = kind ? AGENT_DISPLAY_NAMES[kind] : "端末";
      return { ...common, id: closedId(row), name: tab.display_name || tab.label || service, workspaceName,
        service, lostConversation: !!kind && !tab.agent_session_id && !tab.claude_session_id };
    }
    const service = trialAgentNames[row.agent ?? "codex"];
    const name = row.display?.ordinal ? service + " " + row.display.ordinal : service;
    return { ...common, id: closedId(row), name, service,
      workspaceName: row.display?.workspaceName ?? "", lostConversation: row.hasSession === false };
  });
}

export function onTrialClosedEntriesChanged(listener: () => void): () => void {
  if (!agentWireTrialBoot()) return () => {};
  let stopped = false;
  let release: (() => void) | undefined;
  void listen("mycmux://trial-closed-changed", listener).then(stop => {
    if (stopped) stop();
    else release = stop;
  }).catch(() => {});
  return () => { stopped = true; release?.(); };
}

export type TrialOpenOutcome = "opened" | "silent" | "failed" | "busy" | "taken" | "unavailable" | "inUse" | "saveFailed";

async function insertTrialRecovery(entry: TrialRecoveryTab): Promise<void> {
  const closed = await claimTrialRecovery(entry);
  let insertedHere = false;
  try {
    const [{ useWorkspaceListStore, useWorkspaceLayoutStore }, { restoreWorkspaceConfigs }, { saveTrialRecoveredLayout }] =
      await Promise.all([import("../stores/workspaceStore"), import("./workspaceRestore"),
        import("../components/layout/SocketListener")]);
    const list = useWorkspaceListStore.getState();
    const layout = useWorkspaceLayoutStore.getState();
    const { place, workspaceName, paneIndex, insertIndex, reopenId, tab } = closed.snapshot;
    const inserted = list.workspaces.find(workspace => workspace.panes.some(pane => pane.tabs.some(tab => tab.id === reopenId)));
    let destination = inserted?.id;
    insertedHere = !!inserted;
    if (!inserted) {
      const source = list.workspaces.find(workspace => workspace.panes.some(pane => pane.id === place.paneId))
        ?? list.getWorkspace(place.workspaceId);
      if (!source && isDetachedDashboardHost()) throw new Error("trial_place_unconfirmed");
      const config: PaneConfig = {
        pane_id: place.paneId,
        agent_id: "shell-starter",
        label: null,
        cwd: tab.cwd,
        tabs: [{ ...tab, tab_id: reopenId, session_id: null, agent_id: "shell-starter" }],
      };
      if (source) {
        const restored = layout.restorePanes(source.id, [config], [[0]], "1x1").panes[0];
        if (!restored?.tabs.length) throw new Error("trial_place_unconfirmed");
        const originalPlace = source.panes.find(pane => pane.id === place.paneId);
        if (originalPlace) {
          const next = { ...originalPlace, tabs: [
            ...originalPlace.tabs.slice(0, insertIndex), ...restored.tabs, ...originalPlace.tabs.slice(insertIndex),
          ] };
          list._updateWorkspacePanes(source.id, source.panes.map(pane => pane.id === next.id ? next : pane));
          layout.setActivePaneTab(source.id, next.id, reopenId);
        } else {
          const anchor = source.panes[Math.min(paneIndex, source.panes.length - 1)];
          if (!anchor || !layout.insertRestoredPaneToSplit(source.id, anchor.id, restored, "right")) {
            throw new Error("trial_place_unconfirmed");
          }
        }
        destination = source.id;
      } else {
        destination = restoreWorkspaceConfigs([{
          id: place.workspaceId, name: workspaceName, grid_template_id: "1x1",
          panes: [config], created_at: Date.now(),
        }]).restoredWorkspaceIds[0];
      }
    }
    if (!destination) throw new Error("trial_place_unconfirmed");
    insertedHere = true;
    await saveTrialRecoveredLayout().catch(() => { throw new Error("trial_recovery_save_failed"); });
    await acknowledgeTrialRecovery(closed);
    list.setActiveWorkspace(destination);
    const pane = useWorkspaceListStore.getState().getWorkspace(destination)?.panes.find(item => item.tabs.some(tab => tab.id === reopenId));
    const restored = pane?.tabs.find(tab => tab.id === reopenId);
    if (pane && restored) {
      selectTrialTab({ workspaceId: destination, paneId: pane.id });
      layout.setActivePaneTab(destination, pane.id, reopenId);
      useUiStore.getState().setZoomedPaneId(null);
      applyStructuralActivation(restored.sessionId);
    }
  } finally {
    // If the save failed after insertion, only this window can finish the same recovery.
    if (!insertedHere) await releaseTrialRecovery(closed).catch(() => {});
  }
}

// A refused layout save must be retried before the conversation is consumed.
const unpublishedHomes = new Set<string>();

async function restoreConversation(closed: TrialClosedTab): Promise<void> {
  const { workspaces, activeWorkspaceId, setActiveWorkspace } = useWorkspaceListStore.getState();
  const { activePaneId } = useUiStore.getState();
  let workspace = workspaces.find(item => item.panes.some(pane => pane.id === closed.place.paneId))
    ?? workspaces.find(item => item.id === closed.place.workspaceId);
  if (!workspace && workspaces.length && !isDetachedDashboardHost()) {
    // Give the conversation its own home, without starting a terminal in it.
    const { restoreWorkspaceConfigs } = await import("./workspaceRestore");
    const { workspaceId, paneId } = closed.place;
    if (!useWorkspaceListStore.getState().getWorkspace(workspaceId)) {
      restoreWorkspaceConfigs([{
        id: workspaceId, name: closed.display?.workspaceName || "Workspace", grid_template_id: "1x1",
        panes: [{ pane_id: paneId, agent_id: "shell-starter", label: null,
          tabs: [{ agent_id: "shell-starter", type: "launcher" }] }],
        created_at: Date.now(),
      }]);
    }
    workspace = useWorkspaceListStore.getState().getWorkspace(workspaceId);
    if (workspace) unpublishedHomes.add(workspaceId);
  }
  if (workspace && unpublishedHomes.has(workspace.id)) {
    const { saveTrialRecoveredLayout } = await import("../components/layout/SocketListener");
    await saveTrialRecoveredLayout().catch(() => { throw new Error("trial_recovery_save_failed"); });
    unpublishedHomes.delete(workspace.id);
  }
  const pane = workspace?.panes.find(item => item.id === closed.place.paneId)
    ?? workspace?.panes.find(item => paneContainsSession(item, activePaneId))
    ?? workspace?.panes[0];
  if (!workspace || !pane) throw new Error("trial_place_unconfirmed");
  const place = { workspaceId: workspace.id, paneId: pane.id };
  await restoreTrialTab(closed, place);
  if (workspace.id !== activeWorkspaceId) setActiveWorkspace(workspace.id);
  useUiStore.getState().setZoomedPaneId(null);
  useUiStore.getState().setActivePaneId(pane.sessionId);
  selectTrialTab(place, closed.tabId);
}

let restoring = false;

async function restoreTrialEntry(saved: TrialClosedTab | TrialRecoveryTab): Promise<TrialOpenOutcome> {
  if (restoring || isAppShellClosing() || isPreparingLayoutQuit()) return "busy";
  const finish = beginLayoutOperation();
  if (!finish) return "busy";
  restoring = true;
  try {
    const place = saved.kind === "recovery" ? saved.snapshot.place : saved.place;
    if (isDetachedDashboardHost() && !useWorkspaceListStore.getState().workspaces.some(workspace =>
      workspace.id === place.workspaceId || workspace.panes.some(pane => pane.id === place.paneId))) {
      return await reopenTrialInRegularWindow(closedId(saved), place.workspaceId);
    }
    if (saved.kind === "recovery") await insertTrialRecovery(saved);
    else await restoreConversation(saved);
    return "opened";
  } catch (error) {
    const reason = error instanceof Error ? error.message : error;
    if (reason === "trial_closed_tab_changed") return "taken";
    useTrialConversationStore.setState({ error: trialError(error) });
    if (reason === "trial_recovery_busy") return "inUse";
    if (reason === "trial_close_busy") return "busy";
    if (reason === "trial_recovery_save_failed") return "saveFailed";
    return reason === "trial_place_unconfirmed" ? "failed" : "unavailable";
  } finally {
    restoring = false;
    finish();
    await refreshTrialWindow();
  }
}

export async function reopenTrialRecovery(closed: TrialRecoveryTab): Promise<void> {
  await restoreTrialEntry(closed);
}

export async function reopenTrialTab(closed: TrialClosedTab, place: AgentWirePlace): Promise<boolean> {
  return await restoreTrialEntry({ ...closed, place }) === "opened";
}

export function reopenTrialEntry(entry: TrialClosedEntry): Promise<TrialOpenOutcome> {
  return restoreTrialEntry(entry.saved);
}

async function reopenNext(): Promise<void> {
  if (isAppShellClosing() || isPreparingLayoutQuit()) return;
  await loadClosedPanes();
  if (!await refreshTrialWindow() || isPreparingLayoutQuit()) return;
  const selected = selectClosedTab();
  if (!selected) return;
  if (selected.kind === "normal") {
    await reopenLatestClosedTab(selected.entry.id, { sameWorkspaces: isDetachedDashboardHost() });
  } else {
    await restoreTrialEntry(selected.entry);
  }
}

let reopening = Promise.resolve();

export function reopenClosedTrialWindow(): Promise<void> {
  const next = reopening.then(reopenNext);
  reopening = next.catch(() => {});
  return next;
}
