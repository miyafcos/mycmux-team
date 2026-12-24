import {
  acknowledgeTrialRecovery, agentWireTrialBoot, restoreTrialTab, type AgentWirePlace, type TrialClosedTab, type TrialRecoveryTab,
} from "./agentWireProduct";
import type { Workspace } from "../types";
import type { PaneConfig } from "./ipc";
import { beginLayoutOperation, isPreparingLayoutQuit } from "./layoutQuit";
import { createWorkspaceAtCwd } from "./workspaceBootstrap";
import { closedPaneOrder, peekClosedPane, popClosedPane, type ClosedPaneEntry } from "../stores/closedPaneStore";
import { paneContainsSession, useWorkspaceListStore } from "../stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../stores/workspaceLayoutStore";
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
    if (closed && (!normal || BigInt(closed.order) > BigInt(closedPaneOrder(normal) ?? "0"))) {
      return closed.kind === "recovery" ? { kind: "recovery", entry: closed } : { kind: "trial", entry: closed };
    }
  }
  return normal ? { kind: "normal", entry: normal } : null;
}

let recovering = false;

export async function reopenTrialRecovery(closed: TrialRecoveryTab): Promise<void> {
  if (recovering) return;
  const finish = beginLayoutOperation();
  if (!finish) return;
  recovering = true;
  try {
    const [{ useWorkspaceListStore, useWorkspaceLayoutStore }, { restoreWorkspaceConfigs }, { saveTrialRecoveredLayout }] =
      await Promise.all([import("../stores/workspaceStore"), import("./workspaceRestore"),
        import("../components/layout/SocketListener")]);
    const list = useWorkspaceListStore.getState();
    const layout = useWorkspaceLayoutStore.getState();
    const { place, workspaceName, paneIndex, insertIndex, reopenId, tab } = closed.snapshot;
    const inserted = list.workspaces.find(workspace => workspace.panes.some(pane => pane.tabs.some(tab => tab.id === reopenId)));
    let destination = inserted?.id;
    if (!inserted) {
      const source = list.getWorkspace(place.workspaceId);
      const config: PaneConfig = {
        pane_id: place.paneId,
        agent_id: "shell-starter",
        label: null,
        cwd: tab.cwd,
        tabs: [{ ...tab, tab_id: reopenId, session_id: null, agent_id: "shell-starter" }],
      };
      if (source) {
        const restored = layout.restorePanes(source.id, [config], [[0]], "1x1").panes[0];
        if (!restored?.tabs.length) throw new Error("trial_closed_tab_changed");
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
            throw new Error("trial_closed_tab_changed");
          }
        }
        destination = source.id;
      } else {
        destination = restoreWorkspaceConfigs([{
          id: crypto.randomUUID(), name: workspaceName, grid_template_id: "1x1",
          panes: [config], created_at: Date.now(),
        }]).restoredWorkspaceIds[0];
      }
    }
    if (!destination) throw new Error("trial_closed_tab_changed");
    await saveTrialRecoveredLayout();
    await acknowledgeTrialRecovery(closed);
    list.setActiveWorkspace(destination);
  } catch (error) {
    useTrialConversationStore.setState({ error: trialError(error) });
  } finally {
    recovering = false;
    finish();
    await refreshTrialWindow();
  }
}

export async function reopenTrialTab(closed: TrialClosedTab, place: AgentWirePlace) {
  try {
    await restoreTrialTab(closed, place);
    selectTrialTab(place, closed.tabId);
    return true;
  } catch (error) {
    useTrialConversationStore.setState({ error: trialError(error) });
    return false;
  } finally {
    await refreshTrialWindow();
  }
}

type ReopenPlacement = {
  workspaces: Workspace[];
  activeId: string | null;
  activePaneId: string | null;
  lastActivePaneId: string | null;
};

