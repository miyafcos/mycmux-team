import { applyNamingPatches, type NamingPatches } from "../lib/autoNameRecovery";
import { create } from "zustand";
import { v4 as uuid } from "uuid";
import type { Workspace, GridTemplateId, AgentSessionKind, PaneTab } from "../types";
import { normalizeReadableSplitColumns, reconcileSplitColumnsForPanes } from "../lib/layoutColumns";
import {
  columnDividerPinsMatch,
  columnWidthsMatch,
  fallbackColumns,
  reconcileLayoutMetrics,
  rowDividerPinsMatch,
  rowHeightsMatch,
  type SplitInsertHint,
} from "../lib/layoutMetrics";
import { adjacentWorkspace, lostLastWorkspaceTab } from "../lib/workspaceRemoval";
import { normalizeWorkspaceColor } from "../lib/workspaceColors";
import { isPreparingLayoutQuit } from "../lib/layoutQuit";
import { isGrokContinueCommand, isSpentGrokFork } from "../lib/grokFork";
import {
  PersistentLayoutValidationError,
  persistentLayoutEquals,
} from "../lib/persistentLayoutProjection";
import { useUiStore } from "./uiStore";
import { applyStructuralActivation } from "../lib/focusController";
import { useToastStore } from "./toastStore";
import { bump as bumpPaintStat } from "../lib/paintStats";
import { recordPerf } from "../lib/perfTimeline";
import { petAssignmentSettings, usePetSettingsStore } from "./petSettingsStore";
import { choosePetAssignment, drawPetAssignment, recordPetAssignmentPlan, updatePetAssignmentBag, type PetAssignmentBag } from "../lib/petAssignment";
import { buildWorkspaceRecord } from "./workspaceFactory";
import {
  assertExternalLayoutMutationAllowed,
  type LayoutMutationSource,
} from "./groupingRuntimeStore";
import { workspaceGroupingMutationCapability } from "./workspaceGroupingMutationCapability.internal";
import type { GroupingSelectionState } from "../components/layout/tabGroupingEngine";
import { isolateSubscribers } from "../lib/isolatedStoreListeners";
import { replacePtyReadOwners } from "../lib/ptyReadGeneration";

function workspaceContainsPane(workspace: Workspace | undefined, paneId: string | null): boolean {
  return Boolean(paneId && workspace?.panes.some((pane) => pane.id === paneId));
}

/** A pane owns a session id through its own pane session or any of its tabs. */
export function paneContainsSession(
  pane: { sessionId: string; tabs: { sessionId: string }[] },
  sessionId: string | null | undefined,
): boolean {
  return Boolean(
    sessionId
      && (pane.sessionId === sessionId || pane.tabs.some((tab) => tab.sessionId === sessionId)),
  );
}

export function workspaceContainsSession(
  workspace: Workspace | undefined,
  sessionId: string | null | undefined,
): boolean {
  return Boolean(workspace?.panes.some((pane) => paneContainsSession(pane, sessionId)));
}

function activeFocusTargetSignature(
  workspaces: Workspace[],
  activeWorkspaceId: string | null,
  activeSessionId: string | null,
): string {
  const workspace = workspaces.find((candidate) => candidate.id === activeWorkspaceId);
  const pane = activeSessionId
    ? workspace?.panes.find((candidate) =>
        candidate.sessionId === activeSessionId
        || candidate.tabs.some((tab) => tab.sessionId === activeSessionId),
      )
    : undefined;
  const activeTab = pane?.tabs.find((tab) => tab.id === pane.activeTabId);
  return JSON.stringify([
    activeWorkspaceId,
    pane?.id ?? null,
    activeTab?.id ?? null,
    activeTab?.sessionId ?? activeSessionId,
  ]);
}

function clearZoomIfMissingFromWorkspace(workspace: Workspace | undefined): void {
  const uiState = useUiStore.getState();
  if (uiState.zoomedPaneId && !workspaceContainsPane(workspace, uiState.zoomedPaneId)) {
    uiState.setZoomedPaneId(null);
  }
}

function normalizeSplitColumns(splitColumns: string[][], paneIds: string[]): string[][] {
  return reconcileSplitColumnsForPanes(normalizeReadableSplitColumns(splitColumns), paneIds);
}

function paneIdsChanged(previousPanes: Workspace["panes"], nextPanes: Workspace["panes"]): boolean {
  if (previousPanes.length !== nextPanes.length) return true;
  const previousPaneIds = new Set(previousPanes.map((pane) => pane.id));
  return nextPanes.some((pane) => !previousPaneIds.has(pane.id));
}

function splitColumnsChanged(previousColumns: string[][], nextColumns: string[][]): boolean {
  if (previousColumns.length !== nextColumns.length) return true;
  return previousColumns.some((previousColumn, columnIndex) => {
    const nextColumn = nextColumns[columnIndex];
    return previousColumn.length !== nextColumn.length
      || previousColumn.some((paneId, rowIndex) => paneId !== nextColumn[rowIndex]);
  });
}

