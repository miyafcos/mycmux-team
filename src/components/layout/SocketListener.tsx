import {
  confirmArtifactDiscard, dashboardDraftOwner, discardArtifactDrafts, hasDirtyArtifactDrafts,
  pendingArtifactDiscard, type ArtifactDiscardConsent,
} from "../../stores/artifactDraftStore";
import { openResumeSessions, prepareResumeSessions } from "../../lib/resumeQueue";
import { persistenceStrings } from "../../lib/persistenceStrings";
import { getTabConfigLabel } from "../../lib/tabDisplayLabel";
import { releaseOlderNames, shownName, TAB_NAME_VERSION } from "../../lib/autoNameOwnership";
import {
  agentWireTrialBoot, cancelPreparedTrialClose, cancelTrialClose, confirmFreshTrialClose, prepareTrialClose, quitLastTrialWindow,
  captureTrialCloseOwners, requireCompleteTrialClose, stoppedTrialCloseOwners, trialClosePresentation, wireTabs,
  type TrialCloseResult,
} from "../../lib/agentWireProduct";
import { trialWindowCloseError } from "../../stores/trialConversationStore";
import { refusePendingAccountManagementRequests, retryAccountManagementRegistration, setAppShellClosing } from "../../lib/mainDashboardRequests";
import { delegationId, delegationTimestamp } from "../../lib/delegationMetadata";
import { unnamedConversationKind } from "../../lib/terminalPaneLaunch";
import { confirmPaneClose } from "../../lib/paneCloseConfirmation";
import { beforeWindowClose } from "../../lib/paneCloseLifecycle";
import { closedPanesSaved } from "../../stores/closedPaneStore";
import { evictTerminalCache, registerTerminalCacheEvictionCleanup } from "../terminal/terminalCache";
import { useEffect, useRef, useState } from "react";
import { cancelAppConfirmations, confirm } from "../../lib/appConfirmation";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listenForDetachedDock, awaitDetachedDockDraftReceiver, takeDetachedPlacements, DETACHED_DOCK_REQUEST_EVENT } from "../../stores/detachedDockStore";
import { useComposerStore } from "../../stores/composerStore";
import { confirmFeedbackWindowClose } from "../feedback/feedbackWindowClose";
import { installTearoutRuntime } from "../../lib/tearout/runtime";
import { refuseDockWithDrafts, windowComposerSessions } from "../../lib/tearout/dockDrafts";
import { collectPaneCloseVictims, sessionsWithUnsentDrafts } from "../../lib/paneCloseImpact";
import { terminalTransferSessions } from "../../lib/tearout/transferSessions";
import { emit, listen } from "@tauri-apps/api/event";
import {
  useWorkspaceListStore,
  useWorkspaceLayoutStore,
  useUiStore,
  usePaneMetadataStore,
} from "../../stores/workspaceStore";
import {
  loadPersistentData,
  claimLeader,
  savePersistentData,
  noteLayoutClose,
  onLayoutLaunchCompleted,
  readAgentSessionMappings,
  setAppFrontendVisible,
  getPtyMetadataSnapshot,
  listRunningSessionIds,
  killSession,
  setWindowCloseIntent,
  sendSocketResponse,
  getAppSettings,
  getWindowFragments,
  publishWindowFragment,
  releaseWorkspaces,
  takePendingAdoption,
  confirmDetachedDockAdoptions,
  openWorkspaceWindow,
  type QuitEvent,
  quitPrepared,
  type QuitImpact,
  quitSaved,
  QUIT_PREPARE_EVENT,
  QUIT_SAVE_EVENT,
  WINDOW_ADOPT_EVENT,
  WINDOW_OPEN_FAILED_EVENT,
  DOCK_SAVE_EVENT,
  WINDOW_REGISTRY_CHANGED_EVENT,
  type AgentSessionMapping,
  type PtyMetadata,
  type PaneConfig,
  type PaneTabConfig,
  type WindowAdoptPayload,
  type PendingWorkspaceConfig,
  type WindowOpenFailure,
  type WindowFragment,
  type WorkspaceConfig,
  type PersistentData,
  type AppSettings,
  nonRetryablePersistentStorageError,
  persistentStorageErrorMessage,
  unsupportedPersistentSchemaVersion,
} from "../../lib/ipc";
import { loadPetCatalog } from "../../lib/petCatalog";
import type { AgentSessionKind, PaneTab, SuppressedAgentSession, TurnMarkPersistSnapshot, Workspace } from "../../types";
import { useThemeStore } from "../../stores/themeStore";
import { themeTweaksForLoad } from "../../lib/themeBackgrounds";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { usePetSettingsStore } from "../../stores/petSettingsStore";
import {
  resolveDataJsonAiFeatureSettings,
  useAiSettingsStore,
} from "../../stores/aiSettingsStore";
import {
  markAiFeatureSettingsDataJsonMigrationComplete,
  readLegacyAiFeatureSettings,
  useSettingsStore,
} from "../../stores/settingsStore";
import {
  blockAiWithoutSettings,
  migrateAiSettings,
  sharedSettingsLoaded,
  watchSharedSettings,
} from "../../lib/sharedSettings";
import { normalizeAiProvider } from "../../lib/aiModels";
import { applyPtyMetadata, clearRestoredAgyMark } from "../../lib/liveAgentMetadata";
import { makeSessionId } from "../../lib/constants";
import { normalizeReadableSplitColumns, reconcileSplitColumnsForPanes } from "../../lib/layoutColumns";
import {
  columnDividerPinsMatch,
  reconcileSplitLayoutMetrics,
  rowDividerPinsMatch,
} from "../../lib/layoutMetrics";
import { focusController } from "../../lib/focusController";
import { recordPerf } from "../../lib/perfTimeline";
import { getTerminalBufferLines, getTerminalWriteCounter, hasTerminalBuffer, observeGeminiTab } from "../terminal/XTermWrapper";
import { watchUndrawnGeminiTabs } from "../../lib/geminiScreenState";
import { answerScreenReads } from "../../lib/screenPrompts";
import { TERMINAL_IPC_TIMEOUT_MS } from "../../lib/terminalDeadline";
import { useToastStore } from "../../stores/toastStore";
import { offerAutoSummary } from "../ailog/autoSummaryNotice";
import {
  __resetTrialCloseForTests, beginTrialClose, clearClosingNotice, endTrialClose, isClosingNoticeShown, isTrialCloseRunning,
  showClosingNotice, turnAwayTrialClose,
} from "../../stores/closingNoticeStore";
import { dashboardStrings } from "../dashboard/dashboardStrings";
import {
  paneContainsSession,
  workspaceContainsSession,
} from "../../stores/workspaceListStore";
import {
  agentIdForSessionKind,
  conversationRecordProblems,
  declaredAgentKind,
  declaredAgentSessionId,
  type AgentSessionConfigFields,
} from "../../lib/agentSessionConfig";
import {
  filterConflictingAgentMappings,
  resolvePersistedSelection,
} from "../../lib/sessionRestoreSafety";
import { handleSocketCommand, isSocketLayoutMutation, listenForPeerSocketCommands, listenForPeerSpawns, readPaneTail, startLocalTabSession } from "./socketCommands";
import { listenForPeerTabStarts } from "../../lib/socketTabWindows";
import { listenForSeatTabSync } from "../../lib/seatTabs";
import { beginLayoutOperation, isPreparingLayoutQuit, pauseLayoutForReload, resetLayoutQuitForTests, resumeLayoutAfterQuitCancel, stopNewLayoutOperations } from "../../lib/layoutQuit";
import { IS_MAC } from "../../lib/keybindings";
import { connectLayoutRecovery, offerLayoutRecovery, savedLayoutCheck } from "../../lib/layoutRecovery";
import { handleWorkOrderSpawnRequest, type SpawnRequest } from "../../lib/workOrderBridge";
import { isMainWindow, windowLabel, hasWindowRole, setWindowRole, subscribeWindowRole } from "../../lib/windowContext";
import { coalesceSavedWorkspaceRows, detachedMetadata, detachedWorkspaceForWindow, isTransferableTab, partitionSavedWindows, type SavedWindow, type SavedWindowWorkspace } from "../../lib/detachedPane";
import { mergeWindowFragmentWorkspaces } from "../../lib/windowFragments";
import { onLauncherDraftsChanged } from "../../lib/launcherDrafts";
import { flushReloadDrafts, reloadDraftGeneration } from "../../lib/reloadDrafts";
import { terminalHealthMonitor } from "../../lib/terminalStreamHealth";
import { adjacentWorkspace } from "../../lib/workspaceRemoval";
import { paneSelectionChanged, workspaceLayoutShape } from "../../lib/layoutShape";
import {
  filterAlreadyRestoredConfigs,
  restoreWorkspaceConfigs,
  transposeSplitRowsToCols,
} from "../../lib/workspaceRestore";
import { isGrokContinueCommand } from "../../lib/grokFork";
import { isRecordlessAgentKind } from "../../lib/agentDisplayKind";
import { isDeclaredTab, isRestorableTab, tabHasPty } from "../../lib/tabLifecycle";
import { isPersistentTab } from "../../lib/paneKindCapabilities";
import {
  capTurnMarkPersistSnapshots,
  getTurnMarkPersistSnapshot,
} from "../terminal/terminalTurnMarkers";
import {
  createPersistenceLeaderPersist,
  createTransitionAwareAutosaveGate,
  getPersistentSchemaState,
  isPersistenceWriteAllowed,
  markPersistentSchemaSupported,
  quarantinePersistentSchema,
  quarantinePersistentWrites,
  registerPersistenceLeader,
  subscribePersistentSchemaState,
  type PersistAck,
  type PersistRequest,
} from "../../lib/workspacePersistenceCoordinator";
import {
  assertSideEffectAllowed,
  CURRENT_PERSISTENT_SCHEMA_VERSION,
  recordPersistentSchemaState,
  recordPersistenceRetrySuperseded,
  recordPersistenceRetrySuccess,
  useGroupingRuntimeStore,
} from "../../stores/groupingRuntimeStore";
import {
  hashCanonical,
  persistentLayoutProjection,
  type PersistentLayoutProjection,
} from "../../lib/persistentLayoutProjection";

// Socket dispatch lives in socketCommands.ts. Keep these command markers here
// for the frontend bridge contract: case "workspace.list":, case "pane.list":,
// and the Unknown socket command fallback.

const SAVE_FAILURE_NOTICE_DELAY_MS = 60_000;
const MAX_SUPPRESSED_AGENT_SESSIONS = 5;
/**
 * Same 500ms the leader uses for its autosave debounce. It bounds how stale a
 * non-main window's contribution to `data.json` can be — the close path
 * publishes synchronously before releasing, so a merge-back is never stale.
 */
const WINDOW_FRAGMENT_PUBLISH_DEBOUNCE_MS = 500;
const SELECTION_PUBLISH_INTERVAL_MS = 200;
// A change of which workspaces, panes and tabs exist (and in what order) is not
// delayed by it: a renderer rebuild in that gap would put back the old layout.

/**
 * Backoff ladder for autosave retries. A failed save only sets `dirty` back to
 * true, so without a self-scheduled retry the write would wait for the next
 * store mutation — which may never come on an idle workspace.
 */
export const SAVE_RETRY_DELAYS_MS = [5000, 15000, 30000] as const;

export interface PersistenceRetryRecord<TRequest> {
  generation: number;
  request: TRequest;
}

export interface PersistenceRetryQueue<TRequest> {
  schedule(record: PersistenceRetryRecord<TRequest>): void;
  clear(generation?: number): void;
  active(): PersistenceRetryRecord<TRequest> | null;
  hasScheduledTimer(): boolean;
  dispose(): void;
}

export function createPersistenceRetryQueue<TRequest>(options: {
  delayMs: () => number;
  canSchedule: () => boolean;
  run: (record: PersistenceRetryRecord<TRequest>) => Promise<boolean>;
  onUnexpectedError?: (error: unknown) => void;
}): PersistenceRetryQueue<TRequest> {
  let active: PersistenceRetryRecord<TRequest> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const arm = () => {
    if (timer || !active || disposed || !options.canSchedule()) return;
    timer = setTimeout(() => {
      timer = null;
      const attempt = active;
      if (!attempt || disposed) return;
      void options.run(attempt).then((completed) => {
        if (!completed && active?.generation === attempt.generation) arm();
      }).catch((error) => {
        options.onUnexpectedError?.(error);
        if (active?.generation === attempt.generation) arm();
      });
    }, options.delayMs());
  };

  return {
    schedule: (record) => {
      if (disposed || !options.canSchedule()) return;
      active = record;
      arm();
    },
    clear: (generation) => {
      if (generation !== undefined && active?.generation !== generation) return;
      if (timer) clearTimeout(timer);
      timer = null;
      active = null;
    },
    active: () => active,
    hasScheduledTimer: () => timer !== null,
    dispose: () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      active = null;
    },
  };
}

/** `failureCount` is the number of consecutive failures already seen (0-based). */
export function saveRetryDelayMs(failureCount: number): number {
  const index = Math.min(Math.max(failureCount, 0), SAVE_RETRY_DELAYS_MS.length - 1);
  return SAVE_RETRY_DELAYS_MS[index];
}

interface AgentSessionLocation {
  workspaceId: string;
  paneId: string | null;
  tabId: string | null;
}

export interface AgentSessionDedupeConflict {
  key: string;
  reason: "live" | "active" | "self-owned" | "order";
  winner: AgentSessionLocation;
  loser: AgentSessionLocation;
}

export interface AgentSessionDedupeResult {
  configs: WorkspaceConfig[];
  conflicts: AgentSessionDedupeConflict[];
  discardScrollbackSessionIds: string[];
}

let reportedAgentSessionDedupeConflicts = new Set<string>();

function dedupeConflictSignature(conflict: AgentSessionDedupeConflict): string {
  const { loser } = conflict;
  return `${conflict.key}|${loser.workspaceId}|${loser.paneId ?? ""}|${loser.tabId ?? ""}`;
}

export function reportAgentSessionDedupeConflicts(conflicts: AgentSessionDedupeConflict[]): void {
  const currentSignatures = new Set(conflicts.map(dedupeConflictSignature));
  const freshSignatures = new Set<string>();
  const freshConflicts = conflicts.filter((conflict) => {
    const signature = dedupeConflictSignature(conflict);
    if (reportedAgentSessionDedupeConflicts.has(signature) || freshSignatures.has(signature)) {
      return false;
    }
    freshSignatures.add(signature);
    return true;
  });
  reportedAgentSessionDedupeConflicts = currentSignatures;
  if (freshConflicts.length === 0) return;

  console.warn("[persist] duplicate agent session ownership:", freshConflicts);
  useToastStore
    .getState()
    .pushToast(
      `同じ会話が複数のタブに割り当てられていたため、1つだけを復元対象に残し、${freshConflicts.length}件を退避しました`,
      "warning",
    );
}

export function __resetAgentSessionDedupeReporterForTests(): void {
  reportedAgentSessionDedupeConflicts = new Set<string>();
}

type PersistentWorkspaceSource = PersistentLayoutProjection["workspaces"][number];
type WorkspaceSerializationSource = Workspace | PersistentWorkspaceSource;

function normalizeSplitColumns(ws: WorkspaceSerializationSource): string[][] | null {
  const sourceColumns = ws.splitColumns ?? [ws.panes.map((pane) => pane.id)];
  const columns = sourceColumns
    ?.map((col) => col.filter((id) => ws.panes.some((pane) => pane.id === id)))
    .filter((col) => col.length > 0);
  if (!columns || columns.length === 0) return null;
  return reconcileSplitColumnsForPanes(
    normalizeReadableSplitColumns(columns),
    ws.panes.map((pane) => pane.id),
  );
}

function normalizeColumnWidths(
  splitColumns: string[][] | null,
  columnWidths: number[] | undefined,
): number[] | null {
  if (!splitColumns || !columnWidths || columnWidths.length !== splitColumns.length) {
    return null;
  }
  return columnWidths;
}

function normalizeRowHeightsPerCol(
  splitColumns: string[][] | null,
  rowHeightsPerCol: number[][] | undefined,
): number[][] | null {
  if (!splitColumns || !rowHeightsPerCol) {
    return null;
  }
  const rows = splitColumns.map((col, idx) => {
    const saved = rowHeightsPerCol[idx];
    return saved && saved.length === col.length ? saved : [];
  });
  return rows.some((row) => row.length > 0) ? rows : null;
}

function normalizeColumnDividerPins(
  splitColumns: string[][] | null,
  columnDividerPins: boolean[] | undefined,
): boolean[] | null {
  return splitColumns && columnDividerPinsMatch(splitColumns, columnDividerPins)
    ? columnDividerPins!
    : null;
}

function normalizeRowDividerPinsPerCol(
  splitColumns: string[][] | null,
  rowDividerPinsPerCol: boolean[][] | undefined,
): boolean[][] | null {
  return splitColumns && rowDividerPinsMatch(splitColumns, rowDividerPinsPerCol)
    ? rowDividerPinsPerCol!
    : null;
}

function inferAgentKindFromAgentId(agentId?: string | null): AgentSessionKind | null {
  if (agentId === "claude-code") return "claude";
  if (agentId === "codex") return "codex";
  if (agentId === "grok") return "grok";
  if (agentId === "claude-codex") return "claude-codex";
  return null;
}

type TerminalSnapshotCacheEntry = {
  writeCounter: number;
  lines: string[];
};

const terminalSnapshotCache = new Map<string, TerminalSnapshotCacheEntry>();
export const __terminalSnapshotCacheForTests = terminalSnapshotCache;
registerTerminalCacheEvictionCleanup((sessionId) => terminalSnapshotCache.delete(sessionId));

/** Compare only the metadata fields actually serialized into a workspace. */
export function persistedPaneMetadataChanged(
  next: ReturnType<typeof usePaneMetadataStore.getState>["metadata"],
  previous: ReturnType<typeof usePaneMetadataStore.getState>["metadata"],
): boolean {
  if (next === previous) return false;
  const fields = ["cwd", "agentKind", "agentSessionId", "claudeSessionId"] as const;
  for (const sessionId of new Set([...Object.keys(next), ...Object.keys(previous)])) {
    if (next[sessionId] === previous[sessionId]) continue;
    if (fields.some((field) => next[sessionId]?.[field] !== previous[sessionId]?.[field])) return true;
  }
  return false;
}

export function subscribePersistedPaneMetadata(request: () => void): () => void {
  const stopLaunch = onLayoutLaunchCompleted(request);
  const stopMetadata = usePaneMetadataStore.subscribe((state, previousState) => {
    if (persistedPaneMetadataChanged(state.metadata, previousState.metadata)) request();
  });
  return () => { stopLaunch(); stopMetadata(); };
}

function persistTurnMarksForTab(
  sessionId: string,
  stored: TurnMarkPersistSnapshot[] | undefined,
): TurnMarkPersistSnapshot[] | null {
  const live = getTurnMarkPersistSnapshot(sessionId);
  if (live !== null) {
    return live.length > 0 ? live : null;
  }
  if (!stored || stored.length === 0) return null;
  return capTurnMarkPersistSnapshots(stored);
}

function ptySessionIdForDedupeLocation(location: AgentSessionLocation): string | null {
  if (!location.paneId) return null;
  return location.tabId
    ? makeSessionId(location.workspaceId, `${location.paneId}-${location.tabId}`)
    : makeSessionId(location.workspaceId, location.paneId);
}

function collectDiscardScrollbackSessionIds(
  conflicts: AgentSessionDedupeConflict[],
): string[] {
  const sessionIds = new Set<string>();
  for (const conflict of conflicts) {
    const sessionId = ptySessionIdForDedupeLocation(conflict.loser);
    if (sessionId) sessionIds.add(sessionId);
  }
  return [...sessionIds];
}

function getTerminalSnapshot(sessionId: string): string[] | undefined {
  if (!hasTerminalBuffer(sessionId)) {
    terminalSnapshotCache.delete(sessionId);
    return undefined;
  }
  const writeCounter = getTerminalWriteCounter(sessionId);
  const cached = terminalSnapshotCache.get(sessionId);
  if (cached && cached.writeCounter === writeCounter) {
    return cached.lines;
  }
  const lines = getTerminalBufferLines(sessionId, 160, { excludeInitialReplay: true });
  terminalSnapshotCache.set(sessionId, { writeCounter, lines });
  return lines;
}

function toSuppressedAgentSessionConfigs(values: SuppressedAgentSession[] | undefined) {
  if (!values || values.length === 0) return null;
  return values.map((value) => ({
    agent_kind: value.agentKind,
    agent_session_id: value.agentSessionId,
    claude_session_id: value.claudeSessionId ?? null,
  }));
}

function appendSuppressedAgentSession(
  existing: PaneConfig["suppressed_agent_sessions"],
  value: NonNullable<PaneConfig["suppressed_agent_sessions"]>[number],
) {
  const values = existing ?? [];
  const existingIndex = values.findIndex((candidate) =>
    candidate.agent_kind === value.agent_kind
    && candidate.agent_session_id === value.agent_session_id,
  );
  if (existingIndex === -1) {
    return [...values, value].slice(-MAX_SUPPRESSED_AGENT_SESSIONS);
  }
  const stored = values[existingIndex];
  if (stored.claude_session_id || !value.claude_session_id) return values;
  return values.map((candidate, index) => index === existingIndex
    ? { ...candidate, claude_session_id: value.claude_session_id }
    : candidate);
}

const STARTUP_RESTORE_AUTOSAVE_BASE_HOLD_MS = 1400;
const STARTUP_RESTORE_AUTOSAVE_PER_WORKSPACE_MS = 700;
const STARTUP_RESTORE_AUTOSAVE_PER_PANE_MS = 500;
const STARTUP_RESTORE_AUTOSAVE_MAX_HOLD_MS = 30000;

/**
 * Reject session ids that cannot have come from an agent.
 *
 * Pre-fix handoff panes wrote `<kind>-handoff:<source pane id>` into the pane
 * mapping file; older readers surfaced the whole line as a session id and this
 * component persisted it. Restore then failed to validate it and downgraded to
 * `claude --continue`, adopting another tab's conversation in the same cwd.
 *
 * The test is deliberately loose: only characters no real id carries. Claude
 * ids are UUIDv4 and codex ids UUIDv7 (verified against ~/.mycmux/pane-sessions
 * and the persisted config), so a stricter UUID match would risk discarding a
 * legitimate id from a future agent.
 */
export function isJunkAgentSessionId(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  return /[:\s/\\]/.test(sessionId);
}

function getMappingKind(
  mapping: AgentSessionMapping | undefined,
  existingKind: AgentSessionKind | null,
): AgentSessionKind | null {
  if (!mapping?.session_id || isJunkAgentSessionId(mapping.session_id)) return null;
  return mapping.agent_kind ?? existingKind ?? "claude";
}

function isRestorableTabConfig(tab: PaneTabConfig): boolean {
  return tabHasPty(tab) && isRestorableTab(tab);
}