export function restoreOrdinaryClosedPane(
  { workspaces: ws, activeId: aid, activePaneId: apid, lastActivePaneId: lpid }: ReopenPlacement,
  setActiveWorkspace: ReturnType<typeof useWorkspaceListStore.getState>["setActiveWorkspace"],
  addPaneToWorkspaceWithOptions: ReturnType<typeof useWorkspaceLayoutStore.getState>["addPaneToWorkspaceWithOptions"],
  expected?: ClosedPaneEntry,
): void {
  // Peek first so the entry stays on the stack if there is nowhere to place it.
  const closedPane = peekClosedPane();
  if (!closedPane || (expected && expected !== closedPane)) return;
  const sourceWs = closedPane.workspaceId
    ? ws.find((workspace) => workspace.id === closedPane.workspaceId)
    : undefined;
  let targetWs = sourceWs ?? ws.find((workspace) => workspace.id === aid);
  if (!targetWs) {
    const createdId = createWorkspaceAtCwd(closedPane.cwd ?? "", { activate: true });
    targetWs = useWorkspaceListStore.getState().getWorkspace(createdId);
  }
  if (!targetWs) return;
  const targetIsActive = targetWs.id === aid;
  const targetLastPaneSession = targetIsActive
    ? null
    : useWorkspaceListStore.getState().lastActivePaneByWorkspace[targetWs.id] ?? null;
  const anchorPane = targetIsActive
    ? (targetWs.panes.find((pane) => paneContainsSession(pane, apid))
      ?? targetWs.panes.find((pane) => paneContainsSession(pane, lpid))
      ?? targetWs.panes[0])
    : (targetWs.panes.find((pane) => paneContainsSession(pane, targetLastPaneSession))
      ?? targetWs.panes[0]);
  if (!anchorPane) return;
  popClosedPane();
  if (!targetIsActive) setActiveWorkspace(targetWs.id);
  const launchEnv: Record<string, string> | undefined =
    closedPane.agentKind && closedPane.agentSessionId
      ? {
          MYCMUX_RESUME: closedPane.agentKind,
          MYCMUX_SESSION_ID: closedPane.agentSessionId,
          MYCMUX_AGENT_KIND: closedPane.agentKind,
        }
      : closedPane.restartEnv;
  addPaneToWorkspaceWithOptions(targetWs.id, anchorPane.id, "right", {
    agentId: "shell-starter",
    label: closedPane.label ?? undefined,
    labelSource: closedPane.labelSource,
    displayName: closedPane.displayName,
    displayNameSource: closedPane.displayNameSource,
    cwd: closedPane.cwd ?? undefined,
    agentKind: closedPane.agentKind ?? undefined,
    agentSessionId: closedPane.agentSessionId ?? undefined,
    launchEnv,
  });
}

let reopening = false;

export async function reopenClosedTrialWindow(): Promise<void> {
  if (reopening || isPreparingLayoutQuit()) return;
  reopening = true;
  try {
    if (!await refreshTrialWindow() || isPreparingLayoutQuit()) return;
    const selected = selectClosedTab();
    if (!selected) return;
    if (selected.kind === "recovery") {
      await reopenTrialRecovery(selected.entry);
      return;
    }
    const { workspaces, activeWorkspaceId, setActiveWorkspace } = useWorkspaceListStore.getState();
    const { activePaneId, lastActivePaneId } = useUiStore.getState();
    if (selected.kind === "normal") {
      restoreOrdinaryClosedPane(
        { workspaces, activeId: activeWorkspaceId, activePaneId, lastActivePaneId }, setActiveWorkspace,
        useWorkspaceLayoutStore.getState().addPaneToWorkspaceWithOptions, selected.entry,
      );
      return;
    }
    const { place } = selected.entry;
    const workspace = workspaces.find(item => item.id === place.workspaceId) ?? workspaces.find(item => item.id === activeWorkspaceId);
    const pane = workspace?.panes.find(item => item.id === place.paneId)
      ?? workspace?.panes.find(item => paneContainsSession(item, activePaneId))
      ?? workspace?.panes[0];
    if (!workspace || !pane) {
      useTrialConversationStore.setState({ error: "閉じたタブを開く表示場所がありません。" });
      return;
    }
    const restored = await reopenTrialTab(selected.entry, { workspaceId: workspace.id, paneId: pane.id });
    if (restored && workspace.id !== activeWorkspaceId) setActiveWorkspace(workspace.id);
  } finally {
    reopening = false;
  }
}