export interface PaneAgentSessionPayload {
  claudeSessionId?: string;
  agentKind?: AgentSessionKind;
  agentSessionId?: string;
}

export interface PaneAgentSessionConflict {
  key: string;
  ownerSessionId: string;
  incomingSessionId: string;
}

export interface PaneAgentSessionUpdateResult {
  accepted: boolean;
  applied: boolean;
  conflict?: PaneAgentSessionConflict;
}

const reportedLiveAgentSessionConflicts = new Set<string>();

export function agentSessionIdentityKey(
  agentKind: AgentSessionKind | undefined,
  agentSessionId: string | undefined,
  claudeSessionId: string | undefined,
): string | null {
  const kind = agentKind ?? (claudeSessionId ? "claude" : undefined);
  const sessionId = agentSessionId ?? claudeSessionId;
  return kind && sessionId ? `${kind}:${sessionId}` : null;
}

function paneAgentSessionKey(pane: Workspace["panes"][number]): string | null {
  return agentSessionIdentityKey(pane.agentKind, pane.agentSessionId, pane.claudeSessionId);
}

function tabAgentSessionKey(tab: Workspace["panes"][number]["tabs"][number]): string | null {
  return agentSessionIdentityKey(tab.agentKind, tab.agentSessionId, tab.claudeSessionId);
}

function clearEndedGrokLaunch(target: Pick<PaneTab, "launchEnv" | "commandArgv">): void {
  const env = target.launchEnv;
  if (env?.MYCMUX_RESUME === "grok" || env?.MYCMUX_LAUNCH_TARGET === "grok-resume") {
    const kept = { ...env };
    if (kept.MYCMUX_RESUME === "grok") delete kept.MYCMUX_RESUME;
    if (kept.MYCMUX_LAUNCH_TARGET === "grok-resume") delete kept.MYCMUX_LAUNCH_TARGET;
    if (Object.keys(kept).length) target.launchEnv = kept;
    else delete target.launchEnv;
  }
  if (env?.MYCMUX_LAUNCH_TARGET !== "shell" && isGrokContinueCommand(target.commandArgv)) {
    delete target.commandArgv;
  }
}

interface AgentSessionFields extends Pick<PaneTab, "launchEnv" | "commandArgv"> {
  claudeSessionId?: string;
  agentKind?: AgentSessionKind;
  agentSessionId?: string;
}

/** A deleted key and an absent key both read as undefined, so === is enough. */
function sameAgentSessionFields(before: AgentSessionFields, after: AgentSessionFields): boolean {
  return before.claudeSessionId === after.claudeSessionId
    && before.agentKind === after.agentKind
    && before.agentSessionId === after.agentSessionId
    && before.launchEnv === after.launchEnv && before.commandArgv === after.commandArgv;
}

function findAgentSessionTarget(
  workspaces: Workspace[],
  terminalSessionId: string,
): Workspace["panes"][number] | Workspace["panes"][number]["tabs"][number] | null {
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === terminalSessionId);
      if (tab) return tab;
      if (pane.sessionId === terminalSessionId) return pane;
    }
  }
  return null;
}

function findOtherAgentSessionOwner(
  workspaces: Workspace[],
  key: string,
  incomingSessionId: string,
): string | null {
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      if (pane.tabs.length === 0) {
        if (pane.sessionId !== incomingSessionId && paneAgentSessionKey(pane) === key) {
          return pane.sessionId;
        }
        continue;
      }
      for (const tab of pane.tabs) {
        if (tab.sessionId !== incomingSessionId && tabAgentSessionKey(tab) === key) {
          return tab.sessionId;
        }
      }
    }
  }
  return null;
}

function reportLiveAgentSessionConflict(conflict: PaneAgentSessionConflict): void {
  const signature = `${conflict.key}|${conflict.ownerSessionId}|${conflict.incomingSessionId}`;
  if (reportedLiveAgentSessionConflicts.has(signature)) return;
  reportedLiveAgentSessionConflicts.add(signature);
  console.warn("[persist] rejected duplicate live agent session claim:", conflict);
  useToastStore
    .getState()
    .pushToast("同じ会話が別のタブにあるため、このタブの再開先には設定しませんでした。", "warning");
}

function clearReportedLiveAgentSessionConflicts(sessionId: string, key?: string | null): void {
  for (const signature of reportedLiveAgentSessionConflicts) {
    const [reportedKey, ownerSessionId, incomingSessionId] = signature.split("|");
    if ((key === undefined || key === null || reportedKey === key)
      && (ownerSessionId === sessionId || incomingSessionId === sessionId)) {
      reportedLiveAgentSessionConflicts.delete(signature);
    }
  }
}