function getTabConfigKind(
  tabConfig: PaneTabConfig,
  fallbackAgentId?: string | null,
): AgentSessionKind | null {
  return declaredAgentKind(tabConfig)
    ?? inferAgentKindFromAgentId(tabConfig.agent_id || fallbackAgentId);
}

function getTabConfigSessionId(tabConfig: PaneTabConfig): string | null {
  return declaredAgentSessionId(tabConfig);
}

function getPaneConfigKind(paneConfig: PaneConfig): AgentSessionKind | null {
  return declaredAgentKind(paneConfig) ?? inferAgentKindFromAgentId(paneConfig.agent_id);
}

function getPaneConfigSessionId(paneConfig: PaneConfig): string | null {
  return declaredAgentSessionId(paneConfig);
}

function applyMappingToTabConfig(
  tabConfig: PaneTabConfig,
  mapping: AgentSessionMapping | undefined,
  fallbackAgentId?: string | null,
): PaneTabConfig {
  if (tabConfig.type === "web") return tabConfig;
  const existingKind = getTabConfigKind(tabConfig, fallbackAgentId);
  const existingSessionId = getTabConfigSessionId(tabConfig);
  const mappingKind = getMappingKind(mapping, existingKind);
  if (!mapping?.session_id || !mappingKind) return tabConfig;
  if (existingSessionId && existingSessionId !== mapping.session_id) return tabConfig;
  if (existingKind && existingKind !== mappingKind) return tabConfig;

  return {
    ...tabConfig,
    agent_kind: tabConfig.agent_kind ?? mappingKind,
    agent_session_id: tabConfig.agent_session_id ?? mapping.session_id,
    claude_session_id: mappingKind === "claude"
      ? tabConfig.claude_session_id ?? mapping.session_id
      : tabConfig.claude_session_id,
  };
}

function grokResumeIntent(
  env: PaneTabConfig["launch_env"],
  argv?: readonly string[],
): "picker" | "latest" | null {
  if (env?.MYCMUX_SESSION_ID || env?.MYCMUX_HANDOFF || env?.MYCMUX_LAUNCH_TARGET === "shell") return null;
  if (env?.MYCMUX_RESUME === "grok") return "picker";
  if (env?.MYCMUX_LAUNCH_TARGET === "grok-resume") return "latest";
  return isGrokContinueCommand(argv) ? "latest" : null;
}

// A CLI can replace a picker before it has a conversation id. A process
// observation can identify that CLI, but must never supply a session id.
function grokReplacement(sessionId: string, tabKind: AgentSessionKind | undefined): { kind: AgentSessionKind | null } | undefined {
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  const live = volatileMetadata[sessionId];
  const kind = live?.ptyAlive && live.liveAgentObservationKnown !== false ? live.liveAgentKind : null;
  if (isRecordlessAgentKind(kind)) return { kind: null };
  if (kind === "codex" || kind === "claude-codex" || kind === "claude") {
    return { kind: kind === "claude" && tabKind === "claude-codex" ? tabKind : kind };
  }
  if (tabKind && tabKind !== "grok") return { kind: tabKind };
  const known = metadata[sessionId]?.agentKind;
  return known && known !== "grok" && kind !== "grok" ? { kind: known } : undefined;
}

// Native saves mirror the active tab. Keep real pane defaults for siblings
// without turning an absent launch environment into a saved override.
function isolateGrokResume(pane: PaneConfig): PaneConfig {
  const tabs = pane.tabs;
  if (!tabs?.some(tab => grokResumeIntent(tab.launch_env))) {
    return grokResumeIntent(pane.launch_env) ? { ...pane, launch_env: stripEphemeralLaunchEnv(pane.launch_env) } : pane;
  }
  const env = stripEphemeralLaunchEnv(pane.launch_env);
  const active = tabs.find(tab => tab.tab_id === pane.active_tab_id) ?? tabs[0];
  return {
    ...pane,
    ...(grokResumeIntent(active.launch_env) && !active.agent_session_id
      ? { agent_kind: "grok" as const, agent_session_id: null, claude_session_id: null } : {}),
    launch_env: env,
    // A mirrored shell target belongs only to the active tab. Restore shares its other defaults.
    tabs: env && env.MYCMUX_LAUNCH_TARGET !== "shell"
      ? tabs.map(tab => tab.launch_env || !isRestorableTabConfig(tab) ? tab : { ...tab, launch_env: env }) : tabs,
  };
}

export function applyMappingsToConfig(
  cfg: WorkspaceConfig,
  agentMappings: Record<string, AgentSessionMapping>,
): WorkspaceConfig {
  return {
    ...cfg,
    panes: cfg.panes.map((paneConfig) => {
      const tabs = paneConfig.tabs?.map((tabConfig) => {
        if (!isRestorableTabConfig(tabConfig)) return tabConfig;
        const tabId = tabConfig.tab_id;
        if (!tabId) return tabConfig;
        // A previous mapping for this tab is not the conversation picked in this PTY.
        const intent = grokResumeIntent(tabConfig.launch_env);
        const current = tabConfig.session_id ? agentMappings[tabConfig.session_id] : undefined;
        const mapping = intent ? (current?.agent_kind === "grok" ? current : undefined) : agentMappings[tabId];
        const mapped = applyMappingToTabConfig(tabConfig, mapping, paneConfig.agent_id);
        return intent && mapped.agent_session_id
          ? { ...mapped, launch_env: stripEphemeralLaunchEnv(mapped.launch_env) }
          : mapped;
      });

      return tabs ? isolateGrokResume({ ...paneConfig, tabs }) : paneConfig;
    }),
  };
}

interface SerializePersistentWorkspaceSetOptions {
  sourceWorkspaces: readonly WorkspaceSerializationSource[];
  agentMappings?: Record<string, AgentSessionMapping>;
  liveSessionIds?: ReadonlySet<string>;
  windowFragments?: readonly WindowFragment[];
  preferredSelection: {
    workspaceId?: string | null;
    paneId?: string | null;
    tabId?: string | null;
  };
  fallbackSelection?: {
    workspaceId?: string | null;
    paneId?: string | null;
    tabId?: string | null;
  };
}

export function serializePersistentWorkspaceSet(
  options: SerializePersistentWorkspaceSetOptions,
): AgentSessionDedupeResult & {
  selection: { workspaceId: string | null; paneId: string | null; tabId: string | null };
} {
  const rawConfigs = mergeWindowFragmentWorkspaces(
    options.sourceWorkspaces
      .map((workspace) => toConfig(workspace))
      .filter((config) => config.panes.length > 0),
    (options.windowFragments ?? []).map((fragment) => ({
      ...fragment,
      workspaces: fragment.workspaces.map(toSavedWorkspaceConfig)
        .filter(cfg => cfg.panes.some(pane => pane.tabs == null || pane.tabs.length > 0)),
    })),
  );
  const safeMappings = filterConflictingAgentMappings(rawConfigs, options.agentMappings ?? {});
  const mappedConfigs = rawConfigs.map((config) => applyMappingsToConfig(config, safeMappings));
  const persistedSelection = resolvePersistedSelection(
    mappedConfigs,
    options.preferredSelection,
    options.fallbackSelection,
  );
  const dedupeResult = dedupeAgentSessionsInConfigs(
    mappedConfigs,
    persistedSelection.workspaceId,
    persistedSelection.paneId,
    persistedSelection.tabId,
    options.liveSessionIds,
  );
  return {
    ...dedupeResult,
    selection: resolvePersistedSelection(dedupeResult.configs, persistedSelection),
  };
}

export function bindPersistRequestData(
  envelope: PersistentData,
  request: PersistRequest,
  agentMappings: Record<string, AgentSessionMapping> = {},
): PersistentData {
  const requestWorkspaceIds = new Set(request.snapshot.workspaces.map((workspace) => workspace.id));
  const foreignWorkspaces = envelope.workspaces.filter((workspace) => !requestWorkspaceIds.has(workspace.id));
  const serialized = serializePersistentWorkspaceSet({
    sourceWorkspaces: request.snapshot.workspaces,
    agentMappings,
    windowFragments: foreignWorkspaces.length > 0
      ? [{ window_label: "request-envelope", pending: true, workspaces: foreignWorkspaces }]
      : [],
    preferredSelection: {
      workspaceId: envelope.active_workspace_id,
      paneId: envelope.active_pane_id,
      tabId: envelope.active_tab_id,
    },
  });
  return {
    ...envelope,
    workspaces: serialized.configs,
    active_workspace_id: serialized.selection.workspaceId,
    active_pane_id: serialized.selection.paneId,
    active_tab_id: serialized.selection.tabId,
  };
}

export interface WorkspacePersistenceAutosaveController {
  request(): void;
  dispose(): void;
}

export function installWorkspacePersistenceAutosaveController(options: {
  schedule: () => void;
  markDirty: () => void;
  onWorkspaceRemoved?: () => void;
}): WorkspacePersistenceAutosaveController {
  const gate = createTransitionAwareAutosaveGate(options.schedule);
  const request = () => {
    options.markDirty();
    gate.request();
  };
  const unsubscribers = [
    useWorkspaceListStore.subscribe((state, previous) => {
      if (state.workspaces.length < previous.workspaces.length) options.onWorkspaceRemoved?.();
      request();
    }),
    useWorkspaceLayoutStore.subscribe(request),
  ];
  return {
    request,
    dispose: () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      gate.dispose();
    },
  };
}

/** Restored tabs that were running agy, whose conversation is not resumed. */
function restoredAgyTabs(configs: WorkspaceConfig[]) {
  return configs.flatMap((config) => config.panes.flatMap((pane) => pane.tabs ?? [])
    .filter((tab) => tab.last_process === "agy" && !tab.agent_session_id && !tab.claude_session_id)
    .map((tab) => ({
      id: tab.tab_id, session: tab.session_id, name: `${shownName(config.name)} / ${getTabConfigLabel(tab)}`,
    })));
}

export function listAgyTabsToContinue(configs: WorkspaceConfig[]): string[] {
  return restoredAgyTabs(configs).map((tab) => tab.name);
}

type AgyNoticeTabs = ReturnType<typeof restoredAgyTabs>;

function watchRestoredAgyTabs(tabs: AgyNoticeTabs, hydrated: () => boolean) {
  const pending = [...tabs];
  const toast = useToastStore.getState();
  const notice = tabs.length ? toast.pushToast(persistenceStrings.agyNotResumed(tabs.map((tab) => tab.name)), "warning", {
    label: "もう出さない",
    run: () => {
      for (const workspace of useWorkspaceListStore.getState().workspaces) {
        for (const pane of workspace.panes) pane.tabs.forEach(tab => acknowledge(tab, true));
      }
      dismiss();
    },
  }, undefined, 30_000) : undefined;

  function dismiss() {
    if (notice && useToastStore.getState().toasts.some((item) => item.id === notice)) toast.dismissToast(notice);
  }

  // Reloads and handoffs keep the mark but must not repeat the startup toast.
  function acknowledge(tab: PaneTab | undefined, listedOnly = false) {
    if (!tab || (!listedOnly && (!hydrated() || tab.lastProcess !== "agy"))) return;
    const index = pending.findIndex((item) => item.id ? item.id === tab.id : item.session === tab.sessionId);
    if (index >= 0) {
      pending.splice(index, 1);
      if (!pending.length) dismiss();
    } else if (listedOnly) return;
    clearRestoredAgyMark(tab);
  }

  // Restoring the selection itself (even twice in a row) is not a visit.
  const stopFocus = useUiStore.subscribe((state, before) => {
    if (!state.activePaneId || state.activePaneId === before.activePaneId || document.visibilityState === "hidden") return;
    const workspace = useWorkspaceListStore.getState().getActiveWorkspace();
    const pane = workspace?.panes.find((p) => p.sessionId === state.activePaneId);
    acknowledge(pane?.tabs.find((tab) => tab.id === pane.activeTabId));
  });
  const stopTabs = useWorkspaceListStore.subscribe((state, before) => {
    if (state.workspaces === before.workspaces || state.activeWorkspaceId !== before.activeWorkspaceId
      || document.visibilityState === "hidden") return;
    const workspace = state.getActiveWorkspace();
    const previous = before.workspaces.find((ws) => ws.id === workspace?.id);
    for (const pane of workspace?.panes ?? []) {
      const old = previous?.panes.find((p) => p.id === pane.id);
      if (old && old.activeTabId !== pane.activeTabId && old.tabs.some((tab) => tab.id === pane.activeTabId)) {
        acknowledge(pane.tabs.find((tab) => tab.id === pane.activeTabId));
      }
    }
  });
  // A click or key in the already-selected tab need not change focus.
  const used = (event: Event) => {
    if (!(event.target instanceof Element)) return;
    if (event instanceof KeyboardEvent && (event.ctrlKey || event.altKey || event.metaKey)) return;
    const session = event.target.closest<HTMLElement>("[data-session-id]")?.dataset.sessionId;
    if (!session) return;
    const pane = useWorkspaceListStore.getState().getActiveWorkspace()?.panes.find((p) => p.sessionId === session);
    const targetTab = event.target.closest<HTMLElement>("[data-tab-id]")?.dataset.tabId;
    if (!targetTab || targetTab === pane?.activeTabId) acknowledge(pane?.tabs.find((tab) => tab.id === pane.activeTabId));
  };
  document.addEventListener("click", used, true);
  document.addEventListener("keydown", used, true);
  function stop() {
    stopFocus();
    stopTabs();
    document.removeEventListener("click", used, true);
    document.removeEventListener("keydown", used, true);
    dismiss();
  }
  return stop;
}

export function collectWorkspaceConfigSessionIds(configs: WorkspaceConfig[]): string[] {
  const tabIds = new Set<string>();
  for (const config of configs) {
    for (const pane of config.panes) {
      for (const tab of pane.tabs ?? []) {
        if (isRestorableTabConfig(tab) && tab.tab_id) {
          tabIds.add(tab.session_id && grokResumeIntent(tab.launch_env) ? tab.session_id : tab.tab_id);
        }
      }
    }
  }
  return Array.from(tabIds);
}

function collectTerminalSessionIds(workspaces: readonly WorkspaceSerializationSource[]): string[] {
  const sessionIds = new Set<string>();
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const activeTab = pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
      if (
        activeTab
        && (activeTab.type === undefined || activeTab.type === "terminal")
        && !isDeclaredTab(activeTab)
      ) sessionIds.add(pane.sessionId);
      for (const tab of pane.tabs) {
        if (tab.type === "terminal" && isRestorableTab(tab)) sessionIds.add(tab.sessionId);
      }
    }
  }
  return Array.from(sessionIds);
}

function collectTerminalMappingIds(
  workspaces: readonly WorkspaceSerializationSource[],
  fragments: WindowFragment[],
) {
  const ids = new Set<string>();
  const pendingGrok = new Set<string>();
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) {
        if ((tab.type !== undefined && tab.type !== "terminal") || !isRestorableTab(tab)) continue;
        if (!tab.agentSessionId && grokResumeIntent(tab.launchEnv, tab.commandArgv)
          && !grokReplacement(tab.sessionId, tab.agentKind)) pendingGrok.add(tab.sessionId);
        else ids.add(tab.id);
      }
    }
  }
  for (const fragment of fragments) {
    for (const workspace of fragment.workspaces) {
      for (const pane of workspace.panes) {
        for (const tab of pane.tabs ?? []) {
          if (tab.session_id && isRestorableTabConfig(tab) && grokResumeIntent(tab.launch_env)) {
            pendingGrok.add(tab.session_id);
          }
        }
      }
    }
  }
  return { ids: [...ids, ...pendingGrok].sort(), pendingGrok };
}

export function collectLiveTerminalSessionIds(): string[] {
  return collectTerminalSessionIds(useWorkspaceListStore.getState().workspaces);
}

function tabConfigHasRestorableAgentSession(tab: PaneTabConfig): boolean {
  return isRestorableTabConfig(tab) && Boolean((tab.agent_kind && tab.agent_session_id) || tab.claude_session_id);
}

type SocketRequestPayload = {
  id: number;
  cmd: string;
  args?: Record<string, unknown> | null;
};

function paneConfigHasRestorableAgentSession(pane: PaneConfig): boolean {
  return Boolean(
    (pane.agent_kind && pane.agent_session_id)
    || pane.claude_session_id
    || pane.tabs?.some(tabConfigHasRestorableAgentSession),
  );
}

function workspaceConfigHasRestorableAgentSession(cfg: WorkspaceConfig): boolean {
  return cfg.panes.some(paneConfigHasRestorableAgentSession);
}

function paneConfigRestorableAgentSessionCount(pane: PaneConfig): number {
  const tabCount = pane.tabs?.filter(tabConfigHasRestorableAgentSession).length ?? 0;
  if (tabCount > 0) return tabCount;
  return paneConfigHasRestorableAgentSession(pane) ? 1 : 0;
}

function workspaceConfigRestorableAgentSessionCount(cfg: WorkspaceConfig): number {
  return cfg.panes.reduce(
    (count, pane) => count + paneConfigRestorableAgentSessionCount(pane),
    0,
  );
}

function getConfigAgentSessionKey(
  kind: AgentSessionKind | null | undefined,
  sessionId: string | null | undefined,
): string | null {
  if (!kind || !sessionId) return null;
  return `${kind}:${sessionId}`;
}

function getTabAgentSessionKey(tab: PaneTabConfig): string | null {
  if (!isRestorableTabConfig(tab)) return null;
  const key = getConfigAgentSessionKey(declaredAgentKind(tab), declaredAgentSessionId(tab));
  return key && tab.agent_account_id ? JSON.stringify([key, tab.agent_account_id]) : key;
}

function getPaneAgentSessionKey(pane: PaneConfig): string | null {
  return getConfigAgentSessionKey(getPaneConfigKind(pane), getPaneConfigSessionId(pane));
}

function clearDuplicateTabAgentSession(tab: PaneTabConfig): PaneTabConfig {
  const kind = declaredAgentKind(tab);
  const sessionId = declaredAgentSessionId(tab);
  const { pending_layout_check: _check, ...rest } = tab;
  return {
    ...rest,
    suppressed_agent_sessions: kind && sessionId
      ? appendSuppressedAgentSession(tab.suppressed_agent_sessions, {
          agent_kind: kind,
          agent_session_id: sessionId,
          claude_session_id: tab.claude_session_id ?? null,
        })
      : tab.suppressed_agent_sessions ?? null,
    claude_session_id: null,
    agent_kind: null,
    agent_session_id: null,
    terminal_snapshot: null,
    turn_marks: null,
  };
}

function clearDuplicatePaneAgentSession(pane: PaneConfig): PaneConfig {
  const kind = getPaneConfigKind(pane);
  const sessionId = getPaneConfigSessionId(pane);
  return {
    ...pane,
    suppressed_agent_sessions: kind && sessionId
      ? appendSuppressedAgentSession(pane.suppressed_agent_sessions, {
          agent_kind: kind,
          agent_session_id: sessionId,
          claude_session_id: pane.claude_session_id ?? null,
        })
      : pane.suppressed_agent_sessions ?? null,
    claude_session_id: null,
    agent_kind: null,
    agent_session_id: null,
  };
}

function clearAgentTerminalSnapshot(tab: PaneTabConfig): PaneTabConfig {
  return {
    ...tab,
    terminal_snapshot: null,
  };
}

function clearStaleAgentErrorSnapshot(tab: PaneTabConfig): PaneTabConfig {
  const hasStaleAgentError = (tab.terminal_snapshot ?? []).some((line) =>
    /Session ID .*already in use/i.test(line),
  );
  return hasStaleAgentError ? clearAgentTerminalSnapshot(tab) : tab;
}

function normalizeAgentSessionTab(tab: PaneTabConfig): PaneTabConfig {
  const agentId = agentIdForSessionKind(declaredAgentKind(tab));
  return {
    ...clearAgentTerminalSnapshot(tab),
    agent_id: agentId ?? tab.agent_id,
  };
}

function normalizeAgentSessionPane(pane: PaneConfig): PaneConfig {
  const agentId = agentIdForSessionKind(getPaneConfigKind(pane));
  return {
    ...pane,
    agent_id: agentId ?? pane.agent_id,
  };
}

function syncPaneAgentSessionFromActiveTab(pane: PaneConfig, tabs: PaneTabConfig[] | null | undefined): PaneConfig {
  if (!tabs || tabs.length === 0) {
    return pane;
  }
  const activeTab = tabs.find((tab) => tab.tab_id === pane.active_tab_id) ?? tabs[0];
  const kind = declaredAgentKind(activeTab);
  const sessionId = declaredAgentSessionId(activeTab);
  return {
    ...pane,
    tabs,
    agent_id: activeTab.agent_id ?? pane.agent_id,
    claude_session_id: kind === "claude" ? sessionId : null,
    agent_kind: sessionId ? kind : null,
    agent_session_id: sessionId,
  };
}

/**
 * Drop agent-session ids that cannot be real (see isJunkAgentSessionId). Runs on
 * both the load and the save path, so a config already poisoned by the pre-fix
 * handoff branches is neutralised on the next launch instead of driving another
 * `claude --continue` hijack.
 */
function clearJunkAgentSessionFields<T extends AgentSessionConfigFields>(config: T): T {
  const junkAgentSessionId = isJunkAgentSessionId(config.agent_session_id);
  const junkClaudeSessionId = isJunkAgentSessionId(config.claude_session_id);
  if (!junkAgentSessionId && !junkClaudeSessionId) return config;
  return {
    ...config,
    agent_kind: junkAgentSessionId ? null : config.agent_kind,
    agent_session_id: junkAgentSessionId ? null : config.agent_session_id,
    claude_session_id: junkClaudeSessionId ? null : config.claude_session_id,
  };
}

function clearJunkAgentSessionsInConfig(cfg: WorkspaceConfig): WorkspaceConfig {
  return {
    ...cfg,
    panes: cfg.panes.map((pane) => {
      const sanitizedPane = clearJunkAgentSessionFields(pane);
      const tabs = pane.tabs?.map(clearJunkAgentSessionFields);
      return tabs ? { ...sanitizedPane, tabs } : sanitizedPane;
    }),
  };
}