export function __resetLiveAgentSessionConflictReporterForTests(): void {
  reportedLiveAgentSessionConflicts.clear();
}

function withWorkspacePanes(
  w: Workspace,
  panes: Workspace["panes"],
  splitColumns?: string[][],
  resetLayoutMetrics = false,
  insertHint?: SplitInsertHint,
): Workspace {
  const paneIds = panes.map((pane) => pane.id);
  const panesChanged = paneIdsChanged(w.panes, panes);
  const previousSplitColumns = fallbackColumns(w.splitColumns, w.panes.map((pane) => pane.id));
  const normalizedSplitColumns = normalizeSplitColumns(
    splitColumns ?? previousSplitColumns,
    paneIds,
  );
  const splitLayoutChanged = splitColumnsChanged(previousSplitColumns, normalizedSplitColumns);
  const layoutMetrics = reconcileLayoutMetrics(
    previousSplitColumns,
    w,
    normalizedSplitColumns,
    resetLayoutMetrics || panesChanged || splitLayoutChanged,
    insertHint,
  );
  return {
    ...w,
    panes,
    splitColumns: normalizedSplitColumns,
    ...(layoutMetrics ?? {}),
  };
}

interface CreateWorkspaceOptions {
  /** Publish both sides of a tab move together so observers always see one PTY owner. */
  remainingPanesByWorkspace?: ReadonlyMap<string, Workspace["panes"]>;
  nameSource?: "auto";
  id?: string;
  createdAt?: number;
  color?: string;
  columnWidths?: number[];
  rowHeightsPerCol?: number[][];
  columnDividerPins?: boolean[];
  rowDividerPinsPerCol?: boolean[][];
  activate?: boolean;
  pet?: string;
  /** Restore a saved assignment without consuming the saved cycle again. */
  restorePet?: boolean;
}

function resolveNewWorkspacePet(workspaces: readonly Workspace[], options?: CreateWorkspaceOptions): { petId?: string; bag?: PetAssignmentBag } {
  const settings = usePetSettingsStore.getState();
  const assignmentSettings = petAssignmentSettings(settings);
  const usedIds = workspaces.map((workspace) => workspace.pet);
  if (options && Object.prototype.hasOwnProperty.call(options, "pet")) {
    if (options.pet && settings.petCatalogLoaded && !settings.pets.some((pet) => pet.id === options.pet)) {
      return drawPetAssignment(assignmentSettings.candidateIds, usedIds, assignmentSettings.bag);
    }
    return { petId: options.pet };
  }
  return choosePetAssignment(assignmentSettings, usedIds);
}

type WorkspaceListSet = (
  partial: WorkspaceListState | Partial<WorkspaceListState> | ((
    state: WorkspaceListState,
  ) => WorkspaceListState | Partial<WorkspaceListState>),
) => void;

function persistentLayoutsEqualAtStoreBoundary(
  current: readonly Workspace[],
  next: readonly Workspace[],
): boolean {
  try {
    return persistentLayoutEquals(current, next);
  } catch (error) {
    if (!(error instanceof PersistentLayoutValidationError)) throw error;
    console.warn(`[workspaceListStore] ${error.message}`);
    return false;
  }
}

function commitLayoutMutation(
  set: WorkspaceListSet,
  mutate: (state: WorkspaceListState) => Partial<WorkspaceListState>,
  source: LayoutMutationSource = "workspace-action",
  authorizedInternalMutation = false,
  petAssignment?: { drawnBag?: PetAssignmentBag; preserve?: boolean },
): void {
  assertExternalLayoutMutationAllowed(source, authorizedInternalMutation);
  let before: Workspace[] | undefined;
  let after: Workspace[] | undefined;
  set((state) => {
    const patch = mutate(state);
    if (patch === state) return state;
    const nextWorkspaces = patch.workspaces ?? state.workspaces;
    if (nextWorkspaces === state.workspaces) return patch;
    before = state.workspaces;
    after = nextWorkspaces;
    if (persistentLayoutsEqualAtStoreBoundary(state.workspaces, nextWorkspaces)) return patch;
    return {
      ...patch,
      layoutRevision: (state.layoutRevision ?? 0) + 1,
    };
  });
  if (before && after) {
    const settings = usePetSettingsStore.getState();
    if (petAssignment?.preserve) {
      if (petAssignment.drawnBag) settings.setPetRandomBag(petAssignment.drawnBag);
    } else {
      const previousPets = new Map(before.map((workspace) => [workspace.id, workspace.pet]));
      const assignmentsChanged = before.length !== after.length || after.some((workspace) => !previousPets.has(workspace.id) || previousPets.get(workspace.id) !== workspace.pet);
      if (!assignmentsChanged && !petAssignment?.drawnBag) return;
      settings.setPetRandomBag(updatePetAssignmentBag(
        petAssignment?.drawnBag ?? settings.petRandomBag,
        petAssignmentSettings(settings).candidateIds,
        before,
        after,
        petAssignment?.drawnBag === undefined,
      ));
    }
  }
}

/**
 * Workspace List Store - Manages workspace CRUD and active selection
 * Separated from layout/panes to minimize re-renders
 */
interface WorkspaceListState {
  workspaces: Workspace[];
  layoutRevision: number;
  activeWorkspaceId: string | null;
  lastActivePaneByWorkspace: Record<string, string>;

  // Getters
  getActiveWorkspace: () => Workspace | undefined;
  getWorkspace: (id: string) => Workspace | undefined;

  // Workspace CRUD
  createWorkspace: (
    name: string,
    gridTemplateId: GridTemplateId,
    panes: Workspace["panes"],
    splitColumns: string[][],
    options?: CreateWorkspaceOptions,
  ) => Workspace;
  removeWorkspace: (id: string) => void;
  setActiveWorkspace: (id: string) => void;
  renameWorkspace: (id: string, name: string) => void;
  /** Only name metadata, with binding/source compare-and-set guards. */
  applyNamePatches: (patches: NamingPatches, acceptWorkspace?: (workspace: Workspace) => boolean) => ReadonlySet<string>;
  /** Set (or clear, with undefined) the Chrome-tab-group style workspace color. */
  setWorkspaceColor: (id: string, color: string | undefined) => void;
  setWorkspacePet: (id: string, pet: string | undefined) => void;
  rerollWorkspacePet: (id: string) => void;
  reconcileWorkspacePets: () => void;
  setWorkspaceStatus: (id: string, status: Workspace["status"]) => void;
  reorderWorkspaces: (fromIndex: number, toIndex: number) => void;
  setWorkspaceLayoutMetrics: (
    id: string,
    columnWidths?: number[],
    rowHeightsPerCol?: number[][],
    columnDividerPins?: boolean[],
    rowDividerPinsPerCol?: boolean[][],
  ) => void;

  // Internal update for layout store to modify panes
  _updateWorkspacePanes: (
    id: string,
    panes: Workspace["panes"],
    splitColumns?: string[][],
    resetLayoutMetrics?: boolean,
    /**
     * Where a new pane was cut from, when the caller knows. Without it the
     * reconciler has to guess, and a guess puts a left/up split on the wrong
     * side of the layout.
     */
    insertHint?: SplitInsertHint,
  ) => void;
  /** Atomic whole-layout replacement for a single layout mutation transaction. */
  _replaceWorkspaces: (
    workspaces: Workspace[],
    source?: LayoutMutationSource,
    capability?: unknown,
  ) => void;
  _restoreGroupingLayout: (
    workspaces: Workspace[],
    selection: GroupingSelectionState,
    source: LayoutMutationSource,
    capability?: unknown,
  ) => void;

  /**
   * Sync live agent session metadata (from Rust pty_metadata event) into
   * Pane.claudeSessionId / agentKind / agentSessionId so that toConfig() can
   * persist them. `sessionId` matches either pane.sessionId or any tab.sessionId.
   * Recovery clears the old identity with null. Only a confirmed exit consumes launch intent.
   */
  setPaneAgentSessionFromMetadata: (
    sessionId: string,
    payload: PaneAgentSessionPayload | null,
    reason?: "confirmed-exit",
  ) => PaneAgentSessionUpdateResult;
  setTabLastProcess: (sessionId: string, lastProcess: string | undefined) => void;
}

function reconcileWorkspaceList(state: WorkspaceListState, replacement: Workspace[]) {
  const previousById = new Map(state.workspaces.map(workspace => [workspace.id, workspace]));
  const retained = replacement.filter(workspace => !lostLastWorkspaceTab(previousById.get(workspace.id), workspace));
  const workspaces = retained.length === replacement.length ? replacement : retained;
  const nextIds = new Set(workspaces.map(workspace => workspace.id));
  const removed = state.workspaces.filter(workspace => !nextIds.has(workspace.id));
  const removedActive = removed.find(workspace => workspace.id === state.activeWorkspaceId);
  const activeWorkspaceId = removedActive
    ? adjacentWorkspace(state.workspaces, workspaces, removedActive.id)?.id ?? null
    : state.activeWorkspaceId;
  const lastActivePaneByWorkspace = removed.length
    ? Object.fromEntries(Object.entries(state.lastActivePaneByWorkspace).filter(([id]) => nextIds.has(id)))
    : state.lastActivePaneByWorkspace;

  return {
    patch: { workspaces, activeWorkspaceId, lastActivePaneByWorkspace },
    created: workspaces.filter(workspace => !previousById.has(workspace.id)),
    hasRemovals: removed.length > 0,
    activeRemoved: removedActive !== undefined,
  };
}