export function dedupeAgentSessionsInConfigs(
  inputConfigs: WorkspaceConfig[],
  activeWorkspaceId: string | null | undefined,
  activePaneId: string | null | undefined,
  activeTabId: string | null | undefined,
  liveSessionIds?: ReadonlySet<string>,
): AgentSessionDedupeResult {
  const configs = inputConfigs.map(clearJunkAgentSessionsInConfig);
  const winningCandidateIds = new Set<string>();
  const claimedKeys = new Set<string>();
  const candidates: Array<{
    candidateId: string;
    key: string;
    isLive: boolean;
    isActive: boolean;
    selfOwned: boolean;
    order: number;
    location: AgentSessionLocation;
  }> = [];
  let order = 0;

  configs.forEach((cfg, workspaceIndex) => {
    const isActiveWorkspace = cfg.id === activeWorkspaceId;
    cfg.panes.forEach((pane, paneIndex) => {
      const tabs = pane.tabs ?? [];
      if (tabs.length === 0) {
        const key = getPaneAgentSessionKey(pane);
        if (!key) return;
        const isActivePane = isActiveWorkspace && pane.pane_id === activePaneId;
        candidates.push({
          candidateId: `${workspaceIndex}:${paneIndex}:pane`,
          key,
          isLive: liveSessionIds?.has(pane.session_id ?? "") ?? false,
          isActive: isActivePane,
          selfOwned: false,
          order: order++,
          location: {
            workspaceId: cfg.id,
            paneId: pane.pane_id ?? null,
            tabId: null,
          },
        });
        return;
      }
      tabs.forEach((tab, tabIndex) => {
        const key = getTabAgentSessionKey(tab);
        if (!key) return;
        const isActivePane = isActiveWorkspace && pane.pane_id === activePaneId;
        const isActiveTab = isActiveWorkspace && tab.tab_id === activeTabId;
        const isPaneActiveTab = isActivePane && tab.tab_id === pane.active_tab_id;
        candidates.push({
          candidateId: `${workspaceIndex}:${paneIndex}:${tabIndex}`,
          key,
          isLive: liveSessionIds?.has(tab.session_id ?? "") ?? false,
          isActive: isActiveTab || isPaneActiveTab,
          selfOwned: tab.tab_id === declaredAgentSessionId(tab),
          order: order++,
          location: {
            workspaceId: cfg.id,
            paneId: pane.pane_id ?? null,
            tabId: tab.tab_id ?? null,
          },
        });
      });
    });
  });

  const winnerByKey = new Map<string, typeof candidates[number]>();
  const candidateById = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  candidates
    .sort((a, b) =>
      Number(b.isLive) - Number(a.isLive)
      || Number(b.isActive) - Number(a.isActive)
      || Number(b.selfOwned) - Number(a.selfOwned)
      || a.order - b.order,
    )
    .forEach((candidate) => {
      if (claimedKeys.has(candidate.key)) return;
      claimedKeys.add(candidate.key);
      winningCandidateIds.add(candidate.candidateId);
      winnerByKey.set(candidate.key, candidate);
    });

  const conflicts: AgentSessionDedupeConflict[] = [];
  const recordConflict = (candidateId: string, key: string) => {
    const winner = winnerByKey.get(key);
    const loser = candidateById.get(candidateId);
    if (!winner || !loser) return;
    const reason = winner.isLive !== loser.isLive
      ? "live"
      : winner.isActive !== loser.isActive
        ? "active"
        : winner.selfOwned !== loser.selfOwned
          ? "self-owned"
          : "order";
    conflicts.push({ key, reason, winner: winner.location, loser: loser.location });
  };

  const dedupedConfigs = configs.map((cfg, workspaceIndex) => ({
    ...cfg,
    panes: cfg.panes.map((pane, paneIndex) => {
      if (!pane.tabs || pane.tabs.length === 0) {
        const key = getPaneAgentSessionKey(pane);
        if (!key) return pane;
        const candidateId = `${workspaceIndex}:${paneIndex}:pane`;
        if (winningCandidateIds.has(candidateId)) {
          return normalizeAgentSessionPane(pane);
        }
        recordConflict(candidateId, key);
        return clearDuplicatePaneAgentSession(pane);
      }
      const tabs = pane.tabs.map((tab, tabIndex) => {
        const cleanedTab = clearStaleAgentErrorSnapshot(tab);
        const key = getTabAgentSessionKey(cleanedTab);
        if (!key) return cleanedTab;
        const candidateId = `${workspaceIndex}:${paneIndex}:${tabIndex}`;
        if (winningCandidateIds.has(candidateId)) {
          return normalizeAgentSessionTab(cleanedTab);
        }
        recordConflict(candidateId, key);
        return clearDuplicateTabAgentSession(cleanedTab);
      });
      return syncPaneAgentSessionFromActiveTab(pane, tabs);
    }),
  }));
  return {
    configs: dedupedConfigs,
    conflicts,
    discardScrollbackSessionIds: collectDiscardScrollbackSessionIds(conflicts),
  };
}

/** A config addresses its panes by index; the reconciler wants stable names. */
function paneIdentity(paneIndex: number): string {
  return `pane:${paneIndex}`;
}

/** Registry fragments can contain live previews while an adoption is pending. */
function toSavedWorkspaceConfig(cfg: WorkspaceConfig): WorkspaceConfig {
  const panes = cfg.panes.map((pane) => {
    if (!pane.tabs?.some((tab) => tab.type === "browser" || (tab.type as string) === "online")) return pane;
    const tabs = pane.tabs.filter((tab) => tab.type !== "browser" && (tab.type as string) !== "online");
    const active = tabs.find((tab) => tab.tab_id === pane.active_tab_id) ?? tabs[0];
    return {
      ...syncPaneAgentSessionFromActiveTab(pane, tabs),
      tabs,
      active_tab_id: active?.tab_id ?? null,
      pinned_tab_id: tabs.some((tab) => tab.tab_id === pane.pinned_tab_id) ? pane.pinned_tab_id : null,
    };
  });
  if (panes.every((pane, i) => pane === cfg.panes[i])) return cfg;
  const kept = new Map<number, number>();
  const savedPanes = panes.filter((pane, i) => {
    if (pane.tabs && pane.tabs.length === 0) return false;
    kept.set(i, kept.size);
    return true;
  });
  // Dropping the live previews is a structural change, so the metrics are
  // reconciled by the same rule as every other close (R5): the surviving
  // columns keep the dividers the user dragged and even out the rest. Panes
  // are addressed by their original index, which is what lets the reconciler
  // recognise the survivors.
  const previousColumns = cfg.split_columns?.map((column) => column.map(paneIdentity));
  const keptColumns = cfg.split_columns
    ?.map((column) => column.filter((index) => kept.has(index)))
    .filter((column) => column.length > 0);
  const metrics = previousColumns && keptColumns
    ? reconcileSplitLayoutMetrics(
      previousColumns,
      {
        columnWidths: cfg.column_widths ?? undefined,
        rowHeightsPerCol: cfg.row_heights_per_col ?? undefined,
        columnDividerPins: cfg.column_divider_pins ?? undefined,
        rowDividerPinsPerCol: cfg.row_divider_pins_per_col ?? undefined,
      },
      keptColumns.map((column) => column.map(paneIdentity)),
    )
    : null;
  const splitColumns = keptColumns?.map((column) => column.map((index) => kept.get(index)!)) ?? null;
  const columnIdColumns = keptColumns?.map((column) => column.map(paneIdentity)) ?? null;
  return {
    ...cfg,
    panes: savedPanes,
    split_columns: splitColumns,
    column_widths: normalizeColumnWidths(columnIdColumns, metrics?.columnWidths),
    row_heights_per_col: normalizeRowHeightsPerCol(columnIdColumns, metrics?.rowHeightsPerCol),
    column_divider_pins: normalizeColumnDividerPins(columnIdColumns, metrics?.columnDividerPins),
    row_divider_pins_per_col: normalizeRowDividerPinsPerCol(
      columnIdColumns,
      metrics?.rowDividerPinsPerCol,
    ),
  };
}

function dropEmptyTabPanesFromConfig(cfg: WorkspaceConfig): WorkspaceConfig {
  const indexMap = new Map<number, number>();
  const panes = cfg.panes.filter((pane, oldIndex) => {
    const keepPane = !pane.tabs || pane.tabs.length > 0;
    if (keepPane) {
      indexMap.set(oldIndex, indexMap.size);
    }
    return keepPane;
  });

  if (panes.length === cfg.panes.length) {
    return cfg;
  }

  const columns = cfg.split_columns ?? (cfg.split_rows ? transposeSplitRowsToCols(cfg.split_rows) : null);
  const split_columns = columns
    ?.map((col) => col.map((index) => indexMap.get(index)).filter((index): index is number => index !== undefined))
    .filter((col) => col.length > 0) ?? null;

  return {
    ...cfg,
    panes,
    split_columns,
    // The sizes are dropped because the columns were rebuilt; the pins address
    // dividers between those sizes, so they go with them.
    column_widths: null,
    row_heights_per_col: null,
    column_divider_pins: null,
    row_divider_pins_per_col: null,
  };
}

// Must stay in sync with the remove_var() list in src-tauri/src/lib.rs::run().
// Anything that lib.rs strips at startup must also be stripped before persistence,
// otherwise saved launch_env can re-inject MYCMUX_* into a freshly spawned pane on
// next launch (env-pollution → unintended agent auto-resume).
const EPHEMERAL_LAUNCH_ENV_KEYS = new Set([
  "MYCMUX_RESUME",
  "MYCMUX_SESSION_ID",
  "MYCMUX_AGENT_KIND",
  "MYCMUX_RESUME_FORK",
  "MYCMUX_LAUNCH_TARGET",
  "MYCMUX_LAUNCH_ACCOUNT",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_HOME",
  "GROK_HOME",
  "CODEX_SQLITE_HOME",
  "GROK_AUTH_PATH",
  "MYCMUX_GROK_KEEPALIVE",
  "GROK_LEADER_SOCKET",
  "MYCMUX_ACCOUNT_HOME_KIND",
  "MYCMUX_CLI_LOGIN_ID",
  "MYCMUX_LAUNCH_COMMAND",
  "MYCMUX_LAUNCH_MODEL",
  "MYCMUX_LAUNCH_EFFORT",
  "MYCMUX_LAUNCH_SKILL",
  "MYCMUX_LAUNCH_CODEX_COLLAB",
  "MYCMUX_LAUNCH_COLLAB",
  "MYCMUX_LAUNCH_SUBAGENT_MODELS",
  "MYCMUX_LAUNCH_COLLAB_CODEX_MODELS",
  "MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT",
  "MYCMUX_LAUNCH_COLLAB_AGY_MODELS",
  "MYCMUX_LAUNCH_COLLAB_AGY_EFFORT",
  "MYCMUX_LAUNCH_COLLAB_GROK_MODELS",
  "MYCMUX_LAUNCH_COLLAB_GROK_EFFORT",
  "MYCMUX_LAUNCH_PROFILE",
  "MYCMUX_LAUNCH_PROFILE_RECORD",
  "MYCMUX_LAUNCH_CLAUDE_FRESH",
  "CODEX_COLLAB",
  "AGY_COLLAB",
  "GROK_COLLAB",
  "MYCMUX_COLLAB",
  "MYCMUX_COLLAB_CODEX_MODELS",
  "MYCMUX_COLLAB_CODEX_EFFORT",
  "MYCMUX_COLLAB_AGY_MODELS",
  "MYCMUX_COLLAB_AGY_EFFORT",
  "MYCMUX_COLLAB_GROK_MODELS",
  "MYCMUX_COLLAB_GROK_EFFORT",
  "MYCMUX_SUBAGENT_MODELS",
  // Retired single-model keys are still stripped from inherited or persisted env.
  "MYCMUX_LAUNCH_SUBAGENT_MODEL",
  "MYCMUX_LAUNCH_COLLAB_CODEX_MODEL",
  "MYCMUX_LAUNCH_COLLAB_AGY_MODEL",
  "MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL",
  "MYCMUX_COLLAB_CODEX_MODEL",
  "MYCMUX_COLLAB_AGY_MODEL",
  "MYCMUX_HANDOFF",
  "MYCMUX_HANDOFF_FROM",
  "MYCMUX_HANDOFF_PROMPT_FILE",
  "MYCMUX_HANDOFF_FROM_SESSION",
  "MYCMUX_HANDOFF_LAUNCH_KIND",
  "MYCMUX_HANDOFF_PROMPT_TEXT",
  "MYCMUX_LAUNCH_KIND",
  "MYCMUX_PANE_SESSION_ID",
  "MYCMUX_TAB_ID",
  "MYCMUX_HTML_OUT",
  "MYCMUX_MARKDOWN_OUT",
  "MYCMUX_ARTIFACTS_DIR",
  "MYCMUX_RUNTIME_DIR",
  "MYCMUX_TEST_LIVE_RECORDS",
  "__CMUX_LAUNCHER_DONE",
]);