function syncFocusAfterWorkspaceRemoval(
  state: WorkspaceListState,
  change: ReturnType<typeof reconcileWorkspaceList>,
): void {
  if (!change.hasRemovals) return;
  const workspace = state.getActiveWorkspace();
  if (change.activeRemoved) {
    const remembered = workspace && change.patch.lastActivePaneByWorkspace[workspace.id];
    const session = remembered && workspaceContainsSession(workspace, remembered)
      ? remembered : workspace?.panes[0]?.sessionId ?? null;
    if (session === useUiStore.getState().activePaneId) useUiStore.getState().bumpFocusRevision();
    else applyStructuralActivation(session);
  }
  clearZoomIfMissingFromWorkspace(workspace);
}

export const useWorkspaceListStore = create<WorkspaceListState>((set, get) => ({
  workspaces: [],
  layoutRevision: 0,
  activeWorkspaceId: null,
  lastActivePaneByWorkspace: {},

  getActiveWorkspace: () => {
    const { workspaces, activeWorkspaceId } = get();
    return workspaces.find((w) => w.id === activeWorkspaceId);
  },

  getWorkspace: (id) => {
    return get().workspaces.find((w) => w.id === id);
  },

  createWorkspace: (name, gridTemplateId, panes, splitColumns, options) => {
    const previousActiveWorkspaceId = get().activeWorkspaceId;
    const id = options?.id ?? uuid();
    const normalizedSplitColumns = normalizeSplitColumns(splitColumns, panes.map((pane) => pane.id));
    const assignment = resolveNewWorkspacePet(get().workspaces, options);
    const workspace = buildWorkspaceRecord({
      id,
      name,
      nameSource: options?.nameSource,
      gridTemplateId,
      panes,
      splitColumns: normalizedSplitColumns,
      status: "running",
      createdAt: options?.createdAt ?? Date.now(),
      color: options?.color,
      pet: assignment.petId,
      columnWidths: options?.columnWidths,
      rowHeightsPerCol: options?.rowHeightsPerCol,
      columnDividerPins: options?.columnDividerPins,
      rowDividerPinsPerCol: options?.rowDividerPinsPerCol,
    });

    const before = get().workspaces;
    const remaining = options?.remainingPanesByWorkspace;
    const sources = remaining ? before.map(source => {
      const panes = remaining.get(source.id);
      if (!panes) return source;
      // Resolve unlisted panes in saved layouts before removing a column's listed pane.
      const columns = panes.length < source.panes.length
        ? reconcileSplitColumnsForPanes(source.splitColumns, source.panes.map(pane => pane.id))
        : undefined;
      return withWorkspacePanes(source, panes, columns);
    }) : before;
    const activeSessionId = useUiStore.getState().activePaneId;
    const sourceFocusChanged = sources !== before
      && activeFocusTargetSignature(before, previousActiveWorkspaceId, activeSessionId)
        !== activeFocusTargetSignature(sources, previousActiveWorkspaceId, activeSessionId);
    commitLayoutMutation(set, (state) => ({
      workspaces: [...sources, workspace],
      activeWorkspaceId: options?.activate === false ? state.activeWorkspaceId : id,
    }), "workspace-action", false, { drawnBag: assignment.bag, preserve: options?.restorePet });

    if (sourceFocusChanged || (options?.activate !== false && previousActiveWorkspaceId !== id)) {
      useUiStore.getState().bumpFocusRevision();
    }

    if (options?.activate !== false) {
      clearZoomIfMissingFromWorkspace(workspace);
    }

    return workspace;
  },

  removeWorkspace: (id) => {
    const state = get();
    const remaining = state.workspaces.filter(workspace => workspace.id !== id);
    const change = reconcileWorkspaceList(state, remaining);
    commitLayoutMutation(set, () => change.patch);
    syncFocusAfterWorkspaceRemoval(get(), change);
  },

  setActiveWorkspace: (id) => {
    assertExternalLayoutMutationAllowed("workspace-action");
    const state = get();
    recordPerf("workspace.switch.click", id);
    const workspace = state.workspaces.find((w) => w.id === id);
    if (workspace && state.activeWorkspaceId !== id) {
      bumpPaintStat("tab-switch");
    }
    const uiState = useUiStore.getState();
    // The dashboard clears the focus. The tab used before it is still the last one of the workspace left behind.
    const usedBefore = state.workspaces.find((w) => w.id === state.activeWorkspaceId)?.panes.some((pane) => (
      pane.tabs.some((tab) => tab.id === pane.activeTabId && tab.sessionId === uiState.lastActivePaneId)
    )) ? uiState.lastActivePaneId : null;
    const currentActivePaneId = uiState.activePaneId ?? usedBefore;
    let lastActivePaneByWorkspace = state.lastActivePaneByWorkspace;
    if (state.activeWorkspaceId && currentActivePaneId) {
      lastActivePaneByWorkspace = {
        ...lastActivePaneByWorkspace,
        [state.activeWorkspaceId]: currentActivePaneId,
      };
    }

    const recordedPaneId = lastActivePaneByWorkspace[id] ?? null;
    const recordedPaneIsValid = workspaceContainsSession(workspace, recordedPaneId);
    const nextActivePaneId = recordedPaneIsValid
      ? recordedPaneId
      : workspace?.panes[0]?.sessionId ?? null;

    if (recordedPaneId && !recordedPaneIsValid) {
      const { [id]: _stale, ...rest } = lastActivePaneByWorkspace;
      lastActivePaneByWorkspace = rest;
    }

    set({ activeWorkspaceId: id, lastActivePaneByWorkspace });
    if (state.activeWorkspaceId !== id) {
      useUiStore.getState().bumpFocusRevision();
    }
    applyStructuralActivation(nextActivePaneId);
    clearZoomIfMissingFromWorkspace(workspace);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(() => recordPerf("workspace.switch.painted", id)));
    }
  },

  applyNamePatches: (patches, acceptWorkspace) => {
    const applied = new Set<string>();
    commitLayoutMutation(set, state => {
      const eligible = patches.workspaces.filter(patch => {
        const workspace = state.workspaces.find(w => w.id === patch.id);
        return workspace && (!acceptWorkspace || acceptWorkspace(workspace));
      });
      const workspaces = applyNamingPatches(state.workspaces, { ...patches, workspaces: eligible });
      for (const workspace of workspaces) {
        const before = state.workspaces.find(w => w.id === workspace.id);
        if (before && (workspace.name !== before.name || workspace.nameSource !== before.nameSource)) applied.add(workspace.id);
      }
      return { workspaces };
    });
    return applied;
  },

  renameWorkspace: (id, name) => {
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map((w) =>
        w.id === id ? { ...w, name, nameSource: undefined } : w
      ),
    }));
  },

  setWorkspaceColor: (id, color) => {
    // Normalized on the way in so an unknown hex (hand-edited data.json, a
    // retired palette entry) can never reach the chrome.
    const normalized = normalizeWorkspaceColor(color);
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map((w) =>
        w.id === id ? { ...w, color: normalized } : w
      ),
    }));
  },

  setWorkspacePet: (id, pet) => {
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map((workspace) => workspace.id === id ? { ...workspace, pet } : workspace),
    }));
  },

  rerollWorkspacePet: (id) => {
    const workspaces = get().workspaces;
    const target = workspaces.find((workspace) => workspace.id === id);
    if (!target) return;
    const settings = petAssignmentSettings();
    const alternatives = settings.candidateIds.filter((petId) => petId !== target.pet);
    const assignment = drawPetAssignment(
      alternatives.length > 0 ? alternatives : settings.candidateIds,
      workspaces.filter((workspace) => workspace.id !== id).map((workspace) => workspace.pet),
      settings.bag,
    );
    commitLayoutMutation(set, () => ({
      workspaces: workspaces.map((workspace) => workspace.id === id ? { ...workspace, pet: assignment.petId } : workspace),
    }), "workspace-action", false, { drawnBag: assignment.bag });
  },

  reconcileWorkspacePets: () => {
    const settings = usePetSettingsStore.getState();
    if (!settings.petCatalogLoaded) return;
    const available = new Set(settings.pets.map((pet) => pet.id));
    const workspaces = [...get().workspaces];
    const assignmentSettings = petAssignmentSettings(settings);
    let bag = assignmentSettings.bag;
    let changed = false;
    for (let index = 0; index < workspaces.length; index++) {
      const workspace = workspaces[index];
      if (!workspace.pet || available.has(workspace.pet)) continue;
      const assignment = drawPetAssignment(assignmentSettings.candidateIds, workspaces.map((item) => item.pet), bag);
      bag = assignment.bag;
      workspaces[index] = { ...workspace, pet: assignment.petId };
      changed = true;
    }
    if (changed) commitLayoutMutation(set, () => ({ workspaces }), "workspace-action", false, { drawnBag: bag });
    else settings.setPetRandomBag(updatePetAssignmentBag(bag, assignmentSettings.candidateIds, workspaces, workspaces));
  },

  setWorkspaceStatus: (id, status) => {
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map((w) =>
        w.id === id ? { ...w, status } : w
      ),
    }));
  },

  reorderWorkspaces: (fromIndex, toIndex) => {
    if (isPreparingLayoutQuit()) return;
    commitLayoutMutation(set, (state) => {
      if (fromIndex === toIndex) return state;
      const next = [...state.workspaces];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return { workspaces: next };
    });
  },

  setWorkspaceLayoutMetrics: (
    id,
    columnWidths,
    rowHeightsPerCol,
    columnDividerPins,
    rowDividerPinsPerCol,
  ) => {
    if (isPreparingLayoutQuit()) return;
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map((w) => {
        if (w.id !== id) return w;
        const columns = fallbackColumns(w.splitColumns, w.panes.map((pane) => pane.id));
        // Pins address dividers between sizes, so they are only taken along
        // with sizes the axis actually accepted.
        const keepWidths = columnWidthsMatch(columns, columnWidths);
        const keepHeights = rowHeightsMatch(columns, rowHeightsPerCol);
        return {
          ...w,
          columnWidths: keepWidths ? columnWidths : undefined,
          rowHeightsPerCol: keepHeights ? rowHeightsPerCol : undefined,
          columnDividerPins: keepWidths && columnDividerPinsMatch(columns, columnDividerPins)
            ? columnDividerPins
            : undefined,
          rowDividerPinsPerCol: keepHeights && rowDividerPinsMatch(columns, rowDividerPinsPerCol)
            ? rowDividerPinsPerCol
            : undefined,
        };
      }),
    }));
  },

  _updateWorkspacePanes: (id, panes, splitColumns, resetLayoutMetrics = false, insertHint) => {
    const beforeState = get();
    const activeSessionId = useUiStore.getState().activePaneId;
    const beforeFocusTarget = activeFocusTargetSignature(
      beforeState.workspaces,
      beforeState.activeWorkspaceId,
      activeSessionId,
    );
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map(w => w.id === id ? withWorkspacePanes(w, panes, splitColumns, resetLayoutMetrics, insertHint) : w),
    }));
    const afterState = get();
    const afterFocusTarget = activeFocusTargetSignature(
      afterState.workspaces,
      afterState.activeWorkspaceId,
      useUiStore.getState().activePaneId,
    );
    if (beforeFocusTarget !== afterFocusTarget) {
      useUiStore.getState().bumpFocusRevision();
    }
  },

  _replaceWorkspaces: (replacement, source = "workspace-action", capability) => {
    const state = get();
    const change = reconcileWorkspaceList(state, replacement);
    const drawnBag = source === "grouping-commit" && change.created.length > 0
      ? recordPetAssignmentPlan(
          petAssignmentSettings(),
          state.workspaces.map(workspace => workspace.pet),
          change.created.map(workspace => workspace.pet),
        )
      : undefined;
    commitLayoutMutation(
      set,
      () => change.patch,
      source,
      capability === workspaceGroupingMutationCapability,
      { drawnBag },
    );
    syncFocusAfterWorkspaceRemoval(get(), change);
  },

  _restoreGroupingLayout: (workspaces, selection, source, capability) => {
    commitLayoutMutation(set, () => ({
      workspaces: structuredClone(workspaces),
      activeWorkspaceId: selection.activeWorkspaceId,
      lastActivePaneByWorkspace: {
        ...selection.lastActivePaneByWorkspace,
      },
    }), source, capability === workspaceGroupingMutationCapability);
  },

  setPaneAgentSessionFromMetadata: (sessionId, payload, reason) => {
    let result: PaneAgentSessionUpdateResult = { accepted: true, applied: false };
    commitLayoutMutation(set, (state) => {
      if (payload !== null) {
        const target = findAgentSessionTarget(state.workspaces, sessionId);
        const mergedKind = payload.agentKind ?? target?.agentKind;
        const mergedClaudeId = payload.claudeSessionId ?? target?.claudeSessionId;
        const mergedAgentId = payload.agentSessionId ?? target?.agentSessionId;
        const incomingKey = agentSessionIdentityKey(mergedKind, mergedAgentId, mergedClaudeId);
        if (incomingKey) {
          // Keep the established owner. Monitor metadata is heuristic and can
          // transiently point a live pane at a dormant pane's saved identity;
          // transferring ownership here would destroy the known-good marker.
          const ownerSessionId = findOtherAgentSessionOwner(state.workspaces, incomingKey, sessionId);
          if (ownerSessionId) {
            result = {
              accepted: false,
              applied: false,
              conflict: {
                key: incomingKey,
                ownerSessionId,
                incomingSessionId: sessionId,
              },
            };
            return state;
          }
        }
        if (!target) return state;
      }

      let mutated = false;
      let matched = false;
      const workspaces = state.workspaces.map((ws) => {
        let workspaceMutated = false;
        const panes = ws.panes.map((pane) => {
          const tabIdx = pane.tabs.findIndex((t) => t.sessionId === sessionId);
          const isPaneMatch = pane.sessionId === sessionId;
          if (tabIdx === -1 && !isPaneMatch) return pane;
          matched = true;

          const tabs = pane.tabs.map((tab, i) => {
            if (i !== tabIdx) return tab;
            if (payload === null) {
              const next = { ...tab };
              delete next.claudeSessionId;
              delete next.agentKind;
              delete next.agentSessionId;
              if (reason === "confirmed-exit") clearEndedGrokLaunch(next);
              return next;
            }
            const next = {
              ...tab,
              claudeSessionId: payload.claudeSessionId ?? tab.claudeSessionId,
              agentKind: payload.agentKind ?? tab.agentKind,
              agentSessionId: payload.agentSessionId ?? tab.agentSessionId,
            };
            // Run again, a Grok fork would fail on the id it already used. Without
            // the command, a restore resumes the tab like any saved conversation.
            if (isSpentGrokFork(next.commandArgv, next.agentSessionId)) delete next.commandArgv;
            return next;
          });

          // Mirror the live session onto the pane only when the matched tab is
          // active (or when the match was on pane.sessionId itself).
          const matchedTab = tabIdx >= 0 ? pane.tabs[tabIdx] : null;
          const tabChanged = matchedTab !== null
            && !sameAgentSessionFields(matchedTab, tabs[tabIdx]);
          const mirrorOntoPane =
            isPaneMatch || (matchedTab !== null && matchedTab.id === pane.activeTabId);

          let nextPane: typeof pane;
          if (!mirrorOntoPane) {
            nextPane = { ...pane, tabs };
          } else if (payload === null) {
            const cleared = { ...pane, tabs };
            delete cleared.claudeSessionId;
            delete cleared.agentKind;
            delete cleared.agentSessionId;
            if (reason === "confirmed-exit") clearEndedGrokLaunch(cleared);
            nextPane = cleared;
          } else {
            nextPane = {
              ...pane,
              tabs,
              claudeSessionId: payload.claudeSessionId ?? pane.claudeSessionId,
              agentKind: payload.agentKind ?? pane.agentKind,
              agentSessionId: payload.agentSessionId ?? pane.agentSessionId,
            };
          }
          // sysinfo re-reports the same identity every poll (5 s per session).
          // Rebuilding the array for an unchanged value would hand every
          // `workspaces` subscriber a fresh identity forever.
          if (!tabChanged && sameAgentSessionFields(pane, nextPane)) return pane;
          workspaceMutated = true;
          return nextPane;
        });
        if (!workspaceMutated) return ws;
        mutated = true;
        return { ...ws, panes };
      });
      // `applied` answers "is this identity now on the pane", which an
      // idempotent re-claim satisfies without rebuilding anything.
      result = { accepted: true, applied: matched };
      return mutated ? { workspaces } : state;
    }, "metadata");
    if (result.conflict) {
      reportLiveAgentSessionConflict(result.conflict);
    } else {
      const key = payload === null
        ? null
        : agentSessionIdentityKey(payload.agentKind, payload.agentSessionId, payload.claudeSessionId);
      clearReportedLiveAgentSessionConflicts(sessionId, key);
    }
    return result;
  },

  setTabLastProcess: (sessionId, lastProcess) => {
    const stale = (tab: PaneTab) => tab.sessionId === sessionId && tab.lastProcess !== lastProcess;
    if (!get().workspaces.some((ws) => ws.panes.some((pane) => pane.tabs.some(stale)))) return;
    commitLayoutMutation(set, (state) => ({
      workspaces: state.workspaces.map((ws) => ws.panes.some((pane) => pane.tabs.some(stale))
        ? { ...ws, panes: ws.panes.map((pane) => pane.tabs.some(stale)
          ? { ...pane, tabs: pane.tabs.map((tab) => stale(tab) ? { ...tab, lastProcess } : tab) }
          : pane) }
        : ws),
    }), "metadata");
  },
}));
// A throwing background listener must not stop the layout change that notified it half-way.
isolateSubscribers(useWorkspaceListStore, "workspaceList");

const ptyLayoutOwner = Symbol("local terminal layout");
function ownLayoutPtyReads(): void {
  const ids = new Set(useWorkspaceListStore.getState().workspaces.flatMap(workspace => workspace.panes.flatMap(pane =>
    pane.tabs.length ? pane.tabs.filter(tab => (!tab.type || tab.type === "terminal") && tab.lifecycle !== "declared")
      .map(tab => tab.sessionId).filter(Boolean) : [pane.sessionId].filter(Boolean))));
  replacePtyReadOwners(ptyLayoutOwner, ids);
}
ownLayoutPtyReads();
useWorkspaceListStore.subscribe((state, previous) => {
  if (state.workspaces !== previous.workspaces) ownLayoutPtyReads();
});

// A partial startup catalog cannot invalidate a saved external assignment.
usePetSettingsStore.subscribe((state, previous) => {
  if (state.pets !== previous.pets && state.petCatalogLoaded) {
    useWorkspaceListStore.getState().reconcileWorkspacePets();
  } else if (state.petDisabled !== previous.petDisabled) {
    const workspaces = useWorkspaceListStore.getState().workspaces;
    state.setPetRandomBag(updatePetAssignmentBag(state.petRandomBag, petAssignmentSettings(state).candidateIds, workspaces, workspaces));
  }
});