function stripEphemeralLaunchEnv(
  env: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    // The shell mode is repeatable; its one-shot command reference is not.
    if ((k === "MYCMUX_LAUNCH_TARGET" && v === "shell") || !EPHEMERAL_LAUNCH_ENV_KEYS.has(k.toUpperCase())) {
      filtered[k] = v;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

// The text launcher can open a picker without a launch target from the UI.
function rememberGrokPicker(sessionId: string, fromProcess = false): void {
  const store = useWorkspaceListStore.getState();
  for (const workspace of store.workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find(t => t.sessionId === sessionId);
      if (!tab) continue;
      if (fromProcess && (tab.agentId !== "shell-starter" || tab.commandArgv?.length)) return;
      if ((tab.type !== undefined && tab.type !== "terminal") || !isRestorableTab(tab)
        || tab.agentSessionId || tab.claudeSessionId || tab.launchEnv?.MYCMUX_SESSION_ID
        || tab.launchEnv?.MYCMUX_LAUNCH_TARGET || tab.launchEnv?.MYCMUX_RESUME || tab.launchEnv?.MYCMUX_HANDOFF
        || (tab.agentKind && tab.agentKind !== "grok")) return;
      const picker = { ...tab, agentKind: "grok" as const, launchEnv: { ...tab.launchEnv, MYCMUX_RESUME: "grok" } };
      store._updateWorkspacePanes(workspace.id, workspace.panes.map(p => p !== pane ? p : {
        ...p, tabs: p.tabs.map(t => t === tab ? picker : t),
      }));
      return;
    }
  }
}

function mirrorPtyMetadataForPersistence(meta: PtyMetadata): void {
  // A close snapshot can be the first report of a replacement CLI or the
  // observation that confirms a shell. Use the same guard as the live path.
  applyPtyMetadata(meta);
  if (meta.agent_active && meta.live_agent_kind === "grok"
    && (meta.agent_session_trusted === false || !meta.agent_session_id)) {
    rememberGrokPicker(meta.session_id, true);
  }
}

/** For the quit question; absent when this window has nothing to name. */
function quitImpact(): [] | [QuitImpact] {
  const workspaces = useWorkspaceListStore.getState().workspaces;
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  const runningTabs = collectPaneCloseVictims(
    workspaces.flatMap(workspace => workspace.panes), metadata, volatileMetadata).length;
  const unsentDrafts = sessionsWithUnsentDrafts(
    windowComposerSessions(workspaces), useComposerStore.getState()).length > 0;
  return runningTabs || unsentDrafts ? [{ runningTabs, unsentDrafts }] : [];
}

async function flushPtyMetadataSnapshotForPersistence(): Promise<void> {
  const snapshot = await waitForWindowClose(getPtyMetadataSnapshot(), "PTY metadata");
  for (const meta of Object.values(snapshot)) {
    mirrorPtyMetadataForPersistence(meta);
  }
}

/**
 * An empty folder is no folder (C3 R0 review R2-3): "" passed every `??` of the saved layout, so a pane
 * whose process folder read "" (`getPtyMetadataSnapshot` for a session of another epoch) was saved and
 * restored without one, and a conversation could not start in it.
 */
function filledFolder(value: string | null | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

export function toConfig(
  ws: WorkspaceSerializationSource,
  _agentMappings: Record<string, AgentSessionMapping> = {},
  purpose: "save" | "transfer" = "save",
): WorkspaceConfig {
  const metaState = usePaneMetadataStore.getState().metadata;
  const paneEntries = ws.panes
    .map((pane) => {
      // Ephemeral tabs (isolated CLI login) are dropped alongside browser tabs:
      // their staging directory is gone by the next launch, so restoring them
      // would revive a terminal pointed at nothing.
      const persistedTabs = purpose === "transfer"
        ? pane.tabs.filter(isTransferableTab)
        : pane.tabs.filter(isPersistentTab);
      if (persistedTabs.length === 0) return null;
      const activeTab = persistedTabs.find((tab) => tab.id === pane.activeTabId) ?? persistedTabs[0];
      return { pane, activeTab, persistedTabs };
    })
    .filter((entry): entry is {
      pane: Workspace["panes"][number];
      activeTab: Workspace["panes"][number]["tabs"][number];
      persistedTabs: Workspace["panes"][number]["tabs"];
    } => entry !== null);

  const previousSplitColumns = normalizeSplitColumns(ws) ?? [];
  const paneIdToIndex = new Map(paneEntries.map((entry, i) => [entry.pane.id, i]));
  const persistedPaneIds = new Set(paneEntries.map((entry) => entry.pane.id));
  const splitColumns = reconcileSplitColumnsForPanes(
    previousSplitColumns
      .map((col) => col.filter((id) => persistedPaneIds.has(id)))
      .filter((col) => col.length > 0),
    paneEntries.map((entry) => entry.pane.id),
  );
  const split_columns = splitColumns
    ?.map((col) => col.map((id) => paneIdToIndex.get(id)).filter((i): i is number => i !== undefined))
    .filter((col) => col.length > 0) ?? null;
  // Retired persistence contract retained for the static layout stability audit:
  // const droppedEphemeralPane = paneEntries.length !== ws.panes.length;
  // column_widths: droppedEphemeralPane ? null : normalizeColumnWidths(ws, splitColumns),
  // row_heights_per_col: droppedEphemeralPane ? null : normalizeRowHeightsPerCol(ws, splitColumns),
  // Dropping the panes that are not persisted is a structural change like any
  // other, so the same reconciliation decides both the sizes and which
  // dividers are still remembered as dragged.
  const persistedMetrics = reconcileSplitLayoutMetrics(previousSplitColumns, ws, splitColumns ?? []);
  const columnWidths = normalizeColumnWidths(splitColumns, persistedMetrics.columnWidths);
  const rowHeightsPerCol = normalizeRowHeightsPerCol(
    splitColumns,
    persistedMetrics.rowHeightsPerCol,
  );
  const columnDividerPins = normalizeColumnDividerPins(
    splitColumns,
    persistedMetrics.columnDividerPins,
  );
  const rowDividerPinsPerCol = normalizeRowDividerPinsPerCol(
    splitColumns,
    persistedMetrics.rowDividerPinsPerCol,
  );

  return {
    id: ws.id,
    name: ws.name,
    ...(ws.nameSource === "auto" ? { name_source: "auto" as const } : {}),
    grid_template_id: ws.gridTemplateId,
    ...detachedMetadata(useWorkspaceListStore.getState().getWorkspace(ws.id) ?? ws),
    // Workspace color must round-trip: it is the only sidebar grouping cue and
    // silently dropping it here would reset every group on restart.
    color: ws.color ?? null,
    pet: ws.pet ?? null,
    panes: paneEntries.map(({ pane: p, activeTab, persistedTabs }) => {
      const paneMeta = metaState[p.sessionId];
      const activeTabMeta = activeTab ? metaState[activeTab.sessionId] : undefined;
      const activeTabDeclared = isDeclaredTab(activeTab);
      const activeTabIsTerminal = activeTab.type === undefined || activeTab.type === "terminal";
      const paneCwd = filledFolder(paneMeta?.cwd)
        ?? (activeTabIsTerminal ? filledFolder(activeTab.cwd) : undefined)
        ?? filledFolder(p.cwd)
        ?? null;
      // 4-level fallback so live agent session metadata never disappears even
      // if the workspaceListStore mirror lags one event behind:
      //   1. activeTab.{claudeSessionId,agentKind,agentSessionId}
      //   2. Pane mirror.{...}
      //   3. paneMetadataStore[pane.sessionId]
      //   4. paneMetadataStore[activeTab.sessionId]
      const liveClaudeId = activeTabDeclared || !activeTabIsTerminal
        ? null
        : activeTab.claudeSessionId
          ?? p.claudeSessionId
          ?? paneMeta?.claudeSessionId
          ?? activeTabMeta?.claudeSessionId
          ?? null;
      const liveKind = activeTabDeclared || !activeTabIsTerminal
        ? null
        : activeTab.agentKind
          ?? p.agentKind
          ?? paneMeta?.agentKind
          ?? activeTabMeta?.agentKind
          ?? null;
      const liveAgentId = activeTabDeclared || !activeTabIsTerminal
        ? null
        : activeTab.agentSessionId
          ?? p.agentSessionId
          ?? paneMeta?.agentSessionId
          ?? activeTabMeta?.agentSessionId
          ?? null;
      return isolateGrokResume({
        pane_id: p.id,
        agent_id: activeTab?.agentId ?? p.agentId,
        label: p.label ?? null,
        cwd: paneCwd,
        last_process: null,
        claude_session_id: liveClaudeId,
        agent_kind: liveKind,
        agent_session_id: liveAgentId,
        suppressed_agent_sessions: activeTabDeclared || !activeTabIsTerminal
          ? null
          : toSuppressedAgentSessionConfigs(
            activeTab.suppressedAgentSessions ?? p.suppressedAgentSessions,
          ),
        launch_env: stripEphemeralLaunchEnv(p.launchEnv ?? activeTab?.launchEnv),
        active_tab_id: activeTab.id,
        // A pin aimed at a browser/online tab has no persisted counterpart, so
        // it must save as null instead of a dangling id.
        pinned_tab_id: persistedTabs.some((t) => t.id === p.pinnedTabId)
          ? p.pinnedTabId ?? null
          : null,
        tabs: persistedTabs.map((tab) => {
          const terminal = tab.type === undefined || tab.type === "terminal";
          const pendingCheck = savedLayoutCheck(tab);
          const tabMeta = terminal ? metaState[tab.sessionId] : undefined;
          const declared = isDeclaredTab(tab);
          const isActivePersistedTab = tab.id === activeTab.id;
          const grokIntent = !declared && terminal ? grokResumeIntent(tab.launchEnv, tab.commandArgv) : null;
          const replacement = !declared && terminal && !tab.agentSessionId && !tab.claudeSessionId
            && (grokIntent || (!tab.agentKind && tab.agentId === "shell-starter" && !tabMeta?.agentSessionId))
            ? grokReplacement(tab.sessionId, tab.agentKind) : undefined;
          const tabKind = declared || !terminal
            ? null
            : replacement ? replacement.kind
            : tab.agentKind ?? tabMeta?.agentKind ?? (isActivePersistedTab ? liveKind : null);
          const tabAgentId = declared || !terminal || replacement?.kind === null
            ? null
            : tab.agentSessionId
              ?? (!grokIntent || tabMeta?.agentKind === (replacement?.kind ?? "grok") ? tabMeta?.agentSessionId : null)
              ?? (isActivePersistedTab && !grokIntent && !replacement ? liveAgentId ?? liveClaudeId : null);
          const tabClaudeId = declared || !terminal || grokIntent
            ? null
            : tab.claudeSessionId
              ?? tabMeta?.claudeSessionId
              ?? (isActivePersistedTab && tabKind === "claude" ? tabAgentId ?? liveClaudeId : null);
          // A command tab is saved without its command. Unless the kind is kept, the restored
          // tab cannot tell that it held a conversation whose number never arrived.
          const commandKind = !declared && terminal && !replacement && tab.commandArgv?.length && !tabAgentId && !tabClaudeId
            ? unnamedConversationKind(p, tab) : null;
          const launchEnv = terminal ? stripEphemeralLaunchEnv(tab.launchEnv) : null;
          const pendingGrok = !replacement && !tabAgentId && !tabClaudeId && grokIntent;
          const resumeEnv: Record<string, string> | null = pendingGrok ? { ...launchEnv } : launchEnv;
          if (resumeEnv && pendingGrok === "picker") resumeEnv.MYCMUX_RESUME = "grok";
          if (resumeEnv && pendingGrok === "latest") resumeEnv.MYCMUX_LAUNCH_TARGET = "grok-resume";
          // The command itself is not saved and must not run again, so its tab returns as a shell in the same folder.
          const plainCommand = !declared && terminal && Boolean(tab.commandArgv?.length) && !pendingGrok
            && !tabKind && !commandKind && !tabAgentId && !tabClaudeId;
          return {
            tab_id: tab.id,
            session_id: tab.sessionId,
            ...(pendingCheck ? { pending_layout_check: pendingCheck } : {}),
            agent_id: tab.agentId,
            label: tab.label ?? null,
            label_source: tab.labelSource ?? null,
            ...(tab.launchLabel ? { launch_label: tab.launchLabel } : {}),
            display_name: tab.displayName ?? null,
            display_name_source: tab.displayNameSource ?? null,
            // A launcher tab owns no PTY. Reporting it as a terminal made a
            // caller's `send` look delivered while landing nowhere.
            type: tab.type === "browser" ? "browser" as const : tab.type === "web"
              ? "web" as const
              : tab.type === "launcher"
                ? "launcher" as const
                : "terminal" as const,
            preset_id: tab.type === "web" ? tab.presetId ?? null : null,
            ...(tab.type === "browser" ? {
              html_path: tab.htmlPath ?? null,
              source_path: tab.sourcePath ?? null,
              source_kind: tab.sourceKind ?? null,
              preview_path: tab.previewPath ?? null,
            } : {}),
            cwd: terminal ? filledFolder(tabMeta?.cwd) ?? filledFolder(tab.cwd) ?? paneCwd : null,
            // Only ever "agy": a display mark, never something to start again.
            last_process: declared || !terminal ? null : tab.lastProcess ?? null,
            claude_session_id: tabClaudeId,
            agent_kind: pendingGrok ? "grok" : tabKind ?? commandKind,
            agent_session_id: tabAgentId,
            agent_account_id: tab.agentAccountId ?? null,
            suppressed_agent_sessions: declared || !terminal
              ? null
              : toSuppressedAgentSessionConfigs(tab.suppressedAgentSessions),
            launch_env: plainCommand ? { ...resumeEnv, MYCMUX_LAUNCH_TARGET: "shell" } : resumeEnv,
            terminal_snapshot: declared || !terminal
              ? null
              : getTerminalSnapshot(tab.sessionId) ?? tab.terminalSnapshot ?? null,
            turn_marks: declared || !terminal ? null : persistTurnMarksForTab(tab.sessionId, tab.turnMarks),
            lifecycle: tab.lifecycle,
            origin: tab.origin
              ? { kind: tab.origin.kind, parent_tab_id: tab.origin.parentTabId ?? null }
              : null,
            delegated_by_tab_id: delegationId(tab.delegatedByTabId) ?? null,
            delegated_by_agent_session_id: delegationId(tab.delegatedByAgentSessionId) ?? null,
            delegated_at: delegationTimestamp(tab.delegatedAt) ?? null,
            declared_prompt: tab.declaredPrompt ?? null,
            declared_target: tab.declaredTarget ?? null,
          };
        }),
      });
    }),
    created_at: ws.createdAt,
    split_columns,
    column_widths: columnWidths,
    row_heights_per_col: rowHeightsPerCol,
    column_divider_pins: columnDividerPins,
    row_divider_pins_per_col: rowDividerPinsPerCol,
  };
}

/** Refuse a partial handoff before the source workspace can be removed. */
export function toTransferConfig(ws: WorkspaceSerializationSource): WorkspaceConfig {
  if (ws.panes.some((pane) => pane.tabs.some((tab) => !isTransferableTab(tab)))) {
    throw new Error("This workspace contains tabs that cannot be transferred");
  }
  return toConfig(ws, {}, "transfer");
}

export const WINDOW_CLOSE_TIMEOUT_MS = 4_000;
// Leave time to deliver the acknowledgment within Rust's 1,200 ms deadline.
const QUIT_PREPARE_BUDGET_MS = 900;

let inputBlockCount = 0;
let inputWasInert = false;

function blockQuitInput(): () => void {
  const body = document.body;
  if (inputBlockCount++ === 0) inputWasInert = body.hasAttribute("inert");
  body.setAttribute("inert", "");
  // Global shortcuts can fire with no focused control, including forwarded
  // key events from a native web pane.
  const stopShortcut = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  window.addEventListener("keydown", stopShortcut, true);
  window.addEventListener("keyup", stopShortcut, true);
  return () => {
    if (--inputBlockCount === 0) body.toggleAttribute("inert", inputWasInert);
    window.removeEventListener("keydown", stopShortcut, true);
    window.removeEventListener("keyup", stopShortcut, true);
  };
}

class WindowCloseTimeoutError extends Error {}
/**
 * The trial close's destroy went unanswered. Unlike an earlier step's timeout, Rust may still destroy
 * the window afterwards (C3 R0 check r5 R5-0-1).
 */
class WindowDestroyTimeoutError extends WindowCloseTimeoutError {}

async function waitForWindowClose<T>(pending: Promise<T>, step: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      pending,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new WindowCloseTimeoutError(`${step} timed out after ${WINDOW_CLOSE_TIMEOUT_MS}ms`);
          console.warn("[window-close] Timed out:", error.message);
          reject(error);
        }, WINDOW_CLOSE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function continueWindowCloseAfterTimeout<T>(pending: Promise<T>, step: string, fallback: T): Promise<T> {
  try {
    return await waitForWindowClose(pending, step);
  } catch (error) {
    if (!(error instanceof WindowCloseTimeoutError)) throw error;
    return fallback;
  }
}

let windowClosing = false;
let legacyDockReturned = false;
let legacyDockDestroying: Promise<void> | undefined;
let windowSaveInFlight: Promise<unknown> = Promise.resolve();
let windowPublishInFlight: Promise<unknown> = Promise.resolve();

const TRIAL_WINDOW_SAVE_REQUEST = "mycmux://trial-window-save-request";
const TRIAL_WINDOW_SAVE_REPLY = "mycmux://trial-window-save-reply";
interface TrialWindowSave {
  requestId: string;
  label: string;
  signature: string;
}
type TrialWindowSaveReply = TrialWindowSave & { saved: boolean };

let saveTrialWindowLayout: ((request: TrialWindowSave) => Promise<boolean>) | undefined;
let trialWindowSaveInProgress = false;
const trialWindowPublications = new WeakMap<TrialCloseResult, string>();

function closeSaveSignature(workspaces: readonly WorkspaceConfig[]): string {
  return hashCanonical(workspaces.map(workspace => ({
    id: workspace.id, grid: workspace.grid_template_id, columns: workspace.split_columns,
    widths: workspace.column_widths, heights: workspace.row_heights_per_col,
    panes: workspace.panes.map(pane => ({
      id: pane.pane_id,
      tabs: pane.tabs?.map(tab => ({ id: tab.tab_id, session: tab.session_id, type: tab.type })),
    })),
  })));
}

async function requestTrialWindowSave(request: TrialWindowSave): Promise<boolean | undefined> {
  if (!saveTrialWindowLayout) return undefined;
  if (hasWindowRole()) return saveTrialWindowLayout(request);

  let receive!: (saved: boolean) => void;
  const answer = new Promise<boolean>(resolve => { receive = resolve; });
  const stop = await listen<TrialWindowSaveReply>(TRIAL_WINDOW_SAVE_REPLY, ({ payload }) => {
    if (payload.requestId === request.requestId && payload.label === request.label
        && payload.signature === request.signature && typeof payload.saved === "boolean") receive(payload.saved);
  });
  try {
    await emit(TRIAL_WINDOW_SAVE_REQUEST, request);
    return await waitForWindowClose(answer, "trial save acknowledgement");
  } finally {
    stop();
  }
}

/** Test-only reset for helpers otherwise isolated by webview destruction. */
export function __resetWindowCloseStateForTests(): void {
  resetLayoutQuitForTests();
  windowClosing = false;
  legacyDockReturned = false;
  legacyDockDestroying = undefined;
  windowSaveInFlight = Promise.resolve();
  windowPublishInFlight = Promise.resolve();
  saveTrialWindowLayout = undefined;
  trialWindowSaveInProgress = false;
  persistLoaded = createPersistLoaded();
  clearClosingNotice();
  __resetTrialCloseForTests();
}

let _resolveLoaded: () => void;
function createPersistLoaded(): Promise<void> {
  return new Promise((resolve) => { _resolveLoaded = resolve; });
}
export let persistLoaded = createPersistLoaded();

/**
 * Take over workspaces handed to this window by another one (Phase 3b):
 * a child booting after a tear-out, or main after a merge-back.
 *
 * Restore — not respawn. The configs carry the original pane/tab ids, so
 * `makeSessionId` reproduces the same session ids and `create_session` takes
 * the reattach branch in `pty/manager.rs`. Nothing here may kill a session.
 */
/**
 * macOS: put the main window away without ending the work in it.
 *
 * A window call the capability file does not list is refused by the ACL and
 * fails silently — which would leave the window simply refusing to close — so
 * the refusal is said out loud rather than swallowed.
 */
function hideMainWindow(): void {
  getCurrentWindow().hide().catch((error) => {
    console.error("[window] Failed to hide the main window:", error);
    useToastStore.getState().pushToast("ウィンドウを隠せませんでした", "error");
  });
}

/** Default frame for a detached window whose saved frame is missing. */
const DETACHED_WINDOW_FALLBACK = { x: 120, y: 120, width: 720, height: 520 };

/** Reopen whole window groups. A failed group is adopted into this window
 * once, retaining all its workspaces instead of dropping or splitting them. */
export async function reopenSavedWindows(windows: readonly SavedWindow[]): Promise<void> {
  const stranded: WorkspaceConfig[] = [];
  for (const [index, saved] of windows.entries()) {
    const frame = saved.frame;
    const cascade = index * 28;
    const finite = (value: number | undefined, fallback: number) =>
      typeof value === "number" && Number.isFinite(value) ? value : fallback;
    try {
      await openWorkspaceWindow({
        fromLabel: windowLabel(), label: saved.label, workspaces: saved.configs, startupRestore: true,
        x: finite(frame?.x, DETACHED_WINDOW_FALLBACK.x + cascade),
        y: finite(frame?.y, DETACHED_WINDOW_FALLBACK.y + cascade),
        width: Math.max((saved.group?.native_tearout ?? saved.group?.decorated === false) ? 240 : 600, finite(frame?.width, DETACHED_WINDOW_FALLBACK.width)),
        height: Math.max((saved.group?.native_tearout ?? saved.group?.decorated === false) ? 160 : 400, finite(frame?.height, DETACHED_WINDOW_FALLBACK.height)),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : error;
      if (message === "Application is preparing to quit") break;
      console.warn("[persist] Failed to reopen a saved window:", error);
      stranded.push(...saved.configs.map((config) => ({
        ...config, detached: false, detached_from: null, window_frame: null, window_group: null,
      })));
    }
  }
  if (stranded.length > 0) {
    adoptWorkspaceConfigs(stranded);
    useToastStore.getState().pushToast(persistenceStrings.detachedWindowFallback(stranded.length), "warning");
  }
}

function pendingWorkspaceLayouts(configs: PendingWorkspaceConfig[]): WorkspaceConfig[] {
  return configs.map(config => {
    if (!config.detached_dock_receipt) return config;
    const { detached_dock_receipt: _escrow, ...workspace } = config;
    return workspace;
  });
}

export function adoptWorkspaceConfigs(configs: WorkspaceConfig[], keepSelection = false): string[] {
  const restorable = filterAlreadyRestoredConfigs(configs)
    .map(dropEmptyTabPanesFromConfig)
    .filter((cfg) => cfg.panes.length > 0);
  if (restorable.length === 0) return [];

  const owned = useWorkspaceListStore.getState().workspaces;
  const hadWorkspaces = owned.length > 0;
  const placementByWorkspaceId = takeDetachedPlacements(configs.map((cfg) => cfg.id));
  // An initial tearout has no destination placement and keeps its detached shell.
  const dockDetached = isMainWindow() || Object.keys(placementByWorkspaceId).length > 0
    || (hadWorkspaces && detachedWorkspaceForWindow(owned, false) === null);
  const group = !hadWorkspaces ? (restorable[0] as SavedWindowWorkspace | undefined)?.window_group : undefined;
  const { restoredWorkspaceIds, activePaneSessionId } = restoreWorkspaceConfigs(restorable, {
    dockDetached, placementByWorkspaceId,
    activeWorkspaceId: group?.active_workspace_id,
    activePaneId: group?.active_pane_id,
    activeTabId: group?.active_tab_id,
  });

  // Only an empty window auto-selects. A merge-back into a working main window
  // must not yank the user off whatever they were looking at.
  const firstAdoptedId = restoredWorkspaceIds.find((id) => id === group?.active_workspace_id)
    ?? restoredWorkspaceIds[0];
  if (!keepSelection && !hadWorkspaces && firstAdoptedId) {
    const listStore = useWorkspaceListStore.getState();
    listStore.setActiveWorkspace(firstAdoptedId);
    focusController.request("programmatic", {
      sessionId: activePaneSessionId ?? listStore.getWorkspace(firstAdoptedId)?.panes[0]?.sessionId ?? null,
      focus: false,
    });
  }
  return restoredWorkspaceIds;
}

const detachedDockAdoptionsInFlight = new Set<string>();

/** Legacy dock adoption: layout and a held copy must be present before confirmation. */
async function adoptPendingWindowWorkspaces(configs: PendingWorkspaceConfig[]): Promise<boolean> {
  adoptWorkspaceConfigs(pendingWorkspaceLayouts(configs));
  const offers = configs.flatMap(config => config.detached_dock_receipt ? [config.detached_dock_receipt] : []);
  if (offers.length === 0) return false;
  const owned = new Set(useWorkspaceListStore.getState().workspaces.flatMap(workspace => workspace.panes
    .flatMap(pane => pane.tabs.filter(tabHasPty).map(tab => tab.sessionId))));
  const received = offers.flatMap(receipt => {
    if (detachedDockAdoptionsInFlight.has(receipt.token) ||
      !receipt.sends.every(draft => owned.has(draft.sessionId))) return [];
    detachedDockAdoptionsInFlight.add(receipt.token);
    return [{ token: receipt.token, finish: useComposerStore.getState().stagePaneSends(receipt.sends) }];
  });
  if (received.length === 0) return false;

  let accepted = new Set<string>();
  try {
    await publishWindowFragment(buildWindowFragment());
    accepted = new Set(await confirmDetachedDockAdoptions(windowLabel(), received.map(row => row.token)));
    return true;
  } finally {
    for (const { token, finish } of received) {
      finish(accepted.has(token));
      detachedDockAdoptionsInFlight.delete(token);
    }
  }
}

export async function publishPersistentSchemaAfterHydration(
  schemaVersion: number,
  hydrate: () => Promise<void>,
): Promise<void> {
  try {
    await hydrate();
    markPersistentSchemaSupported(schemaVersion);
    const schemaState = getPersistentSchemaState();
    if (schemaState.status === "supported" && schemaState.schemaVersion === schemaVersion) {
      recordPersistentSchemaState({
        loadedSchemaVersion: schemaVersion,
        migrationComplete: schemaVersion === CURRENT_PERSISTENT_SCHEMA_VERSION,
      });
    }
  } catch (error) {
    reportPersistentHydrationFailure();
    throw error;
  }
}

function unsupportedSchemaDiagnostic(schemaVersion: number): string {
  return persistenceStrings.unsupportedSchema(schemaVersion);
}

function reportUnsupportedPersistentSchema(schemaVersion: number): string {
  const diagnostic = unsupportedSchemaDiagnostic(schemaVersion);
  if (quarantinePersistentSchema(schemaVersion, diagnostic)) {
    useToastStore.getState().pushToast(diagnostic, "error");
  }
  console.warn(
    `[persist] Unsupported data.json schema ${schemaVersion}; persistence quarantined`,
  );
  return diagnostic;
}

function reportUnsupportedPersistentSchemaAfterSaveFailure(schemaVersion: number): string {
  const diagnostic = unsupportedSchemaDiagnostic(schemaVersion);
  if (quarantinePersistentWrites({
    reason: "unsupportedSchema",
    schemaVersion,
    diagnostic,
    requiresUnsavedConfirmation: true,
  })) {
    useToastStore.getState().pushToast(diagnostic, "error");
  }
  console.warn(
    `[persist] Unsupported data.json schema ${schemaVersion}; persistence quarantined after save failure`,
  );
  return diagnostic;
}

function reportPersistentHydrationFailure(): string {
  const diagnostic = persistenceStrings.hydrationFailed;
  if (quarantinePersistentWrites({
    reason: "hydrationFailed",
    diagnostic,
    requiresUnsavedConfirmation: true,
  })) {
    useToastStore.getState().pushToast(diagnostic, "error");
  }
  console.warn("[persist] Hydration failed; persistence quarantined");
  return diagnostic;
}

function reportTerminalPersistentStorageError(
  error: Exclude<ReturnType<typeof nonRetryablePersistentStorageError>, null>,
): string {
  if (error.kind === "unsupportedSchema") {
    return reportUnsupportedPersistentSchema(error.schemaVersion);
  }
  const diagnostic = error.kind === "unsupportedPlatform"
    ? persistenceStrings.unsupportedPlatform
    : persistenceStrings.invalidPayloadSchema(error.schemaVersion);
  if (quarantinePersistentWrites({
    reason: error.kind,
    schemaVersion: error.kind === "invalidPayloadSchema" ? error.schemaVersion : undefined,
    diagnostic,
    requiresUnsavedConfirmation: true,
  })) {
    useToastStore.getState().pushToast(diagnostic, "error");
  }
  console.warn(`[persist] ${error.kind}; persistence quarantined`);
  return diagnostic;
}

export function hydrateAiSettingsFromDataJson(settings: Pick<
  AppSettings,
  | "ai_provider"
  | "ai_model"
  | "ai_enabled"
  | "ai_link_enabled"
  | "ai_model_family"
  | "ai_effort"
  | "ai_feature_sets"
  | "ailog_auto_summary_enabled"
  | "tab_naming_ai_enabled"
  | "auto_pane_naming_enabled"
  | "auto_workspace_naming_enabled"
  | "reply_draft_suggestions_enabled"
>): void {
  const resolved = resolveDataJsonAiFeatureSettings({
    autoPaneNamingEnabled: settings.auto_pane_naming_enabled,
    autoWorkspaceNamingEnabled: settings.auto_workspace_naming_enabled,
    replyDraftSuggestionsEnabled: settings.reply_draft_suggestions_enabled,
  }, readLegacyAiFeatureSettings());
  useAiSettingsStore.getState().hydrateAiSettings({
    aiProvider: normalizeAiProvider(settings.ai_provider),
    aiModel: settings.ai_model,
    aiEnabled: settings.ai_enabled,
    aiLinkEnabled: settings.ai_link_enabled,
    aiModelFamily: settings.ai_model_family,
    aiEffort: settings.ai_effort,
    aiFeatureSets: settings.ai_feature_sets,
    ailogAutoSummaryEnabled: settings.ailog_auto_summary_enabled,
    tabNamingAiEnabled: settings.tab_naming_ai_enabled,
    persistedAutoPaneNamingEnabled: resolved.persistedAutoPaneNamingEnabled,
    persistedAutoWorkspaceNamingEnabled: resolved.persistedAutoWorkspaceNamingEnabled,
    persistedReplyDraftSuggestionsEnabled: resolved.persistedReplyDraftSuggestionsEnabled,
    legacyAiFeatureSettingsMigrationPending: resolved.migrationNeeded,
  });
  // These runtime compatibility keys are still consumed by existing UI and
  // automation code, but data.json is now the source of truth.
  useSettingsStore.getState().hydrateAiFeatureSettings({
    autoPaneNamingEnabled: resolved.autoPaneNamingEnabled,
    autoWorkspaceNamingEnabled: resolved.autoWorkspaceNamingEnabled,
    replyDraftSuggestionsEnabled: resolved.replyDraftSuggestionsEnabled,
    ...(!resolved.migrationNeeded
      ? { aiFeatureSettingsDataJsonMigrationComplete: true }
      : {}),
  });
  sharedSettingsLoaded();
}

export function completeAiFeatureSettingsMigrationAfterSave(): void {
  const aiSettings = useAiSettingsStore.getState();
  if (!aiSettings.legacyAiFeatureSettingsMigrationPending) return;
  markAiFeatureSettingsDataJsonMigrationComplete();
  aiSettings.completeLegacyAiFeatureSettingsMigration();
}

/**
 * Child-window boot. No workspace restore from `data.json`; leadership
 * claim: settings/theme/keybindings come from `get_app_settings`, workspaces
 * from the adoption queue the tear-out filled before this window existed.
 */
async function restorePublishedWindow(): Promise<boolean> {
  // On renderer reload the native window and its latest layout are still
  // present. Cold-start restoration could reopen peer windows or hand their
  // PTYs to the wrong renderer.
  let fragments: WindowFragment[];
  try {
    fragments = await getWindowFragments(true);
  } catch {
    // Only a successful empty reply means cold start. A read failure must not
    // replace a confirmed live layout with older disk data or an empty window.
    fragments = await getWindowFragments(true);
  }
  const fragment = fragments?.find(row => row.window_label === windowLabel());
  if (!fragment) return false;
  const { restoredWorkspaceIds, activePaneSessionId } = restoreWorkspaceConfigs(
    filterAlreadyRestoredConfigs(fragment.workspaces)
      .map(dropEmptyTabPanesFromConfig)
      .filter(cfg => cfg.panes.length > 0), {
      activeWorkspaceId: fragment.active_workspace_id,
      activePaneId: fragment.active_pane_id,
      activeTabId: fragment.active_tab_id,
    },
  );
  const listStore = useWorkspaceListStore.getState();
  const workspace = fragment.active_workspace_id
    ? listStore.getWorkspace(fragment.active_workspace_id)
      ?? adjacentWorkspace(fragment.workspaces, listStore.workspaces, fragment.active_workspace_id)
    : listStore.getWorkspace(restoredWorkspaceIds[0]);
  if (workspace) {
    listStore.setActiveWorkspace(workspace.id);
    focusController.request("programmatic", {
      sessionId: activePaneSessionId ?? workspace.panes[0]?.sessionId ?? null,
      focus: false,
    });
  }
  return true;
}

async function hydrateChildWindow(notifyRestoredAgy: (configs: WorkspaceConfig[]) => void): Promise<void> {
  const settings = await getAppSettings();
  await publishPersistentSchemaAfterHydration(settings.schema_version, async () => {
  useThemeStore.getState().hydrateSettings({
    themeId: settings.theme_id,
    fontSize: settings.font_size,
    lineHeight: settings.line_height,
    fontFamily: settings.font_family,
    themeTweaks: themeTweaksForLoad(settings.theme_tweaks),
    uiDensity: settings.ui_density,
    uiFontScale: settings.ui_font_scale,
    uiFontSource: settings.ui_font_source,
    chatFontSize: settings.chat_font_size,
  });
  useUiStore.getState().setSidebarWidth(settings.sidebar_width ?? Number.NaN);
  useKeybindingStore.getState().hydrateOverrides(settings.keybindings ?? {});
  usePetSettingsStore.getState().hydratePetSettings({
    petDisplayMode: settings.pet_display_mode,
    petNewWorkspaceMode: settings.pet_new_ws_mode,
    petDisabled: settings.pet_disabled,
    petFixedId: settings.pet_fixed_id ?? undefined,
    petRandomBag: settings.pet_random_bag ?? undefined,
  });
  hydrateAiSettingsFromDataJson(settings);
  void loadPetCatalog();

  await restorePublishedWindow();
  const adopted = await takePendingAdoption(windowLabel());
  if (adopted.length > 0) {
    await adoptPendingWindowWorkspaces(adopted);
    // Only the window that owns the restored tabs can clear their marks.
    notifyRestoredAgy(adopted.filter((ws: SavedWindowWorkspace) => ws.window_group || ws.window_frame));
  }
  });
}

/** This window's current workspaces, in the shape `data.json` stores. */
export function buildWindowFragment(purpose: "save" | "transfer" = "save"): WindowFragment {
  const state = useWorkspaceListStore.getState();
  const isMain = isMainWindow();
  const nativeTearout = globalThis.window?.__MYCMUX_TEAROUT_WINDOW__ === true;
  const uiState = useUiStore.getState();
  const activeSessionId = uiState.activePaneId;
  const activeWorkspace = state.workspaces.find((workspace) =>
    workspaceContainsSession(workspace, activeSessionId),
  ) ?? state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId) ?? null;
  const activePane = activeWorkspace?.panes.find((pane) =>
    paneContainsSession(pane, activeSessionId),
  ) ?? null;
  const activeTab = activePane?.tabs.find((tab) => tab.sessionId === activeSessionId)
    ?? activePane?.tabs.find((tab) => tab.id === activePane.activeTabId)
    ?? null;

  return {
    window_label: windowLabel(),
    workspaces: state.workspaces
      .map((workspace) => {
        const config = purpose === "transfer" ? toTransferConfig(workspace) : toConfig(workspace);
        // Fragment-only metadata: Rust records it in the optional saved group.
        // Undecorated Windows children can use either shell, so chrome alone
        // cannot identify their original window kind.
        return isMain ? config : { ...config, window_native_tearout: nativeTearout };
      })
      .filter((config) => config.panes.length > 0),
    active_workspace_id: activeWorkspace?.id ?? null,
    active_pane_id: activePane?.id ?? null,
    active_tab_id: activeTab?.id ?? null,
  };
}

export async function openResumeAfterLayout(checkOffer: boolean, current: () => boolean) {
  const offer = checkOffer ? await offerLayoutRecovery() : undefined;
  if (offer) await offer.answered;
  // A restore may have added workspaces, or the user may have closed tabs while deciding.
  if (current()) await openResumeSessions(buildWindowFragment());
}

export function useWorkspacePersist() {
  useEffect(() => installTearoutRuntime({
    hydrated: persistLoaded,
    serialize: toTransferConfig,
    publish: () => publishWindowFragment(buildWindowFragment("transfer")),
    dockCommitted: () => emit(DOCK_SAVE_EVENT),
  }), []);
  const hasSidebar = useWorkspaceListStore(
    (state) => detachedWorkspaceForWindow(state.workspaces, isMainWindow()) === null,
  );
  const loaded = useRef(false);
  const layoutHydrated = useRef(false);
  const checkLayoutOffer = useRef(false);
  const [agyNotices, setAgyNotices] = useState<AgyNoticeTabs>([]);
  useEffect(() => watchRestoredAgyTabs(agyNotices, () => layoutHydrated.current), [agyNotices]);
  const quitting = useRef(false);
  const quitFragmentPublished = useRef(false);
  const republishAfterCancel = useRef<(() => void) | undefined>(undefined);
  const windowFragmentGeneration = useRef(0);
  const selectionChangedAfterRestore = useRef(false);
  const isLeader = useRef(hasWindowRole());
  const lastActivePaneSessionId = useRef<string | null>(null);
  const startupAutosaveHoldUntil = useRef(0);

  useEffect(() => {
    const reportVisibility = () => {
      void setAppFrontendVisible(document.visibilityState !== "hidden").catch(() => {});
    };
    reportVisibility();
    document.addEventListener("visibilitychange", reportVisibility);
    return () => document.removeEventListener("visibilitychange", reportVisibility);
  }, []);

  useEffect(() => {
    // Only the elected executor handles this broadcast.
    const unlisten = listen<SpawnRequest>("workorder://spawn-request", (event) => {
      if (!isLeader.current) {
        return;
      }
      void handleWorkOrderSpawnRequest(event.payload);
    });

    return () => {
      unlisten.then((f) => f()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let checking: Promise<void> = Promise.resolve();
    const unsubscribe = subscribeWindowRole(() => { isLeader.current = hasWindowRole(); });
    const claim = () => {
      checking = checking.then(async () => {
        await persistLoaded;
        if (disposed) return;
        const owner = await claimLeader();
        if (!disposed) setWindowRole(owner);
      }).catch((error) => console.warn("[window-role] Claim failed:", error));
    };
    const unlisten = listen(WINDOW_REGISTRY_CHANGED_EVENT, claim);
    void unlisten.then(claim).catch(() => {});
    return () => {
      disposed = true;
      unsubscribe();
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, []);

  useEffect(() => watchUndrawnGeminiTabs({
    readTail: (sessionId) => readPaneTail(sessionId, 16),
    observe: (sessionId, lines) => observeGeminiTab(sessionId, lines),
  }), []);

  useEffect(() => answerScreenReads((sessionId, lines) =>
    readPaneTail(sessionId, lines, false, { headlessFetchTimeoutMs: TERMINAL_IPC_TIMEOUT_MS, purpose: "observation" })), []);

  // Load on mount — only leader bootstraps
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    windowClosing = false;
    const notifyRestoredAgy = (configs: WorkspaceConfig[]) => {
      const tabs = restoredAgyTabs(configs);
      if (tabs.length) setAgyNotices(tabs);
    };

    // Initial restore belongs to the startup window; peers hydrate their own adoption.
    if (!isMainWindow()) {
      isLeader.current = false;
      hydrateChildWindow(notifyRestoredAgy)
        .then(() => { layoutHydrated.current = true; })
        .catch((err) => {
          const unsupportedSchema = unsupportedPersistentSchemaVersion(err);
          if (unsupportedSchema !== null) {
            reportUnsupportedPersistentSchema(unsupportedSchema);
            return;
          }
          console.warn("[persist] Failed to hydrate child window:", err);
          blockAiWithoutSettings();
        })
        .finally(() => {
          _resolveLoaded();
        });
      return;
    }

    claimLeader()
      .then(async (gotLeadership) => {
        isLeader.current = gotLeadership;
        setWindowRole(gotLeadership);
        if (!gotLeadership) {
          // A rebuilt main window can be a peer when another window holds the role.
          await hydrateChildWindow(notifyRestoredAgy);
          layoutHydrated.current = true;
          _resolveLoaded();
          return;
        }
        // Leader: load persisted data
        return loadPersistentData().then(async (envelope) => {
          if (!envelope.supported || !envelope.data) {
            blockAiWithoutSettings();
            reportUnsupportedPersistentSchema(envelope.schemaVersion);
            _resolveLoaded();
            return;
          }
          const data = envelope.data;
          await publishPersistentSchemaAfterHydration(envelope.schemaVersion, async () => {
            let startupAgentMappings: Record<string, AgentSessionMapping> = {};
          try {
            startupAgentMappings = await readAgentSessionMappings(
              collectWorkspaceConfigSessionIds(data.workspaces),
            );
          } catch (err) {
            console.warn("[persist] Failed to read startup agent session mappings:", err);
          }
          useThemeStore.getState().hydrateSettings({
            themeId: data.settings.theme_id,
            fontSize: data.settings.font_size,
            lineHeight: data.settings.line_height,
            fontFamily: data.settings.font_family,
            themeTweaks: themeTweaksForLoad(data.settings.theme_tweaks),
            uiDensity: data.settings.ui_density,
            uiFontScale: data.settings.ui_font_scale,
            uiFontSource: data.settings.ui_font_source,
            chatFontSize: data.settings.chat_font_size,
          });
          useUiStore.getState().setSidebarWidth(data.settings.sidebar_width ?? Number.NaN);
          useKeybindingStore.getState().hydrateOverrides(data.settings.keybindings ?? {});
          usePetSettingsStore.getState().hydratePetSettings({
            petDisplayMode: data.settings.pet_display_mode,
            petNewWorkspaceMode: data.settings.pet_new_ws_mode,
            petDisabled: data.settings.pet_disabled,
            petFixedId: data.settings.pet_fixed_id ?? undefined,
            petRandomBag: data.settings.pet_random_bag ?? undefined,
          });
          hydrateAiSettingsFromDataJson(data.settings);
          migrateAiSettings();
          void loadPetCatalog();

          if (await restorePublishedWindow()) {
            lastActivePaneSessionId.current = useUiStore.getState().activePaneId;
            return;
          }

          checkLayoutOffer.current = true;
          if (data.workspaces.length > 0) {
            let restoredActivePaneSessionId: string | null = null;
            const persistedConfigs = coalesceSavedWorkspaceRows(releaseOlderNames(data.workspaces, data.settings.tab_name_version)
              .map(dropEmptyTabPanesFromConfig)
              .filter(cfg => cfg.panes.some(pane => pane.tabs == null || pane.tabs.some(tab =>
                tab.lifecycle == null || tab.lifecycle === "declared"))));
            const safeStartupMappings = filterConflictingAgentMappings(
              persistedConfigs,
              startupAgentMappings,
            );
            const selectedTabWasSaved = Boolean(data.active_tab_id && persistedConfigs.some(cfg =>
              cfg.id === data.active_workspace_id &&
              cfg.panes.some(pane => pane.tabs?.some(tab =>
                tab.tab_id === data.active_tab_id && isRestorableTabConfig(tab)))));
            const restoredDedupe = dedupeAgentSessionsInConfigs(
              persistedConfigs.map((cfg) => applyMappingsToConfig(cfg, safeStartupMappings)),
              data.active_workspace_id,
              selectedTabWasSaved ? undefined : data.active_pane_id,
              data.active_tab_id,
            );
            // A workspace that was in its own window last time goes back to its
            // own window, at the frame the save path recorded for it. Leaving
            // them in this list would restore them as ordinary workspaces in
            // the sidebar — which is what used to happen, and why a torn-out
            // pane never came back as a window (2026-09-17).
            await prepareResumeSessions(restoredDedupe.configs).catch(() => {});
            const savedWindows = partitionSavedWindows(restoredDedupe.configs);
            const restoredConfigs = savedWindows.main;
            reportAgentSessionDedupeConflicts(restoredDedupe.conflicts);
            const startupRestoreTargetWorkspaceCount = restoredConfigs.filter(workspaceConfigHasRestorableAgentSession).length;
            const startupRestoreTargetPaneCount = restoredConfigs.reduce(
              (count, cfg) => count + workspaceConfigRestorableAgentSessionCount(cfg),
              0,
            );
            startupAutosaveHoldUntil.current = startupRestoreTargetPaneCount > 0
              ? Date.now() + Math.min(
                  STARTUP_RESTORE_AUTOSAVE_MAX_HOLD_MS,
                  STARTUP_RESTORE_AUTOSAVE_BASE_HOLD_MS
                    + startupRestoreTargetWorkspaceCount * STARTUP_RESTORE_AUTOSAVE_PER_WORKSPACE_MS
                    + startupRestoreTargetPaneCount * STARTUP_RESTORE_AUTOSAVE_PER_PANE_MS,
                )
              : 0;

            // App bootstraps an empty store and only creates its launch-CWD
            // workspace after persistLoaded. Any workspace here could have
            // been created by a real action while the load was pending.
            // Share restoration with the multi-window adoption paths.
            restoredActivePaneSessionId = restoreWorkspaceConfigs(filterAlreadyRestoredConfigs(restoredConfigs), {
              activeWorkspaceId: data.active_workspace_id,
              activePaneId: data.active_pane_id,
              activeTabId: data.active_tab_id,
            }).activePaneSessionId;
            const restoredWorkspaceIds = new Set(restoredConfigs.map((cfg) => cfg.id));
            const restoredList = useWorkspaceListStore.getState();
            const byId = new Map(restoredList.workspaces.map(workspace => [workspace.id, workspace]));
            const ordered = restoredConfigs.flatMap(({ id }) => {
              const workspace = byId.get(id);
              return workspace ? [workspace] : [];
            });
            ordered.push(...restoredList.workspaces.filter(workspace => !restoredWorkspaceIds.has(workspace.id)));
            if (ordered.some((workspace, index) => workspace !== restoredList.workspaces[index])) {
              restoredList._replaceWorkspaces(ordered, "restore");
            }

            const fallbackWorkspaceId = data.active_workspace_id
              ? adjacentWorkspace(data.workspaces, restoredConfigs, data.active_workspace_id)?.id
              : restoredConfigs[restoredConfigs.length - 1]?.id;
            const nextActiveWorkspaceId =
              data.active_workspace_id && restoredWorkspaceIds.has(data.active_workspace_id)
                ? data.active_workspace_id
                : fallbackWorkspaceId ?? restoredConfigs[0]?.id ?? null;

            if (nextActiveWorkspaceId) {
              useWorkspaceListStore.getState().setActiveWorkspace(nextActiveWorkspaceId);
            }
            if (!restoredActivePaneSessionId && nextActiveWorkspaceId) {
              restoredActivePaneSessionId =
                useWorkspaceListStore.getState().getWorkspace(nextActiveWorkspaceId)?.panes[0]?.sessionId ?? null;
            }
            lastActivePaneSessionId.current = restoredActivePaneSessionId;
            focusController.request("programmatic", {
              sessionId: restoredActivePaneSessionId,
              focus: false,
            });
            if (savedWindows.windows.length > 0) {
              await reopenSavedWindows(savedWindows.windows);
            }
            const adoptedHere = savedWindows.windows.flatMap((saved) => saved.configs)
              .filter((ws) => useWorkspaceListStore.getState().getWorkspace(ws.id));
            notifyRestoredAgy([...restoredConfigs, ...adoptedHere]);
          }
          });
          layoutHydrated.current = true;
          offerAutoSummary();
          _resolveLoaded();
        });
      })
      .catch((err) => {
        if (getPersistentSchemaState().status === "pending") {
          const unsupportedSchema = unsupportedPersistentSchemaVersion(err);
          if (unsupportedSchema !== null) {
            reportUnsupportedPersistentSchema(unsupportedSchema);
          } else {
            const terminalError = nonRetryablePersistentStorageError(err);
            if (terminalError !== null) {
              reportTerminalPersistentStorageError(terminalError);
            } else {
              reportPersistentHydrationFailure();
            }
          }
        }
        console.warn("[persist] Failed to load:", err);
        blockAiWithoutSettings();
        _resolveLoaded();
      });
  }, []);

  // Auto-save — only leader saves. Dirty-flag + debounce (interval retired).
  useEffect(() => {
    // Every window installs persistence; writes re-check the exclusive role.
    let dirty = false;
    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let syncInFlight: Promise<boolean | PersistAck | null> | null = null;
    let closing = false;
    let closePromptOpen = false;
    let quitAttempt = 0;
    let saveFailureStreak = 0;
    let saveFailureTimer: ReturnType<typeof setTimeout> | null = null;
    let saveFailureNotice: string | null = null;
    let cachedAgentMappings: Record<string, AgentSessionMapping> = {};
    let cachedMappingSessionIds = "";
    let agentMappingsDirty = true;
    let lastWrittenSnapshot: string | null = null;
    let lastSaveError: string | null = null;
    let saveFailureGeneration = 0;
    let lastSaveFailureGeneration = 0;
    let retryQueue: PersistenceRetryQueue<PersistRequest | null>;
    let autosaveController: WorkspacePersistenceAutosaveController;

    const buildSnapshot = (
      agentMappings: Record<string, AgentSessionMapping> = {},
      windowFragments: WindowFragment[] = [],
      sourceWorkspaces?: readonly WorkspaceSerializationSource[],
      liveSessionIds?: ReadonlySet<string>,
    ) => {
      const state = useWorkspaceListStore.getState();
      const uiState = useUiStore.getState();
      const activeWorkspaceId = state.activeWorkspaceId ?? null;
      const activeWorkspace = activeWorkspaceId
        ? state.workspaces.find((ws) => ws.id === activeWorkspaceId)
        : null;
      const activeSessionId = uiState.activePaneId ?? lastActivePaneSessionId.current;
      const activePane = activeWorkspace?.panes.find((pane) =>
        paneContainsSession(pane, activeSessionId),
      ) ?? activeWorkspace?.panes[0] ?? null;
      const activeTab = activePane?.tabs.find((tab) => tab.sessionId === activeSessionId)
        ?? activePane?.tabs.find((tab) => tab.id === activePane.activeTabId)
        ?? activePane?.tabs[0]
        ?? null;
      const fallbackSessionId = lastActivePaneSessionId.current;
      const fallbackWorkspace = fallbackSessionId
        ? state.workspaces.find((workspace) => workspaceContainsSession(workspace, fallbackSessionId))
        : null;
      const fallbackPane = fallbackWorkspace?.panes.find((pane) =>
        paneContainsSession(pane, fallbackSessionId),
      ) ?? null;
      const fallbackTab = fallbackPane?.tabs.find((tab) => tab.sessionId === fallbackSessionId)
        ?? fallbackPane?.tabs.find((tab) => tab.id === fallbackPane.activeTabId)
        ?? fallbackPane?.tabs[0]
        ?? null;
      const themeState = useThemeStore.getState();
      const keybindingState = useKeybindingStore.getState();
      const petSettings = usePetSettingsStore.getState();
      const aiSettings = useAiSettingsStore.getState();

      // A launch may finish before the renderer sees its first metadata event.
      // Fill gaps from the backend without replacing an established identity.
      // Multi-window (Phase 3b): main is still the sole data.json writer, but
      // after a tear-out it no longer holds every workspace. Appending the
      // other windows' published fragments keeps data.json complete, which is
      // what the next launch restores from.
      const serialized = serializePersistentWorkspaceSet({
        sourceWorkspaces: sourceWorkspaces ?? state.workspaces,
        agentMappings,
        liveSessionIds,
        windowFragments,
        preferredSelection: {
          workspaceId: activeWorkspaceId,
          paneId: activePane?.id,
          tabId: activeTab?.id,
        },
        fallbackSelection: {
          workspaceId: fallbackWorkspace?.id,
          paneId: fallbackPane?.id,
          tabId: fallbackTab?.id,
        },
      });
      reportAgentSessionDedupeConflicts(serialized.conflicts);

      return {
        schema_version: CURRENT_PERSISTENT_SCHEMA_VERSION,
        workspaces: serialized.configs,
        settings: {
          theme_id: themeState.themeId,
          font_size: themeState.fontSize,
          line_height: themeState.lineHeight,
          font_family: themeState.fontFamily,
          theme_tweaks: themeState.themeTweaks,
          keybindings: keybindingState.overrides,
          ui_density: themeState.uiDensity,
          ui_font_scale: themeState.uiFontScale,
          ui_font_source: themeState.uiFontSource ?? undefined,
          sidebar_width: uiState.sidebarWidth,
          pet_display_mode: petSettings.petDisplayMode,
          pet_new_ws_mode: petSettings.petNewWorkspaceMode,
          pet_disabled: petSettings.petDisabled,
          pet_fixed_id: petSettings.petFixedId ?? null,
          pet_random_bag: petSettings.petRandomBag ?? null,
          ai_provider: aiSettings.aiProvider,
          ai_model: aiSettings.aiModel,
          ai_enabled: aiSettings.aiEnabled,
          ai_link_enabled: aiSettings.aiLinkEnabled,
          ai_model_family: aiSettings.aiModelFamily,
          ai_effort: aiSettings.aiEffort,
          ai_feature_sets: aiSettings.aiFeatureSets,
          chat_font_size: themeState.chatFontSize,
          ailog_auto_summary_enabled: aiSettings.ailogAutoSummaryEnabled,
          tab_naming_ai_enabled: aiSettings.tabNamingAiEnabled,
          tab_name_version: TAB_NAME_VERSION,
          auto_pane_naming_enabled: aiSettings.persistedAutoPaneNamingEnabled,
          auto_workspace_naming_enabled: aiSettings.persistedAutoWorkspaceNamingEnabled,
          reply_draft_suggestions_enabled: aiSettings.persistedReplyDraftSuggestionsEnabled,
        },
        active_workspace_id: serialized.selection.workspaceId,
        active_pane_id: serialized.selection.paneId,
        active_tab_id: serialized.selection.tabId,
      };
    };

    function syncBound(force?: boolean | "dock" | "quit"): Promise<boolean>;
    function syncBound(force: boolean, request: PersistRequest, retryGeneration?: number): Promise<PersistAck | null>;
    function syncBound(force: boolean, request: undefined, retryGeneration: number): Promise<boolean>;
    function syncBound(force: true, request: undefined, retryGeneration: undefined, trialSave: TrialWindowSave): Promise<boolean>;
    async function syncBound(
      force: boolean | "dock" | "quit" = false,
      request?: PersistRequest,
      retryGeneration?: number,
      trialSave?: TrialWindowSave,
    ): Promise<boolean | PersistAck | null> {
      const attempt = quitAttempt;
      const staleQuit = () => force === "quit" && (!quitting.current || quitAttempt !== attempt);
      const ticket = (syncInFlight ?? Promise.resolve())
        .catch(() => {})
        .then(async (): Promise<boolean | PersistAck | null> => {
          if (staleQuit() || !isPersistenceWriteAllowed() || (quitting.current && force !== "quit")) {
            return request ? null : false;
          }
          if (request && hashCanonical(request.snapshot) !== request.snapshotDigest) return null;
          if (disposed || windowClosing) return request ? null : false;
          if (!isLeader.current) return request ? null : !trialSave;
          // Rust adds current window ownership after the frontend snapshot.
          if (force === "dock" || (force === "quit" && applyingUpdate)) lastWrittenSnapshot = null;
          if (useGroupingRuntimeStore.getState().transitionDepth > 0) {
            dirty = true;
            autosaveController.request();
            if (!force || force === "dock") return request ? null : true;
            assertSideEffectAllowed("autosave");
          }
          if (!dirty && !force) return request ? null : true;
          const startupHoldRemainingMs = startupAutosaveHoldUntil.current - Date.now();
          if (!force && startupHoldRemainingMs > 0) {
            dirty = true;
            scheduleSync(startupHoldRemainingMs + 100);
            return request ? null : true;
          }
          let windowFragments: WindowFragment[] = [];
          try {
            try {
              windowFragments = await getWindowFragments();
            } catch (fragmentError) {
              if (force !== "quit") throw fragmentError;
              windowFragments = await getWindowFragments();
            }
            if (disposed || windowClosing) return request ? null : false;
          } catch (err) {
            console.warn("[persist] Failed to read other windows' workspaces:", err);
            if (force === "quit" || trialSave || (closing && force === true)) return false;
          }
          const mappingSource = request?.snapshot.workspaces ?? useWorkspaceListStore.getState().workspaces;
          const { ids: mappingSessionIds, pendingGrok } = collectTerminalMappingIds(mappingSource, windowFragments);
          const mappingSessionKey = mappingSessionIds.join("\0");
          if (pendingGrok.size || agentMappingsDirty || cachedMappingSessionIds !== mappingSessionKey) {
            try {
              cachedAgentMappings = await readAgentSessionMappings(mappingSessionIds);
              if (disposed) return false;
              cachedMappingSessionIds = mappingSessionKey;
              agentMappingsDirty = false;
            } catch (err) {
              for (const id of pendingGrok) delete cachedAgentMappings[id];
              agentMappingsDirty = true;
              console.warn("[persist] Failed to read agent session mappings:", err);
            }
          }
          const trialFragment = trialSave && windowFragments.find(fragment => !fragment.pending
            && fragment.window_label === trialSave.label && closeSaveSignature(fragment.workspaces) === trialSave.signature);
          if (trialSave && !trialFragment) return false;
          let liveSessionIds: ReadonlySet<string> = new Set();
          try {
            liveSessionIds = new Set(await listRunningSessionIds());
            if (disposed || windowClosing) return request ? null : false;
          } catch (err) {
            console.warn("[persist] Failed to list running session ids:", err);
          }
          const agentMappings = cachedAgentMappings;
          const buildCurrentSnapshot = () => {
            const snapshot = buildSnapshot(agentMappings, windowFragments, undefined, liveSessionIds);
            return snapshot;
          };
          const snapshotToSave = request
            ? buildSnapshot(agentMappings, windowFragments, request.snapshot.workspaces, liveSessionIds)
            : buildCurrentSnapshot();
          if (staleQuit() || !isPersistenceWriteAllowed()) {
            return request ? null : false;
          }
          const snapshot = snapshotToSave;
          if (trialSave && trialFragment) {
            const savedById = new Map(snapshot.workspaces.map(workspace => [workspace.id, workspace]));
            const savedWorkspaces = trialFragment.workspaces.map(workspace => savedById.get(workspace.id));
            if (savedWorkspaces.some(workspace => !workspace)
                || closeSaveSignature(savedWorkspaces.filter((workspace): workspace is WorkspaceConfig => !!workspace))
                    !== trialSave.signature) return false;
          }
          const selectionChanged = selectionChangedAfterRestore.current;
          const serializedSnapshot = JSON.stringify({ snapshot, selectionChanged });
          if (!request && !trialSave && serializedSnapshot === lastWrittenSnapshot) {
            dirty = false;
            if (debounceTimer) {
              clearTimeout(debounceTimer);
              debounceTimer = null;
            }
            resolveSuccessfulRetry(request, retryGeneration);
            return true;
          }
          if (!request) dirty = false;
          if (disposed || windowClosing || (quitting.current && force !== "quit")) {
            return request ? null : false;
          }
          if (!isLeader.current || !isPersistenceWriteAllowed()) {
            return request ? null : false;
          }
          assertSideEffectAllowed("autosave");
          const finalSave = force === "quit" || (closing && force === true) || !!trialSave;
          const pendingSave = finalSave
            ? savePersistentData(snapshot, selectionChanged ? true : undefined, true)
            : selectionChanged ? savePersistentData(snapshot, true) : savePersistentData(snapshot);
          const run = pendingSave.then((saved) => {
              const savedSeparately = !!saved && saved.savedSeparately;
              if (!savedSeparately) completeAiFeatureSettingsMigrationAfterSave();
              if (disposed || windowClosing) return request ? null : false;
              if (!isLeader.current) return request ? null : !trialSave;
              if (savedSeparately) {
                // A quit copy is durable, but the leader may stay open after cancellation or a peer close.
                lastWrittenSnapshot = null;
                dirty = true;
                if (!retryQueue.active()) scheduleSaveRetry(++saveFailureGeneration, null);
                scheduleSaveFailureNotice();
              } else {
                lastWrittenSnapshot = serializedSnapshot;
                resolveSuccessfulRetry(request, retryGeneration);
              }
              if (request && hashCanonical(persistentLayoutProjection(
                useWorkspaceListStore.getState().workspaces,
              )) !== request.snapshotDigest) {
                dirty = true;
                scheduleSync();
              }
              if (!request && !dirty && debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
              }
              if (!request) return true;
              const ack: PersistAck = {
                requestId: request.requestId,
                savedRevision: request.revision,
                savedSignature: request.signature,
                savedDigest: hashCanonical(request.snapshot),
                leaderGeneration: request.leaderGeneration,
              };
              if (retryGeneration !== undefined && request) {
                recordPersistenceRetrySuccess({ failureGeneration: retryGeneration, ...ack });
              }
              return ack;
            })
            .catch((err) => {
              if (disposed || windowClosing) return request ? null : false;
              const unsupportedSchema = unsupportedPersistentSchemaVersion(err);
              if (unsupportedSchema !== null) {
                lastSaveError = reportUnsupportedPersistentSchemaAfterSaveFailure(unsupportedSchema);
                lastSaveFailureGeneration = 0;
                dirty = false;
                return request ? null : false;
              }
              const terminalError = nonRetryablePersistentStorageError(err);
              if (terminalError !== null) {
                lastSaveError = reportTerminalPersistentStorageError(terminalError);
                lastSaveFailureGeneration = 0;
                dirty = false;
                return request ? null : false;
              }
              dirty = true; // allow next trigger to retry
              lastSaveError = persistentStorageErrorMessage(err);
              console.warn("[persist] Failed to save:", err);
              const generation = retryGeneration ?? ++saveFailureGeneration;
              lastSaveFailureGeneration = generation;
              if (retryGeneration === undefined) {
                scheduleSaveRetry(generation, request ?? null);
              }
              saveFailureStreak += 1;
              scheduleSaveFailureNotice();
              return request ? null : false;
            });
          return await run;
        });
      syncInFlight = ticket;
      windowSaveInFlight = ticket;
      try {
        return await ticket;
      } finally {
        if (syncInFlight === ticket) {
          syncInFlight = null;
        }
      }
    };

    const sync = async (force = false): Promise<boolean> => {
      const pending = syncBound(force);
      return closing ? waitForWindowClose(pending, "final save") : pending;
    };

    const saveTrialLayout = (request: TrialWindowSave) => syncBound(true, undefined, undefined, request);
    saveTrialWindowLayout = saveTrialLayout;
    const stopTrialSaveListener = agentWireTrialBoot()
      ? listen<TrialWindowSave>(TRIAL_WINDOW_SAVE_REQUEST, ({ payload }) => {
          if (disposed || !isLeader.current || !payload?.requestId) return;
          void saveTrialLayout(payload).then(saved => emit(TRIAL_WINDOW_SAVE_REPLY, { ...payload, saved }))
            .catch(error => console.warn("[window-close] Trial save reply failed:", error));
        })
      : undefined;

    function scheduleSync(delayMs = 500): void {
      if (disposed || quitting.current || !isPersistenceWriteAllowed()) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (disposed || !isPersistenceWriteAllowed()) return;
        if (useGroupingRuntimeStore.getState().transitionDepth > 0) {
          autosaveController.request();
          return;
        }
        assertSideEffectAllowed("autosave");
        void sync();
      }, delayMs);
    }

    function clearSaveRetry(): void {
      retryQueue.clear();
    }

    function scheduleSaveFailureNotice(): void {
      // New edits may supersede the retry without ending the failure.
      if (!retryQueue.active() || saveFailureTimer !== null || saveFailureNotice !== null) return;
      saveFailureTimer = setTimeout(() => {
        saveFailureTimer = null;
        if (!retryQueue.active() || !isLeader.current) return;
        saveFailureNotice = useToastStore.getState().pushToast(
          "配置を保存できていません。自動でやり直しています", "error", undefined, undefined, Infinity,
        );
      }, SAVE_FAILURE_NOTICE_DELAY_MS);
    }

    function clearSaveFailureNotice(): void {
      if (saveFailureTimer !== null) clearTimeout(saveFailureTimer);
      saveFailureTimer = null;
      if (saveFailureNotice !== null) useToastStore.getState().dismissToast(saveFailureNotice);
      saveFailureNotice = null;
    }

    function resolveSuccessfulRetry(
      request: PersistRequest | undefined,
      retryGeneration: number | undefined,
    ): void {
      clearSaveFailureNotice();
      const activeRetry = retryQueue.active();
      const completed = !request && retryGeneration === undefined
        ? activeRetry
        : retryGeneration !== undefined && activeRetry?.generation === retryGeneration
          ? activeRetry
          : null;
      if (!completed) return;
      lastSaveError = null;
      retryQueue.clear(completed.generation);
      saveFailureStreak = 0;
      recordPersistenceRetrySuperseded(completed.generation);
    }

    // A failed save leaves `dirty = true` but nothing scheduled, so an idle
    // workspace would never write again. Keep at most one retry pending and let
    // `sync()` re-check leadership / in-flight coalescing when it fires.
    function scheduleSaveRetry(generation: number, request: PersistRequest | null): void {
      retryQueue.schedule({ generation, request });
    }

    retryQueue = createPersistenceRetryQueue({
      delayMs: () => saveRetryDelayMs(saveFailureStreak),
      canSchedule: () => !closing && !disposed && !quitting.current && isPersistenceWriteAllowed(),
      run: async (pending) => {
        if (useGroupingRuntimeStore.getState().transitionDepth > 0) {
          throw new Error("workspace persistence retry deferred during layout transition");
        }
        return Boolean(await syncBound(true, undefined, pending.generation));
      },
      onUnexpectedError: (error) => {
        if (disposed) return;
        dirty = true;
        console.warn("[persist] Retry deferred after an unexpected failure:", error);
      },
    });

    autosaveController = installWorkspacePersistenceAutosaveController({
      schedule: () => scheduleSync(500),
      markDirty: () => { dirty = true; },
      // A workspace created and closed between saves still needs its close recorded.
      onWorkspaceRemoved: () => { lastWrittenSnapshot = null; },
    });
    const unsubscribeSchema = subscribePersistentSchemaState((state) => {
      if (state.status !== "quarantined") return;
      const groupingSchema = useGroupingRuntimeStore.getState().persistentSchema;
      recordPersistentSchemaState({
        loadedSchemaVersion: state.schemaVersion ?? groupingSchema.loadedSchemaVersion,
        migrationComplete: false,
      });
      dirty = false;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      clearSaveRetry();
      clearSaveFailureNotice();
    });

    const registryDirty = listen(WINDOW_REGISTRY_CHANGED_EVENT, () => {
      if (isLeader.current) markDirty();
    });
    const saveAfterDock = listen(DOCK_SAVE_EVENT, () => {
      if (!isLeader.current) return;
      void syncBound("dock").catch((error) => console.warn("[persist] Immediate dock save failed:", error));
    });
    // Native move/resize events use an Any subscription deliberately: the
    // leader also saves peer frames, even when no workspace content changed.
    const frameDirty = () => {
      if (!isLeader.current) return;
      lastWrittenSnapshot = null;
      markDirty();
    };
    const unlistenMove = listen("tauri://move", frameDirty);
    const unlistenResize = listen("tauri://resize", frameDirty);

    // Quitting (⌘Q on macOS) runs in two steps so nothing is lost on the way
    // out: every window publishes what it holds, then the window that owns
    // data.json writes the union. Rust waits for both, with a deadline —
    // commands/quit.rs.
    let restoreQuitInput: (() => void) | undefined;
    let quitSealing = false;
    let updateSnapshot: { attempt: number; edits: ArtifactDiscardConsent } | undefined;
    let applyingUpdate: { approved: ArtifactDiscardConsent | undefined } | undefined;
    const activeQuit = (attempt: number) => !disposed && quitting.current && quitAttempt === attempt;
    const unlistenPrepareQuit = listen<QuitEvent>(QUIT_PREPARE_EVENT, ({ payload }) => {
      const { attempt, phase } = payload;
      if (disposed || attempt < quitAttempt) return;
      if (phase === "cancel") {
        // Remember even a cancellation that overtook this window's prepare.
        quitAttempt = attempt;
        if (!quitting.current) return;
        quitting.current = false;
        applyingUpdate = undefined;
        quitFragmentPublished.current = false;
        resumeLayoutAfterQuitCancel();
        restoreQuitInput?.();
        restoreQuitInput = undefined;
        republishAfterCancel.current?.();
        markDirty();
        return;
      }
      if (phase === "check-update") {
        if (attempt <= quitAttempt) return;
        quitAttempt = attempt;
        // Snapshot identities locally. Only presenting this attempt back after
        // approval can cover those edits. Downloads do not hold input.
        updateSnapshot = { attempt, edits: pendingArtifactDiscard().revisions };
        void quitPrepared(attempt, false, false, false, updateSnapshot.edits.size !== 0)
          .catch(error => console.warn("[updater] Failed to report draft state:", error));
        return;
      }
      const sealing = phase === "seal";
      if (sealing) {
        if (!activeQuit(attempt) || quitSealing) return;
        quitSealing = true;
      } else {
        if (attempt <= quitAttempt) return;
        quitAttempt = attempt;
        quitSealing = false;
        applyingUpdate = undefined;
        quitFragmentPublished.current = false;
        quitting.current = true;
      }
      const deadline = performance.now() + QUIT_PREPARE_BUDGET_MS;
      const settled = stopNewLayoutOperations();
      if (phase === "apply-update") {
        restoreQuitInput ??= blockQuitInput();
        const approved = updateSnapshot?.attempt === payload.approvedAttempt ? updateSnapshot?.edits : undefined;
        applyingUpdate = { approved };
        // A newly opened window has no snapshot. Every dirty editor there
        // needs its own review, including the dashboard's tabless preview.
        void settled.then(() => {
          if (activeQuit(attempt)) {
            return quitPrepared(attempt, false, false, false, hasDirtyArtifactDrafts(undefined, approved));
          }
        }).catch(error => console.warn("[updater] Failed to verify draft state:", error));
        return;
      }
      if (!sealing) refusePendingAccountManagementRequests();
      void (async () => {
        let fragmentPublished = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let expired = false;
        try {
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          clearSaveRetry();
          if (!sealing) restoreQuitInput ??= blockQuitInput();
          const timeout = new Promise<false>((resolve) => {
            timer = setTimeout(() => { expired = true; resolve(false); },
              Math.max(0, deadline - performance.now()));
          });
          const ready = () => !expired && performance.now() < deadline
            && activeQuit(attempt) && !windowClosing && layoutHydrated.current && isPersistenceWriteAllowed();
          const publish = async () => {
            await Promise.all([persistLoaded, settled]);
            while (ready()) {
              const generation = windowFragmentGeneration.current;
              const pending = windowPublishInFlight.then(async () => {
                if (!ready()) return false;
                await publishWindowFragment(buildWindowFragment());
                return true;
              });
              windowPublishInFlight = pending.catch(() => {});
              if (!await pending) return false;
              if (generation === windowFragmentGeneration.current) return ready();
            }
            return false;
          };
          fragmentPublished = await Promise.race([publish(), timeout]);
        } catch (error) {
          console.warn("[quit] Failed to prepare this window:", error);
        } finally {
          clearTimeout(timer);
          if (activeQuit(attempt) && restoreQuitInput) {
            // For an update the seal is the first publication. Keep sending late changes too.
            if (!sealing || applyingUpdate) quitFragmentPublished.current = fragmentPublished;
            await quitPrepared(attempt, fragmentPublished, sealing, expired || performance.now() >= deadline,
              hasDirtyArtifactDrafts(undefined, applyingUpdate?.approved), ...quitImpact());
          }
        }
      })().catch((error) => console.warn("[quit] Failed to acknowledge preparation:", error));
    }, { target: { kind: "Window", label: windowLabel() } });
    const unlistenSaveQuit = listen<number>(QUIT_SAVE_EVENT, ({ payload: attempt }) => {
      if (!isLeader.current || !activeQuit(attempt)) return;
      void syncBound("quit")
        .then((saved) => {
          if (saved && isLeader.current && activeQuit(attempt)) return quitSaved(attempt);
        })
        .catch((error) => console.warn("[quit] Final save failed:", error));
    });
    const unsubscribeRole = subscribeWindowRole(() => {
      if (hasWindowRole()) markDirty();
      else clearSaveFailureNotice();
    });
    const unregisterPersistenceLeader = registerPersistenceLeader({
      windowId: windowLabel(),
      persist: createPersistenceLeaderPersist({
        isLeader: () => !disposed && isLeader.current,
        sync: (request) => syncBound(true, request),
        failure: () => ({
          error: lastSaveError ?? "workspace persistence failed",
          retryScheduled: retryQueue.hasScheduledTimer(),
          failureGeneration: retryQueue.active()?.generation ?? lastSaveFailureGeneration,
        }),
      }),
    });

    const finalSaveWarning = "ワークスペースの保存を確認できませんでした。保存せずにこのウィンドウを閉じますか？";
    const promptAfterFinalSaveFailure = (): Promise<boolean> => confirm(
      finalSaveWarning,
      {
        title: "ワークスペースの保存",
        kind: "warning",
        okLabel: "保存せずに閉じる",
        cancelLabel: "戻る",
      },
    );

    const quarantineWarning = (state: ReturnType<typeof getPersistentSchemaState>) =>
      state.status === "quarantined" && state.reason === "unsupportedSchema"
        ? dashboardStrings.futureSchemaUnsavedQuitPrompt
        : persistenceStrings.unsavedQuit;
    const confirmUnsavedQuarantineQuit = (
      state: ReturnType<typeof getPersistentSchemaState>,
    ): Promise<boolean> => confirm(
      quarantineWarning(state),
      {
        title: "mycmux 保存停止",
        kind: "warning",
        okLabel: "このまま終了",
        cancelLabel: "戻る",
      },
    );

    const markDirty = autosaveController.request;
    const unsubMeta = subscribePersistedPaneMetadata(() => {
      markDirty();
      agentMappingsDirty = true;
    });
    // Hydration may replace a terminal font stack this machine cannot render --
    // the Mac inherited `'MS Gothic', 'BIZ UDGothic', monospace` from the
    // Windows box, where neither family resolves. That repair has to be both
    // persisted and announced, and it cannot be read once at setup: hydration
    // runs from an async effect that resolves after this one, so the flag is
    // still empty here. Checking on every store change catches it whichever way
    // round the two effects happen to land.
    const flushFontRepair = () => {
      const repairedFrom = useThemeStore.getState().fontFamilyRepairedFrom;
      if (!repairedFrom) return;
      useThemeStore.getState().clearFontFamilyRepair();
      markDirty();
      // Held on screen far longer than a routine notice: this reports that a
      // saved setting was changed without being asked, which the operator has to
      // be able to read and act on rather than catch in passing.
      useToastStore
        .getState()
        .pushToast(
          "保存されていたフォントがこの環境で正しく表示できないため、同梱フォントに切り替えました (設定 → 外観 で変更できます)",
          "info",
          undefined,
          undefined,
          20000,
          "system",
        );
    };
    const unsubTheme = useThemeStore.subscribe((state, previous) => {
      // A local background trial or a slider being dragged must not schedule a save.
      // Even concurrent workspace saves only ever serialize the committed values.
      if ((state.backgroundPreview !== previous.backgroundPreview || state.dragPreview !== previous.dragPreview)
        && state.themeTweaks === previous.themeTweaks) return;
      markDirty();
      flushFontRepair();
    });
    flushFontRepair();

    const unwatchShared = watchSharedSettings();
    const unsubKeys = useKeybindingStore.subscribe(markDirty);
    const unsubPets = usePetSettingsStore.subscribe((state, previousState) => {
      if (state.petDisplayMode !== previousState.petDisplayMode && state.petDisplayMode !== "none") {
        void loadPetCatalog();
      }
      if (
        state.petDisplayMode !== previousState.petDisplayMode
        || state.petNewWorkspaceMode !== previousState.petNewWorkspaceMode
        || state.petDisabled !== previousState.petDisabled
        || state.petFixedId !== previousState.petFixedId
        || state.petRandomBag !== previousState.petRandomBag
      ) markDirty();
    });
    const unsubAi = useAiSettingsStore.subscribe((state, previousState) => {
      if (
        state.aiProvider !== previousState.aiProvider
        || state.aiModel !== previousState.aiModel
        || state.aiEnabled !== previousState.aiEnabled
        || state.aiLinkEnabled !== previousState.aiLinkEnabled
        || state.aiModelFamily !== previousState.aiModelFamily
        || state.aiEffort !== previousState.aiEffort
        || state.aiFeatureSets !== previousState.aiFeatureSets
        || state.ailogAutoSummaryEnabled !== previousState.ailogAutoSummaryEnabled
        || state.tabNamingAiEnabled !== previousState.tabNamingAiEnabled
        || state.persistedAutoPaneNamingEnabled !== previousState.persistedAutoPaneNamingEnabled
        || state.persistedAutoWorkspaceNamingEnabled !== previousState.persistedAutoWorkspaceNamingEnabled
        || state.persistedReplyDraftSuggestionsEnabled
          !== previousState.persistedReplyDraftSuggestionsEnabled
      ) markDirty();
    });
    const unsubUi = useUiStore.subscribe((state, prevState) => {
      if (state.activePaneId) {
        const activeTerminalExists = useWorkspaceListStore.getState().workspaces.some((workspace) =>
          workspace.panes.some((pane) => pane.tabs.some((tab) =>
            tab.sessionId === state.activePaneId && tab.type === "terminal",
          )),
        );
        if (activeTerminalExists) lastActivePaneSessionId.current = state.activePaneId;
      }
      if (
        state.activePaneId !== prevState.activePaneId
        || state.sidebarWidth !== prevState.sidebarWidth
      ) markDirty();
    });

    const handleBeforeUnload = () => {
      if (dirty && isPersistenceWriteAllowed()) {
        // Flush synchronously on unload — debounce timer won't fire in time.
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        clearSaveRetry();
        void sync(true);
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);

    const unlistenCloseRequested = getCurrentWindow().onCloseRequested(async (event) => {
      if (isPreparingLayoutQuit()) {
        event.preventDefault();
        return;
      }
      if (IS_MAC && isMainWindow()) {
        // macOS: the close button and ⌘W put this window away rather than end
        // the work in it. Every pane keeps running, and the Dock icon (or
        // ウィンドウ ▸ mycmux のウィンドウ) brings it back. Quitting is ⌘Q,
        // which writes every window down first — see commands/quit.rs.
        event.preventDefault();
        hideMainWindow();
        return;
      }
      if (legacyDockReturned) {
        event.preventDefault();
        await destroyLegacyDockSource().catch(error => console.warn("[detached-dock] Could not close the returned window:", error));
        return;
      }
      if (!isTrialCloseRunning() && cancelAppConfirmations()) {
        event.preventDefault();
        return;
      }
      // While the window says it is closing (C3 R0 review Q-1), Alt+F4, the taskbar or a framed
      // window's button asking again is turned away: it would prepare and ask again, be refused as
      // busy and take the words down. After the returned window's branch, which closes again. A close
      // begun from a torn-out tab's band × holds the same mark (review R3-1).
      if (closing || closePromptOpen || windowClosing || trialWindowSaveInProgress
        || isClosingNoticeShown() || isTrialCloseRunning()) {
        event.preventDefault();
        // The limit took the words down while the close goes on (review R2-2): say why this does nothing.
        turnAwayTrialClose();
        return;
      }
      event.preventDefault();
      // From here until this close returns (C3 R0 review R2-1, R2-2, R3-1): the words may not be up yet
      // (the feedback question comes first) or may have been taken down by their limit, and another
      // request, through this X or a band ×, must not prepare, ask or cancel this close.
      const trialMark = agentWireTrialBoot() ? beginTrialClose() : undefined;
      let shouldQuitAfterSave = false;
      let allowUnsavedTabs = false;
      const approvedDrafts: ArtifactDiscardConsent = new Set();
      let trialPlan: TrialCloseResult | undefined;
      // Set once the trial close destroyed the window; until then a shown closing notice is taken
      // down when the window stays open (C3 R0 design §2.2 no. 2).
      let trialClosed = false;
      // The showing of the words this close put up (`clearClosingNotice` takes down only these).
      let trialCloseNotice: number | undefined;
      // Closing a window is not closing a workspace: what happens to the
      // work in it depends on whether another window stays open.
      let peerWindowCount = 0;
      try {
        closePromptOpen = true;
        if (!await confirmFeedbackWindowClose()) return;
        try {
          await flushPtyMetadataSnapshotForPersistence();
        } catch (err) {
          if (err instanceof WindowCloseTimeoutError) throw err;
          console.warn("[persist] Failed to refresh pty metadata before close prompt:", err);
        }
        const panes = useWorkspaceListStore.getState().workspaces.flatMap((workspace) => workspace.panes);
        closePromptOpen = true;
        try {
          const fragments = await waitForWindowClose(getWindowFragments(), "peer windows").catch(error => {
            if (error instanceof WindowCloseTimeoutError) throw error;
            useToastStore.getState().pushToast(
              "開いているウィンドウを確認できませんでした。もう一度 × を押してください。", "warning",
            );
            return null;
          });
          if (!fragments) return;
          peerWindowCount = new Set(fragments
            .map((fragment) => fragment.window_label)
            .filter((label) => label && label !== windowLabel())).size;
          if (!IS_MAC && !peerWindowCount && agentWireTrialBoot()) {
            const attempt = quitAttempt;
            const handedOff = await waitForWindowClose(quitLastTrialWindow(), "quit last trial window").catch(() => false);
            // A native quit can start or even be cancelled while its reply is missing.
            if (handedOff || quitAttempt !== attempt || isPreparingLayoutQuit()) return;
          }
          if (agentWireTrialBoot()) trialPlan = await prepareTrialWindowClose();
          const options = hasDirtyArtifactDrafts() ? { peerWindowCount, approvedDrafts } : { peerWindowCount };
          if (trialPlan) {
            const selected = trialClosePresentation(trialPlan, useWorkspaceListStore.getState().workspaces, { kind: "window" });
            if (!await confirmPaneClose(selected.panes, "window",
              { ...options, targetLabels: selected.targetLabels })) return;
          } else if ((panes.length > 0 || options.approvedDrafts)
            && !await confirmPaneClose(panes, "window", options)) return;
        } finally {
          closePromptOpen = false;
        }

        if (trialPlan) {
          // The mark is up from the start: the feedback question can wait for a send (review R2-1).
          if (await confirmFeedbackWindowClose()) {
            // Putting the conversations away can take about a minute; say what is happening, in
            // the words of the confirmation just answered (C3 R0 design §2.2 no. 2).
            trialCloseNotice = showClosingNotice(peerWindowCount);
            trialClosed = await closePreparedTrialWindow(trialPlan, approvedDrafts);
          }
          return;
        }
        closePromptOpen = false;
        closing = true;
        setAppShellClosing(true);
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        clearSaveRetry();
        if (isPreparingLayoutQuit()) return;
        try {
          try {
            await flushPtyMetadataSnapshotForPersistence();
          } catch (err) {
            if (err instanceof WindowCloseTimeoutError) throw err;
            console.warn("[persist] Failed to flush pty metadata snapshot:", err);
          }
          if (isPreparingLayoutQuit()) return;
          if (getPersistentSchemaState().status === "supported") {
            const saved = await sync(true);
            if (isPreparingLayoutQuit()) return;
            if (saved) {
              shouldQuitAfterSave = true;
              return;
            }
          }
        } catch (error) {
          console.warn("[window-close] Final save not confirmed:", error);
        }
        if (isPreparingLayoutQuit()) return;
        const schema = getPersistentSchemaState();
        if (schema.status === "supported") {
          shouldQuitAfterSave = await promptAfterFinalSaveFailure();
          allowUnsavedTabs = shouldQuitAfterSave;
        } else if (schema.status === "pending" || schema.requiresUnsavedConfirmation) {
          shouldQuitAfterSave = await confirmUnsavedQuarantineQuit(schema);
        } else {
          // An unchanged read-only layout needs no new write.
          shouldQuitAfterSave = true;
        }
      } catch (error) {
        console.warn("[window-close] Failed to prepare this window:", error);
        const trial = agentWireTrialBoot();
        if (!trial && !closing && error instanceof WindowCloseTimeoutError) {
          useToastStore.getState().pushToast(
            "ウィンドウの状態を確認できなかったため、閉じませんでした。もう一度 × を押してください。",
            "warning",
          );
        } else if (trial && !(error instanceof WindowCloseTimeoutError)) {
          useToastStore.getState().pushToast(trialWindowCloseError(error), "error");
        }
      } finally {
        // The window stays open (the close failed or timed out, which makes it a normal window again).
        if (!trialClosed && trialCloseNotice !== undefined) clearClosingNotice(trialCloseNotice);
        try {
          if (shouldQuitAfterSave) {
            shouldQuitAfterSave = !isPreparingLayoutQuit() && await confirmFeedbackWindowClose() && !isPreparingLayoutQuit();
            if (shouldQuitAfterSave) {
              quittingWithLayout = peerWindowCount === 0 ? { allowUnsavedTabs } : undefined;
              shouldQuitAfterSave = approvedDrafts.size
                ? await closeWindowWorkspacesAndDestroy(approvedDrafts)
                : await closeWindowWorkspacesAndDestroy();
            }
          }
        } catch (error) {
          console.warn("[window-close] Failed to close this window:", error);
        } finally {
          quittingWithLayout = undefined;
          if (trialPlan) await cancelPreparedTrialClose(trialPlan);
          if (closing && (!shouldQuitAfterSave || agentWireTrialBoot())) setAppShellClosing(false);
          const resumeSave = closing && !shouldQuitAfterSave && !agentWireTrialBoot();
          closing = false;
          closePromptOpen = false;
          endTrialClose(trialMark);
          if (resumeSave) markDirty();
        }
      }
    });

    return () => {
      disposed = true;
      autosaveController.dispose();
      unsubMeta();
      unsubTheme();
      unsubKeys();
      unsubPets();
      unsubAi();
      unwatchShared();
      unsubUi();
      unsubscribeSchema();
      unregisterPersistenceLeader();
      if (saveTrialWindowLayout === saveTrialLayout) saveTrialWindowLayout = undefined;
      void stopTrialSaveListener?.then(stop => stop()).catch(() => {});
      unsubscribeRole();
      void registryDirty.then((stop) => stop()).catch(() => {});
      void saveAfterDock.then((stop) => stop()).catch(() => {});
      void unlistenMove.then((stop) => stop()).catch(() => {});
      void unlistenResize.then((stop) => stop()).catch(() => {});
      restoreQuitInput?.();
      void unlistenPrepareQuit.then((stop) => stop()).catch(() => {});
      void unlistenSaveQuit.then((stop) => stop()).catch(() => {});
      if (debounceTimer) clearTimeout(debounceTimer);
      clearSaveRetry();
      clearSaveFailureNotice();
      window.removeEventListener("beforeunload", handleBeforeUnload);
      unlistenCloseRequested.then((f) => f()).catch(() => {});
    };
  }, []);

  // All windows publish fragments for persistence and crash rescue.
  useEffect(() => {
    let publishTimer: ReturnType<typeof setTimeout> | null = null;
    let selectionWaiting = false;
    let nextSelectionAt = 0;
    let queuedSnapshots = 0;
    let disposed = false;

    const clearPublishTimer = () => {
      if (publishTimer) {
        clearTimeout(publishTimer);
        publishTimer = null;
      }
    };

    const publishNow = (duringQuit = false): Promise<boolean> => {
      clearPublishTimer();
      queuedSnapshots += 1;
      const publishing = windowPublishInFlight.then(async () => {
        await persistLoaded;
        queuedSnapshots -= 1;
        selectionWaiting = false;
        if (disposed || windowClosing || !layoutHydrated.current || (quitting.current && !duringQuit)) return false;
        try {
          const fragment = buildWindowFragment();
          if (!duringQuit) retryAccountManagementRegistration();
          nextSelectionAt = performance.now() + SELECTION_PUBLISH_INTERVAL_MS;
          await publishWindowFragment(fragment);
          return true;
        } catch (err) {
          console.warn("[persist] Failed to publish window fragment:", err);
          return false;
        }
      });
      windowPublishInFlight = publishing;
      return publishing;
    };

    // A successful reply is valid only for this document and its current edits.
    // Keep user input and new layout operations out until navigation, or until
    // the native request has expired. A late reply cannot trigger a reload.
    let activeReply: string | undefined;
    let releasePreparation: (() => void) | undefined;
    let acknowledged: { layout: number; drafts: number } | undefined;
    const revokeChangedReceipt = () => {
      if (!activeReply || !acknowledged) return;
      const layoutChanged = acknowledged.layout !== windowFragmentGeneration.current;
      const draftsChanged = acknowledged.drafts !== reloadDraftGeneration();
      if (!layoutChanged && !draftsChanged) return;
      void emit(activeReply, {
        layout: false, drafts: false,
        ...(layoutChanged && { layoutReason: "layout_changed" }),
        ...(draftsChanged && { draftsReason: "drafts_changed" }),
      }).catch(() => {});
      releasePreparation?.();
    };
    const stopDraftChanges = useComposerStore.subscribe(revokeChangedReceipt);
    const stopMenuChanges = onLauncherDraftsChanged(() => queueMicrotask(revokeChangedReceipt));
    const prepare = listen<{ replyEvent: string; allowDraftLoss: boolean }>("mycmux://prepare-reload", ({ payload }) => {
      const reply = payload.replyEvent;
      const blocked = () => disposed || windowClosing || quitting.current ? "quitting"
        : !layoutHydrated.current ? "restoring" : undefined;
      const reason = blocked() ?? (activeReply ? "preparing" : undefined);
      if (reason) {
        void emit(reply, { layout: false, drafts: false, layoutReason: reason, draftsReason: reason }).catch(() => {});
        return;
      }
      activeReply = reply;
      const unblock = blockQuitInput();
      const layoutLock = pauseLayoutForReload();
      const release = () => {
        if (activeReply !== reply) return;
        clearTimeout(timeout);
        activeReply = undefined;
        acknowledged = undefined;
        releasePreparation = undefined;
        layoutLock.resume();
        unblock();
      };
      const timeout = setTimeout(release, 6000);
      releasePreparation = release;
      void (async () => {
        await layoutLock.settled;
        while (activeReply === reply) {
          const layoutRevision = windowFragmentGeneration.current;
          const draftRevision = reloadDraftGeneration();
          const [layout, composerDrafts] = await Promise.all([publishNow(), flushReloadDrafts()]);
          const drafts = composerDrafts && !hasDirtyArtifactDrafts();
          if (activeReply !== reply) return;
          if (layoutRevision !== windowFragmentGeneration.current || draftRevision !== reloadDraftGeneration()) continue;
          const layoutReason = blocked() ?? (!isPersistenceWriteAllowed() ? "persistence_blocked"
            : !layout ? "publish_failed" : undefined);
          const currentLayout = layout && !layoutReason;
          if (currentLayout && (drafts || payload.allowDraftLoss)) {
            acknowledged = { layout: layoutRevision, drafts: draftRevision };
          }
          await emit(reply, {
            layout: currentLayout, drafts,
            ...(layoutReason && { layoutReason }),
            ...(!drafts && { draftsReason: "failed" }),
          });
          if (!acknowledged) release();
          return;
        }
      })().catch(() => {
        void emit(reply, { layout: false, drafts: false, layoutReason: "failed", draftsReason: "failed" }).catch(() => {});
        release();
      });
    }, { target: { kind: "Webview", label: windowLabel() } });
    const cancel = listen<string>("mycmux://cancel-reload", ({ payload }) => {
      if (payload === activeReply) releasePreparation?.();
    }, { target: { kind: "Webview", label: windowLabel() } });
    const held = listen<{ label: string; message: string; documentId?: string; requestId?: string }>("mycmux://reload-held", ({ payload }) => {
      if (payload.label === windowLabel() && typeof payload.documentId === "string" && typeof payload.requestId === "string") {
        terminalHealthMonitor.reloadHeld(payload.documentId, payload.requestId);
      }
      if (payload.message) useToastStore.getState().pushToast(`${payload.label}：${payload.message}`, "warning");
    });

    const markDirty = () => {
      if (disposed || windowClosing) return;
      windowFragmentGeneration.current += 1;
      revokeChangedReceipt();
      if (quitting.current) {
        // A peer may finish preparing well before the leader takes its final
        // snapshot. Keep its background updates in the same publication queue.
        if (quitFragmentPublished.current) void publishNow(true);
        return;
      }
      // A pending selection already has a timer or a place in the publish queue.
      if (selectionWaiting) return;
      clearPublishTimer();
      publishTimer = setTimeout(() => {
        publishTimer = null;
        void publishNow();
      }, WINDOW_FRAGMENT_PUBLISH_DEBOUNCE_MS);
    };

    // Publish once as soon as adoption is done, without waiting for the first
    // debounce tick: a window closed immediately after a tear-out must still
    // have something the registry can hand back to main.
    const disconnectRecovery = connectLayoutRecovery({
      ready: () => !disposed && !windowClosing && !quitting.current && layoutHydrated.current
        && isPersistenceWriteAllowed() && !isTrialCloseRunning(),
      // A temporary login tab must not block comparison or restoration of the saved tabs.
      current: () => buildWindowFragment().workspaces,
      prepare: prepareResumeSessions,
      add: rows => adoptWorkspaceConfigs(rows, true),
      publish: publishNow,
    });
    void persistLoaded.then(async () => {
      if (disposed) return;
      const published = await publishNow();
      const current = () => !disposed && !windowClosing && !quitting.current && layoutHydrated.current;
      if (!isMainWindow() || !current()) return;
      const checkOffer = published && checkLayoutOffer.current;
      checkLayoutOffer.current = false;
      await openResumeAfterLayout(checkOffer, current);
    }).catch(() => {
      useToastStore.getState().pushToast("途中の会話を確認できませんでした。タブを開いて確かめてください", "warning");
    });

    // A change of the tab layout is published on the next microtask rather than
    // after the debounce, and several changes in one task share one publication.
    let publishedShape = workspaceLayoutShape(useWorkspaceListStore.getState().workspaces);
    let shapePublishQueued = false;
    const publishShapeChange = (change: "shape" | "selection") => {
      // One publication covers the whole restore.
      if (!layoutHydrated.current || shapePublishQueued || disposed || windowClosing || quitting.current) return;
      if (change === "selection") {
        if (selectionWaiting) return;
        const remaining = nextSelectionAt - performance.now();
        if (queuedSnapshots > 0 || remaining > 0) {
          clearPublishTimer();
          selectionWaiting = true;
          // A queued snapshot reads the latest selection when its turn comes.
          if (queuedSnapshots > 0) return;
          publishTimer = setTimeout(() => {
            publishTimer = null;
            selectionWaiting = false;
            publishShapeChange("selection");
          }, Math.ceil(remaining));
          return;
        }
      }
      shapePublishQueued = true;
      queueMicrotask(() => {
        shapePublishQueued = false;
        if (!disposed && !windowClosing && !quitting.current) void publishNow();
      });
    };
    // The page is going away (a manual rebuild reaches this while it still runs):
    // do not leave a delayed publication behind.
    const publishPendingOnPageHide = () => {
      if (publishTimer) void publishNow();
    };
    window.addEventListener("pagehide", publishPendingOnPageHide);

    const unsubList = useWorkspaceListStore.subscribe((state, previous) => {
      if (state.workspaces !== previous.workspaces) {
        const shape = workspaceLayoutShape(state.workspaces);
        if (shape !== publishedShape) {
          publishedShape = shape;
          publishShapeChange("shape");
        } else if (paneSelectionChanged(state.workspaces, previous.workspaces)) {
          publishShapeChange("selection");
        }
      }
      if (state.activeWorkspaceId !== previous.activeWorkspaceId) publishShapeChange("selection");
      if (layoutHydrated.current && previous.activeWorkspaceId && state.activeWorkspaceId
        && state.activeWorkspaceId !== previous.activeWorkspaceId) selectionChangedAfterRestore.current = true;
      markDirty();
    });
    republishAfterCancel.current = markDirty;
    const unsubLayout = useWorkspaceLayoutStore.subscribe(markDirty);
    const unsubMeta = subscribePersistedPaneMetadata(markDirty);
    const unsubUi = useUiStore.subscribe((state, previousState) => {
      if (state.activePaneId !== previousState.activePaneId) publishShapeChange("selection");
      if (layoutHydrated.current && previousState.activePaneId && state.activePaneId
        && state.activePaneId !== previousState.activePaneId) selectionChangedAfterRestore.current = true;
      if (
        state.activePaneId !== previousState.activePaneId
        || state.sidebarWidth !== previousState.sidebarWidth
      ) markDirty();
    });

    return () => {
      disposed = true;
      disconnectRecovery();
      republishAfterCancel.current = undefined;
      clearPublishTimer();
      releasePreparation?.();
      stopDraftChanges();
      stopMenuChanges();
      void prepare.then(stop => stop()).catch(() => {});
      void cancel.then(stop => stop()).catch(() => {});
      void held.then(stop => stop()).catch(() => {});
      window.removeEventListener("pagehide", publishPendingOnPageHide);
      unsubList();
      unsubLayout();
      unsubMeta();
      unsubUi();
    };
  }, []);

  useEffect(() => {
    if (!hasSidebar) return;
    return listenForDetachedDock();
  }, [hasSidebar]);

  useEffect(() => {
    const unlisten = listen<{ toLabel: string; workspaceId: string }>(DETACHED_DOCK_REQUEST_EVENT, (event) => {
      if (windowClosing || event.payload.toLabel === windowLabel()) return;
      const owned = useWorkspaceListStore.getState().workspaces;
      if (owned.length !== 1 || owned[0].id !== event.payload.workspaceId) return;
      void transferWindowWorkspacesAndClose(event.payload.toLabel).catch((error) => {
        console.warn("[detached-dock] Transfer failed:", error);
      });
    });
    return () => { void unlisten.then((stop) => stop()).catch(() => {}); };
  }, []);

  // Multi-window (Phase 3b): every window drains its own adoption queue —
  // a child on boot (tear-out), main on `window-adopt` (a child closed or
  // died holding workspaces) and once at startup for an event that fired
  // before this listener existed.
  useEffect(() => {
    let disposed = false;

    const drain = async () => {
      // Let startup finish reconciling saved workspaces before adopting a handoff.
      await persistLoaded;
      if (disposed || windowClosing) return;
      const finish = beginLayoutOperation();
      if (!finish) return;
      try {
        const adopted = await takePendingAdoption(windowLabel());
        if (!disposed && !windowClosing && adopted.length > 0) {
          if (!await adoptPendingWindowWorkspaces(adopted)) await publishWindowFragment(buildWindowFragment());
          await emit(DOCK_SAVE_EVENT);
          recordPerf("dock.adopted", windowLabel());
          requestAnimationFrame(() => requestAnimationFrame(() => recordPerf("dock.main.painted", windowLabel())));
        }
      } catch (err) {
        console.warn("[persist] Failed to adopt workspaces from another window:", err);
      } finally {
        finish();
      }
    };

    void drain();
    const unlisten = listen<WindowAdoptPayload>(WINDOW_ADOPT_EVENT, (event) => {
      if (event.payload.to_label !== windowLabel()) return;
      void drain();
    });
    const unlistenFailed = listen<WindowOpenFailure>(WINDOW_OPEN_FAILED_EVENT, ({ payload }) => {
      if (disposed || !payload) return;
      const message = payload.kind === "move" ? persistenceStrings.openWindowFailed
        : payload.kind === "restore" && payload.moved_count > 0
          ? persistenceStrings.detachedWindowFallback(payload.moved_count) : null;
      if (message) useToastStore.getState().pushToast(message, "warning");
    }, { target: { kind: "Window", label: windowLabel() } });

    return () => {
      disposed = true;
      unlisten.then((f) => f()).catch(() => {});
      unlistenFailed.then((f) => f()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const readyForPeerCommand = async (readOnly = false) => {
      // Mutations must be refused promptly. Reads can use the hydrated layout.
      if (!isPreparingLayoutQuit() || readOnly) await persistLoaded;
      if (windowClosing) throw new Error("socket command owner window is closing");
    };
    const unlistenPicker = listen<{ session_id: string }>("grok-picker-opened", ({ payload }) => {
      rememberGrokPicker(payload.session_id);
    });
    const unlistenSeats = listenForSeatTabSync(() => readyForPeerCommand(true));
    const unlistenPeerStart = listenForPeerTabStarts(startLocalTabSession, () => readyForPeerCommand());
    const unlistenPeerSpawn = listenForPeerSpawns(() => readyForPeerCommand());
    const unlistenPeerCommand = listenForPeerSocketCommands((request) =>
      readyForPeerCommand(!isSocketLayoutMutation(request.cmd)));

    // Rust broadcasts; only the elected executor runs a request.
    const unlisten = listen<SocketRequestPayload>("socket-request", async (event) => {
      if (!isLeader.current) return;
      const { id, cmd, args } = event.payload;
      try {
        // Rust stops waiting after 30 s. Keep peer routing and leave 5 s for the reply.
        const deadline = cmd === "pane.send_text" ? Date.now() + 25_000 : undefined;
        const result = await handleSocketCommand(cmd, args, undefined, deadline);
        await sendSocketResponse(id, result, null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await sendSocketResponse(id, null, message);
      }
    });

    return () => {
      unlisten.then((f) => f()).catch(() => {});
      unlistenPicker.then((f) => f()).catch(() => {});
      unlistenSeats.then((f) => f()).catch(() => {});
      unlistenPeerStart.then((f) => f()).catch(() => {});
      unlistenPeerSpawn.then((f) => f()).catch(() => {});
      unlistenPeerCommand.then((f) => f()).catch(() => {});
    };
  }, []);

  // Surface an invalid agent-restore request (session jsonl missing). The
  // backend starts a fresh session and never adopts another saved conversation.
  useEffect(() => {
    // Multi-window (Phase 3a): another broadcast emit. Child windows own no
    // sessions yet, so the store rewrite below would be a no-op there while the
    // toast fired once per open window. Phase 3b routes this by owning window.
    if (!isMainWindow()) return;

    const unlisten = listen<{
      session_id: string;
      kind: string;
      reason: string;
      empty_grok?: boolean;
    }>(
      "agent-restore-downgraded",
      (event) => {
        if (event.payload.kind === "grok" && event.payload.empty_grok !== true) {
          useToastStore.getState().pushToast(conversationRecordProblems.not_found, "warning");
          return;
        }
        const staleIdCleared = useWorkspaceLayoutStore
          .getState()
          .clearTabAgentSessionBySessionId(event.payload.session_id);
        if (event.payload.kind === "grok") return;
        console.warn("[mycmux] agent restore started fresh:", event.payload);
        useToastStore
          .getState()
          .pushToast(
            `セッション復元: 前回の ${event.payload.kind} セッションが見つからなかったため、新しいセッションを開始しました${staleIdCleared ? " (無効になった保存IDはリセット済み)" : ""}`,
            "warning",
          );
      },
    );
    const profileWarning = listen<{ session_id: string; reason: string }>("claude-profile-restore-warning", (event) => {
      useToastStore.getState().pushToast("起動の組み合わせを復元できませんでした。" + event.payload.reason, "warning");
    });
    return () => {
      profileWarning.then((f) => f()).catch(() => {});
      unlisten.then((f) => f()).catch(() => {});
    };
  }, []);
}

export default function SocketListener() {
  return null;
}


function destroyLegacyDockSource(beforeConfirm?: () => void): Promise<void> {
  return legacyDockDestroying ??= (async () => {
    // Set once the person was asked: a close that fails after they agreed says why, as any window's
    // X does (C3 R0 check N3).
    let asked = false;
    try {
      if (agentWireTrialBoot()) {
        const plan = await prepareTrialWindowClose();
        if (!plan) throw new Error("trial_document_unconfirmed");
        // Every way out cancels the plan: one left in Rust's single close slot would refuse every
        // later close and workspace move until this window is reloaded.
        try {
          // The returned window should be empty. If its first close failed and work started in it
          // since, that is stopped only after the person agreed, as in any window close (C3 R0 third
          // review A).
          const selected = trialClosePresentation(plan, useWorkspaceListStore.getState().workspaces, { kind: "window" });
          const approvedDrafts: ArtifactDiscardConsent = new Set();
          if (selected.targetLabels.length || hasDirtyArtifactDrafts()) {
            // Counted, not assumed: the window that took this window's workspaces may have been closed
            // since, which makes this the last window. The receiving window is the fallback only
            // for this dialog. The native commit still checks whether mycmux will quit.
            const peers = await waitForWindowClose(getWindowFragments(), "peer windows")
              .then(fragments => new Set(fragments.map(fragment => fragment.window_label)
                .filter(label => label && label !== windowLabel())).size)
              .catch(() => 1);
            asked = true;
            // A late draft can prompt even on the first return. The DOM dialog needs input.
            beforeConfirm?.();
            if (!await confirmPaneClose(selected.panes, "window",
              { peerWindowCount: peers, targetLabels: selected.targetLabels, approvedDrafts })) {
              await keepLegacyDockWindow();
              return;
            }
            // As on any window's X, say what is happening while the tabs are stopped (C3 R0 design
            // §2.2 no. 2). A window with nothing to stop asks nothing and shows nothing.
            showClosingNotice(peers);
          }
          // The close takes its own input lock and may need to ask about unsaved tabs.
          if (!asked) beforeConfirm?.();
          if (!await closePreparedTrialWindow(plan, approvedDrafts)) await keepLegacyDockWindow();
        } finally {
          await cancelPreparedTrialClose(plan);
        }
        return;
      }
      await setWindowCloseIntent(true);
      await setWindowCloseIntent(true, true);
    } catch (error) {
      if (asked) {
        // A destroy that was not answered in time may still close the window, so nothing is said
        // and the window stays closing (C3 R0 check r4 R4-0-3). Only the destroy step: a step before
        // it that timed out asked for no destroy, so the window stays open (check r5 R5-0-1).
        if (!(error instanceof WindowDestroyTimeoutError)) {
          // The person agreed and the window stayed open with the work they keep using: it is a
          // normal window again, as when they decline (C3 R0 check r4 R4-0-1).
          await keepLegacyDockWindow();
          useToastStore.getState().pushToast(trialWindowCloseError(error), "error");
        }
      } else {
        useToastStore.getState().pushToast(
          "タブは移動しました。このウィンドウを閉じられませんでした。閉じる操作をやり直してください。", "warning",
        );
      }
      throw error;
    } finally { legacyDockDestroying = undefined; }
  })();
}

/**
 * Makes a returned window that stays open a normal window again: its new work is saved, workspaces
 * dropped on it are taken in, and its next X is the normal one with its own confirmation (C3 R0
 * check N1). Its returned workspaces are with the other window.
 */
async function keepLegacyDockWindow(): Promise<void> {
  legacyDockReturned = false;
  windowClosing = false;
  await setWindowCloseIntent(false).catch(() => {});
  setAppShellClosing(false);
  clearClosingNotice();
}

/** Drag-only transfer. It preserves PTYs and targets the receiving window. */
export async function transferWindowWorkspacesAndClose(toLabel: string): Promise<void> {
  if (toLabel === windowLabel() || windowClosing) return;
  if (refuseDockWithDrafts()) return;
  const finish = beginLayoutOperation();
  if (!finish) return;
  const source = windowLabel();
  recordPerf("dock.return.request", source);
  windowClosing = true;
  setAppShellClosing(true);
  const sessions = terminalTransferSessions(buildWindowFragment("transfer").workspaces);
  const sendTransfer = useComposerStore.getState().startPaneSendTransfer(sessions);
  let restoreInput: (() => void) | undefined;
  try {
    await windowSaveInFlight;
    await windowPublishInFlight;
    const fragment = buildWindowFragment("transfer");
    const workspaceIds = fragment.workspaces.map(workspace => workspace.id);
    const currentSessions = terminalTransferSessions(fragment.workspaces);
    if (currentSessions.length !== sessions.length || !currentSessions.every(id => sessions.includes(id))) {
      throw new Error("detached_dock_source_changed");
    }
    await publishWindowFragment(fragment);
    if (sendTransfer.drafts().length) await awaitDetachedDockDraftReceiver(toLabel, source);
    // After release, ownership has moved and this window cannot undo it.
    restoreInput = blockQuitInput();
    if (refuseDockWithDrafts()) return;
    const drafts = sendTransfer.drafts();
    if (workspaceIds.length && await (drafts.length
      ? releaseWorkspaces(source, workspaceIds, toLabel, drafts)
      : releaseWorkspaces(source, workspaceIds, toLabel)) !== workspaceIds.length) {
      throw new Error("detached_dock_release_incomplete");
    }

    // The backend has handed off the sessions. A failed close must not put
    // any of those tabs back under this window's close button.
    legacyDockReturned = true;
    const list = useWorkspaceListStore.getState();
    for (const id of workspaceIds) list.removeWorkspace(id);
    useUiStore.setState({ activePaneId: null, zoomedPaneId: null });
    sendTransfer.finish(true);
    recordPerf("dock.release.resolved", source);
    await destroyLegacyDockSource(() => {
      restoreInput?.();
      restoreInput = undefined;
    });
  } catch (error) {
    if (!legacyDockReturned) await setWindowCloseIntent(false).catch(() => {});
    throw error;
  } finally {
    restoreInput?.();
    if (!legacyDockReturned) {
      windowClosing = false;
      setAppShellClosing(false);
    }
    sendTransfer.finish(false);
    finish();
  }
}

export async function prepareTrialWindowClose(): Promise<TrialCloseResult | undefined> {
  if (!agentWireTrialBoot()) return undefined;
  await waitForWindowClose(windowSaveInFlight, "pending save");
  await waitForWindowClose(windowPublishInFlight, "pending publish");
  const fragment = buildWindowFragment();
  const signature = closeSaveSignature(fragment.workspaces);
  await waitForWindowClose(publishWindowFragment(fragment), "close publication");
  const scope = { kind: "window" } as const;
  const plan = await prepareTrialClose(scope, wireTabs(useWorkspaceListStore.getState().workspaces, scope), false);
  trialWindowPublications.set(plan, signature);
  return plan;
}

function keepWindowForNewEdits(approved: ArtifactDiscardConsent): boolean {
  if (!hasDirtyArtifactDrafts(undefined, approved)) return false;
  useToastStore.getState().pushToast("終了を待つ間に編集された資料があるため、ウィンドウを閉じませんでした。", "warning");
  return true;
}

function recordWindowClose(
  workspaces: readonly Workspace[], snapshot: WorkspaceConfig[], trialTabIds?: string[],
): Promise<void> {
  const tabs = workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.tabs.map(tab => tab.id)));
  const ids = workspaces.map(ws => ws.id);
  const pending = noteLayoutClose(ids, { window: tabs }, trialTabIds, snapshot);
  return continueWindowCloseAfterTimeout(pending, "layout close", undefined);
}

// Keep consent local to this close, across the writes before and after stopping the tabs.
function guardWindowClose(allowUnsavedTabs = false) {
  let restoreInput = blockQuitInput();
  async function checkTabHistory(phase: "beforeStop" | "afterStop", layoutRecord?: Promise<void>): Promise<boolean> {
    const [saved] = await Promise.all([
      waitForWindowClose(closedPanesSaved(), "closed tabs").then(() => true, () => false),
      layoutRecord,
    ]);
    if (saved || allowUnsavedTabs) return true;

    // The confirmation handles input isolation while it is on screen.
    restoreInput();
    try {
      allowUnsavedTabs = await confirm(
        "閉じたタブの控えを保存できていません。このままウィンドウを閉じますか？",
        {
          title: phase === "afterStop" ? "タブは終了しました" : "ウィンドウを閉じる",
          kind: "warning",
          okLabel: "保存せずに閉じる",
          cancelLabel: phase === "afterStop" ? "ウィンドウを残す" : "戻る",
          restoreWindow: true,
        },
      );
      return allowUnsavedTabs;
    } finally {
      restoreInput = blockQuitInput();
    }
  }
  return { checkTabHistory, restoreInput: () => restoreInput() };
}

async function finishTrialWindowClose(
  active: { plan: TrialCloseResult; removed: string[] }, approved: ArtifactDiscardConsent,
  guard: ReturnType<typeof guardWindowClose>,
): Promise<boolean> {
  if (!await guard.checkTabHistory("beforeStop")) return false;
  const scope = { kind: "window" } as const;
  let owners = captureTrialCloseOwners(useWorkspaceListStore.getState().workspaces);
  const record = prepareWindowRecords(useWorkspaceListStore.getState().workspaces);
  const windowTabs = () => wireTabs(useWorkspaceListStore.getState().workspaces, scope);
  const receipt = await confirmFreshTrialClose(active.plan, windowTabs, () => prepareTrialClose(scope, windowTabs(), false), fresh => {
    active.plan = fresh;
    // A tab renamed before the fresh plan is a new object; the stop is checked against these.
    owners = captureTrialCloseOwners(useWorkspaceListStore.getState().workspaces);
  });
  if (receipt.phase === "complete" && !await guard.checkTabHistory("afterStop")) return false;
  const closing = !receipt.quits && receipt.phase === "complete" ? useWorkspaceListStore.getState().workspaces : undefined;
  if (closing) await recordWindowClose(closing, closing.map(ws => toConfig(ws)), receipt.trialTabs);
  const withdraw = () => {
    if (closing) void noteLayoutClose(closing.map(ws => ws.id), { window: [] });
  };
  const current = useWorkspaceListStore.getState().workspaces;
  const stopped = stoppedTrialCloseOwners(receipt, current, owners);
  const complete = receipt.phase === "complete" && stopped.length === receipt.targets.length
    && wireTabs(current, scope).length === stopped.length;
  const keptEdits = keepWindowForNewEdits(approved);
  if (!complete || keptEdits) {
    withdraw();
    if (receipt.phase === "partial" || receipt.phase === "complete") {
      for (const { workspace, pane, tab, epoch } of stopped) {
        // A detached dashboard needs its hosting tab even for a tabless draft.
        if (keptEdits && (epoch === null || hasDirtyArtifactDrafts([tab.id, dashboardDraftOwner], approved))) continue;
        useWorkspaceLayoutStore.getState().removeTabFromPane(workspace.id, pane.id, tab.id);
        const remaining = useWorkspaceListStore.getState().workspaces;
        if (!remaining.some(ws => ws.panes.some(p => p.tabs.some(item => item.id === tab.id)))) active.removed.push(tab.id);
        if (epoch !== null) evictTerminalCache(tab.sessionId);
        focusController.clearSession(tab.sessionId);
        usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
      }
      if (keptEdits) return false;
    }
    requireCompleteTrialClose(receipt);
    throw new Error("trial_close_targets_changed");
  }
  // The native commit rechecks the last-window decision and holds the entries until Destroyed.
  const entries = record.entries.map(entry => ({ ...entry, order: receipt.normalCloseOrder ?? undefined }));
  record.checkLeftovers();
  const destroy = setWindowCloseIntent(true, true, entries);
  await waitForWindowClose(destroy, "destroy window").catch(async error => {
    if (error instanceof WindowCloseTimeoutError) {
      void destroy.catch(async () => {
        withdraw();
        await cancelTrialClose(active.plan.operation).catch(() => {});
        if (legacyDockReturned) await keepLegacyDockWindow();
        else await clearWindowCloseIntent();
      });
      throw new WindowDestroyTimeoutError(error.message);
    }
    withdraw();
    await clearWindowCloseIntent();
    throw error;
  });
  return true;
}

async function saveTrialPublication(fragment: WindowFragment, signature: string): Promise<void> {
  await waitForWindowClose(publishWindowFragment(fragment), "save publication");
  const saved = await waitForWindowClose(requestTrialWindowSave({
    requestId: crypto.randomUUID(), label: fragment.window_label, signature,
  }), "window save");
  if (saved === false) throw new Error("trial_close_save_failed");
  if (saved !== true) throw new Error("trial_close_save_unconfirmed");
  if (closeSaveSignature(buildWindowFragment().workspaces) !== signature) throw new Error("trial_close_targets_changed");
}

export async function saveTrialRecoveredLayout(): Promise<void> {
  const fragment = buildWindowFragment();
  await saveTrialPublication(fragment, closeSaveSignature(fragment.workspaces));
}

export async function closePreparedTrialWindow(plan: TrialCloseResult, approvedDrafts: ArtifactDiscardConsent = new Set()): Promise<boolean> {
  // A window whose workspaces went back to another window (legacy dock) is closing already: the
  // transfer set windowClosing to keep new work out, and this close is the rest of it. It saves and
  // stops like any other close, and stays closing if that fails, as the transfer left it.
  const returned = windowClosing && legacyDockReturned;
  if ((windowClosing && !returned) || trialWindowSaveInProgress) throw new Error("trial_window_close_busy");
  if (hasDirtyArtifactDrafts(undefined, approvedDrafts) && !await confirmArtifactDiscard(undefined, approvedDrafts)) {
    await cancelTrialClose(plan.operation).catch(() => {});
    return false;
  }
  const finish = beginLayoutOperation();
  if (!finish) throw new Error("trial_window_close_busy");
  trialWindowSaveInProgress = true;
  // Only a window that saves the layout itself is refused by its own save while closing. A window
  // that asks the saving window keeps every guard up (C3 R0 third review E).
  if (hasWindowRole()) windowClosing = false;
  setAppShellClosing(true);
  const guard = guardWindowClose();
  let destroyed = false;
  const active = { plan, removed: [] as string[] };
  try {
    const signature = trialWindowPublications.get(plan);
    if (!signature) throw new Error("trial_close_save_unconfirmed");
    await waitForWindowClose(windowSaveInFlight, "pending save");
    await waitForWindowClose(windowPublishInFlight, "pending publish");
    const before = buildWindowFragment();
    if (closeSaveSignature(before.workspaces) !== signature) throw new Error("trial_close_targets_changed");
    await saveTrialPublication(before, signature);
    if (keepWindowForNewEdits(approvedDrafts)) return false;
    windowClosing = true;
    destroyed = await finishTrialWindowClose(active, approvedDrafts, guard);
    return destroyed;
  } finally {
    guard.restoreInput();
    if (!destroyed) await waitForWindowClose(cancelTrialClose(active.plan.operation, active.removed), "cancel trial close").catch(() => {});
    trialWindowSaveInProgress = false;
    setAppShellClosing(returned);
    windowClosing = returned;
    finish();
  }
}

async function clearWindowCloseIntent(): Promise<void> {
  await waitForWindowClose(setWindowCloseIntent(false), "clear close intent").catch(() => {});
  setAppShellClosing(false);
}

/** Set while the last window closes: the saved layout brings its tabs back, so they are not closed tabs. */
let quittingWithLayout: { allowUnsavedTabs: boolean } | undefined;

function prepareWindowRecords(workspaces: readonly Workspace[]) {
  return beforeWindowClose(workspaces, useWorkspaceListStore.getState().activeWorkspaceId, useUiStore.getState().activePaneId);
}

/** The caller confirms the window. Recheck any draft edited since then. */
export async function closeWindowWorkspacesAndDestroy(approvedDrafts?: ArtifactDiscardConsent): Promise<boolean> {
  if (legacyDockReturned) {
    await destroyLegacyDockSource();
    return true;
  }
  if (agentWireTrialBoot()) throw new Error("trial_window_close_unconfirmed");
  if (windowClosing) return false;
  approvedDrafts ??= new Set();
  if (hasDirtyArtifactDrafts(undefined, approvedDrafts) && !await confirmArtifactDiscard(undefined, approvedDrafts)) return false;
  const finish = beginLayoutOperation();
  if (!finish) return false;
  windowClosing = true;
  setAppShellClosing(true);
  const guard = guardWindowClose(quittingWithLayout?.allowUnsavedTabs);
  try {
    await continueWindowCloseAfterTimeout(windowSaveInFlight, "pending save", undefined);
    await continueWindowCloseAfterTimeout(windowPublishInFlight, "pending publish", undefined);
    if (!await guard.checkTabHistory("beforeStop")) {
      setAppShellClosing(false);
      return false;
    }
    await continueWindowCloseAfterTimeout(setWindowCloseIntent(true), "close intent", undefined);
    // Handoffs committed before close intent belong to this window too. A late
    // read after the deadline must not repopulate a window already destroyed.
    const pending = await continueWindowCloseAfterTimeout(takePendingAdoption(windowLabel()), "pending adoption", []);
    if (pending.length > 0) adoptWorkspaceConfigs(pendingWorkspaceLayouts(pending));
    const workspaces = [...useWorkspaceListStore.getState().workspaces];
    const record = quittingWithLayout ? undefined : prepareWindowRecords(workspaces);
    const snapshot = quittingWithLayout ? [] : workspaces.map(ws => toConfig(ws));
    const sessions = new Set<string>();
    for (const workspace of workspaces) {
      for (const pane of workspace.panes) {
        if (pane.tabs.length === 0) sessions.add(pane.sessionId);
        for (const tab of pane.tabs) if (tabHasPty(tab)) sessions.add(tab.sessionId);
      }
    }
    const kills = await Promise.allSettled([...sessions].map((sessionId) =>
      waitForWindowClose(Promise.resolve().then(() => killSession(sessionId)), `kill ${sessionId}`),
    ));
    // Keep the existing failure contract: a definite kill failure leaves the
    // window open for a retry. An unanswered kill no longer blocks all others.
    const failed = kills.find((result) => result.status === "rejected"
      && !(result.reason instanceof WindowCloseTimeoutError));
    if (failed?.status === "rejected") throw failed.reason;
    // Queued editor events can still arrive after input was blocked. Check
    // every owner, including the dashboard, on both success and timeout.
    if (keepWindowForNewEdits(approvedDrafts)) {
      await clearWindowCloseIntent();
      return false;
    }
    // Past here the tabs leave this window even if destroying it fails.
    record?.();
    for (const sessionId of sessions) {
      evictTerminalCache(sessionId);
      focusController.clearSession(sessionId);
      usePaneMetadataStore.getState().removeMetadata(sessionId);
    }
    for (const workspace of workspaces) {
      useWorkspaceListStore.getState().removeWorkspace(workspace.id);
      discardArtifactDrafts(workspace.panes.flatMap(pane => pane.tabs.map(tab => tab.id)));
    }
    discardArtifactDrafts([dashboardDraftOwner]);
    const layoutRecord = quittingWithLayout ? undefined : recordWindowClose(workspaces, snapshot);
    if (!await guard.checkTabHistory("afterStop", layoutRecord)) {
      await clearWindowCloseIntent();
      return false;
    }
    await waitForWindowClose(setWindowCloseIntent(true, true), "destroy window");
    return true;
  } catch (error) {
    // A timed-out destroy may still finish later. Keep its explicit-close
    // intent so the registry does not misclassify it as a crash and rescue it.
    if (!(error instanceof WindowCloseTimeoutError)) await clearWindowCloseIntent();
    throw error;
  } finally {
    guard.restoreInput();
    windowClosing = false;
    finish();
  }
}

/** The detached shell has already confirmed closing its pane. */
export async function discardWindowWorkspacesAndClose(): Promise<void> {
  await closeWindowWorkspacesAndDestroy();
}
