import { migrateSurfaceOpacity } from "../../lib/theme/readingSurfaces";
﻿import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from "react";
import { reportTerminalDiagnostic, diagnosticException, terminalDiagnosticId } from "../../lib/terminalDiagnostics";
import { watchTerminalQueue } from "../../lib/terminalRecoveryDiagnostics";
import { ptyExitConfirmed } from "../../lib/codexRestoreLifecycle";
import { registerManualDisplayRepaint } from "./manualTerminalDisplay";
import { admitPaintRepair } from "./terminalPaintBudget";
import { conversationRecordProblems } from "../../lib/agentSessionConfig";
import { cliAccountLaunchErrorMessage } from "../../lib/cliAccounts";
import { AgentTabConversation } from "./AgentTabConversation";
import { isAgentConversationKind } from "./agentTabConversationModel";
import { resolveAgentConversationKind } from "../../lib/agentConversationKind";
import { resolveDisplayAgentKind } from "../../lib/agentDisplayKind";
import { useAgentTabViewStore } from "../../stores/agentTabViewStore";
import { beginTerminalVisit, useTerminalVisit } from "./useTerminalVisit";
import { TerminalRendererBudget } from "./terminalRendererBudget";
import { hasTearoutSessionAttachment, markTearoutSessionAttached, captureSessionAttachment, failTearoutSessionAttachment } from "../../lib/tearout/sessionAttachment";
import { recordTerminalFlowReceive, startTerminalFlowWrite, finishTerminalFlowWrite, recordTerminalFlowRender } from "../../lib/terminalFlowTrace";
import { useTerminalObservationStore } from "../../stores/terminalObservationStore";
import { Terminal } from "@xterm/xterm";
import { SgrLightRewriter } from "./sgrLightTheme";
import { snapshotTerminalScreen, type TerminalScreenSnapshot } from "./terminalScreenSnapshot";
import { trackTerminalScreenState, resetTerminalScreenState, terminalScreenCursorVisible, terminalScreenThemeFor, terminalScreenPaletteOverrides, resetTerminalScreenColors } from "./terminalScreenState";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { capturePaneFocusReturn, captureTemporaryFocusReturn, focusController } from "../../lib/focusController";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { open } from "@tauri-apps/plugin-shell";
import { emit } from "@tauri-apps/api/event";
import {
  createSession,
  getAgentConversationOwner,
  killSession,
  getSessionChannelId,
  getSessionClickRevision,
  type SessionAttachOptions,
  terminalReconnectSuppression,
  SessionClosedError,
  ackFrontendData,
  getSessionInputRevision,
  getSessionScrollback,
  hasPersistedScrollback,
  isSessionAlive,
  setFrontendVisible,
  resizeSession,
  onPtyExit,
  getTerminalConfig,
  openPathWithDefaultApp,
} from "../../lib/ipc";
import type { FrontendDataBatch } from "../../lib/ipc";
import { withTerminalDeadline } from "../../lib/terminalDeadline";
import { currentPtyRead, ptyReadGeneration, subscribePtyReads, type PtyReadGeneration } from "../../lib/ptyReadGeneration";
import { TerminalStreamHealth, terminalHealthMonitor } from "../../lib/terminalStreamHealth";
import { buildTerminalRecoveryFrame, freezeTerminalScreen } from "./terminalRecoveryFrame";
import {
  TERMINAL_SNAPSHOT_MAX_WRAPPED_LINES,
  terminalSnapshotBounds,
} from "./terminalBufferConstants";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { escapeReply } from "../../lib/interruptConversation";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { usePaneMetadataStore, useUiStore } from "../../stores/workspaceStore";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { IS_MAC } from "../../lib/keybindings";
import { useSettingsStore } from "../../stores/settingsStore";
import { LightDarkColorAdaptController, shouldAdaptLightColorsForPane } from "../../lib/lightDarkColorAdapt";
import { resolveEffectiveTerminalRenderer } from "../../stores/settingsMigration";
import { DEFAULT_TERMINAL_FONT_FAMILY, displayedBackground, useThemeStore } from "../../stores/themeStore";
import { useToastStore } from "../../stores/toastStore";
import { openWatchdogSession } from "../../stores/dispatchWatchdogStore";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { isDetachedDashboardHost } from "../../lib/dashboardHost";
import { requestDashboard } from "../layout/openDashboardForTab";
import { agentSessionAlreadyRunningNotice, findAgentSessionOwner, parseAgentSessionAlreadyRunning } from "../../lib/agentResumeConflict";
import { consumeHandoffLaunchEnv } from "../../lib/handoffLaunchEnv";
import { useDeferredUnmount } from "../../hooks/useDeferredUnmount";
import { noteHumanSent } from "../../lib/humanSent";
import { stripVtSequences } from "../../lib/vtInputScan";
import { observeSessionInput } from "../../lib/inputLineDraft";
import { getTranscriptUserPrompts, type TranscriptPrompt } from "../../lib/livebrief";
import { TerminalTurnChip } from "./TerminalTurnChip";
import {
  getTurnMarkData,
  noteRestoreBoundaryTurn,
  noteTurnInput,
  reanchorTurnMarks,
  seedTurnMarkSnapshots,
  snapshotTurnMarksForReset,
  TURN_MARKS_EVENT,
} from "./terminalTurnMarkers";
import { startsAsAgentTui } from "./agentTuiDetection";
import { TerminalTranscriptPanel } from "./TerminalTranscriptPanel";
import { useTerminalHistoryPanel } from "./useTerminalHistoryPanel";
import { useTerminalArchiveEntry } from "./useTerminalArchiveEntry";
import { isExplicitHistoryKey, isHistoryBoundaryKey } from "./conversationHistoryAdmission";
import { terminalProgressDiagnostics, type TerminalProgressViewport } from "../../lib/terminalProgressDiagnostics";
import { terminalPaneStrings } from "../workspace/terminalPaneStrings";
import { TERMINAL_SEARCH_EVENT } from "./terminalSearchEvents";
import {
  buildTurnListRows,
  createTurnChipVisibilityController,
  resolveTranscriptTurnAction,
  resolveTurnChipState,
  resolveTurnJump,
  resyncScrollbarAfterFit,
  TURN_CHIP_EXIT_MS,
  viewportIsAtBottom,
  type TranscriptTurnIntent,
  type TranscriptTurnRequestPayload,
  type TurnChipMode,
  type TurnChipVisibilityController,
  type TurnListRow,
} from "./terminalTurnChipState";
import {
  createRepaintHoldController,
  REPAINT_HOLD_SETTLE_MS,
  resolveRepaintHoldDeadline,
  shouldHoldRepaint,
} from "./terminalViewportStability";
import {
  restoreTurnMarksFromBufferOnJump,
  restoreTurnMarksFromTranscript,
} from "./turnMarkRestore";
import type { IDisposable, ITheme } from "@xterm/xterm";
import {
  readLiveTerminalAppearance,
  resolveTerminalAppearance,
  useCompositionStore,
} from "../../stores/compositionStore";
import { isStartupSessionPending, markStartupSessionSettled } from "../../lib/startupSessionGate";
import {
  TERMINAL_BATCH_RETAINED_MAX_BYTES,
  TerminalBatchQueue,
} from "../../lib/terminalBatchQueue";
import {
  type CachedTerm,
  type PendingFrontendBatch,
  bumpTerminalWriteCounter,
  getTerminalWriteCounter,
  beginTerminalBufferWrite,
  cancelTerminalBufferWrites,
  cacheOrDisposeOnUnmount,
  chunkedWrite,
  enqueueSessionWrite,
  getTerminalOutputDecoder,
  hasParsedClickBuffer,
  liveTerms,
  isReattachedClickBufferCurrent,
  isTerminalBufferReady,
  isTerminalParsingCurrentOutput,
  markTerminalBufferReady,
  registerCurrentOutputParser,
  planTerminalScrollbackRecovery,
  registerTerminalCacheEvictionCleanup,
  rememberTerminalRawTail,
  replaceTerminalRawTail,
  resetTerminalOutputDecoder,
  sliceBatchAfterScrollbackOffset,
  stashDeferredTerminalBatches,
  takeDeferredTerminalBatches,
  termCache,
  terminalInitialReplayMarkers,
  terminalRawTailBySession,
  terminalScrollbackResyncNeeded,
  terminalSizeCache,
} from "./terminalCache";
import { isLiveTerminalReply, isReplayReport, snapshotOutputRanges, writeTerminalChunk } from "./terminalReplay";
import {
  resolveScrollbackRestorePolicy,
  shouldFinalizePersistedInitialReplay,
} from "./scrollbackRestorePolicy";
import {
  captureTerminalOpenFocus,
  clearActiveTerminalNotification,
  focusTerminalIfNeeded,
  hasTerminalLiveOutput,
  isActiveTerminalInputTarget,
  isPlainTerminalInputEvent,
  markTerminalHasLiveOutput,
  registerTerminalFocusSync,
  registerTerminalWheelFocusGuard,
  shouldAcceptTerminalInput,
} from "./terminalFocusHelpers";
import { disposeSelectionCopyListener, markTerminalSearchSelection, registerSelectionCopyListener } from "./terminalSelectionCopy";
import {
  attachTerminalClick,
  attachTerminalWheelScroll,
  createTerminalMouseModeControlFilter,
  filterTerminalMouseInputSequences,
  filterWheelFocusInputSequences,
  hasTerminalClickMode,
  resetTerminalMouseModeStream,
  stripTerminalMouseModeControlSequences,
  stripTerminalMouseModeControlSequencesForResync,
  stripTerminalMouseModeControlSequencesForSession,
} from "./terminalMouseInputFilter";
import { HTTP_LINK_REGEX, registerArtifactLinkProvider } from "./terminalLinkProvider";
import { recordPerf } from "../../lib/perfTimeline";
import { ANSI_KEYS } from "./terminalThemeColors";
import { buildTerminalOptions, resolveTerminalTheme } from "./terminalOptions";
export { withTerminalOpacity } from "./terminalOptions";
import { buildLaunchRequest, buildAgentRecoveryLaunch, recoveredSessionMarker, type TerminalLaunchParams } from "./terminalLaunchParams";
import { consumeCodexRestoreReason } from "../../lib/codexRestore";
import { createAgentResumeRecovery } from "../../lib/agentResumeRecovery";
import { parseAgentRestoreChoice } from "../../lib/agentRestoreChoice";
import { agentResumeOwnerLocation, openAgentResumeOwner } from "../../lib/agentResumeOwner";
import { AgentResumeRecoveryPanel, resumeRecoveryStrings, type ResumeRecoveryModel } from "./AgentResumeRecoveryPanel";
import { getAgent, getDefaultAgent } from "../../lib/agents";
import { buildNewConversationLaunch, findUnnamedConversation } from "../../lib/terminalPaneLaunch";
import { TerminalAckCoalescer } from "../../lib/terminalAckCoalescer";
import {
  coversPrompt,
  findApprovalMatch,
  hasPromptComposer,
  isChoiceRow,
  resolveWaitingTransition,
  NARROW_COLS,
  scanForApproval,
} from "../../lib/approvalScan";
import { WORKING_INDICATOR_PATTERNS } from "../../lib/workingIndicators";
import { forgetGeminiScreen, observeGeminiScreen, readGeminiScreen } from "../../lib/geminiScreenState";
import { isTurnOver } from "../../lib/seat";
import {
  ASK_QUESTION_TAIL_LINES,
  failAskQuestionRead,
  ingestAskQuestionLines,
  useAskQuestionStore,
} from "../../stores/askQuestionStore";
import {
  askQuestionAttentionId,
  clearAskQuestionEvidence,
  hasPublishedAskQuestionEvidence,
  publishAskQuestionEvidence,
  publishedAskQuestionAttentionId,
  releaseAskQuestionEvidence,
} from "../../lib/askQuestionEvidence";
import { scanRateLimit } from "../../lib/rateLimitScan";
import { claudeAsks, scanAskQuestion } from "../../lib/askQuestionScan";
import { observeTerminalVisibility } from "../../lib/terminalVisibilityTracker";
import { cancelTerminalResync, requestTerminalResync } from "./terminalResyncScheduler";
import {
  bump as bumpPaintStat,
  recordApprovalScan,
  recordCursorBlink,
  recordPtyBatch,
  recordRender,
  recordRenderer,
  recordResync,
  recordTerminalWriteCallback,
  recordTerminalWriteStart,
  recordWebglContextLoss,
  recordWriteParsed,
  recordXtermFocus,
  recordXtermMounted,
  recordXtermUnmounted,
  terminalWriteByteLength,
} from "../../lib/paintStats";
import {
  recordPtyBatchForRecording,
  registerPtyReplayTarget,
} from "../../lib/ptyReplay";
import { shownName } from "../../lib/autoNameOwnership";

export { evictTerminalCache, getTerminalWriteCounter } from "./terminalCache";
export { isTerminalParsingCurrentOutput } from "./terminalCache";
export { allowInactiveTerminalPointerFocus } from "./terminalFocusHelpers";

export { WORKING_INDICATOR_PATTERNS };

// TUI input echo counts as output, so typing may keep the indicator active briefly.
const ACTIVITY_WINDOW_MS = 7000;

// How long a refit waits for the output a terminal missed while hidden or cached (R1). The PTY
// kept its size meanwhile, so that output was laid out for it; written after a refit, xterm wraps
// it at the new width and the screen stays garbled until the program redraws.
const REPLAY_FIT_HOLD_MAX_MS = 1_500;
// Terminals fitted to their pane at least once. Until then a terminal has xterm's default size,
// which says nothing about the pane or the PTY (R1 review MINOR-5).
const fittedTerminals = new WeakSet<Terminal>();

// Notification sound via Web Audio API — short gentle chime
let _audioCtx: AudioContext | null = null;
function playNotificationSound() {
  try {
    if (!_audioCtx) _audioCtx = new AudioContext();
    const ctx = _audioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 880; // A5
    osc.type = "sine";
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.3);
  } catch {
    // Audio not available — silent fallback
  }
}

export const PTY_EXIT_NOTICE = "\r\n\x1b[2m[端末のプログラムが終了しました。このタブを閉じるか、新しいタブを開いてください]\x1b[0m\r\n";

export function reportAgentSessionAlreadyRunning(error: unknown, write: (notice: string) => void): boolean {
  const conflict = parseAgentSessionAlreadyRunning(error);
  if (!conflict) return false;
  const owner = findAgentSessionOwner(useWorkspaceListStore.getState().workspaces, conflict.ownerSessionId);
  write(agentSessionAlreadyRunningNotice(owner ? undefined : conflict.ownerSessionId));
  if (owner) {
    const metadata = usePaneMetadataStore.getState();
    const label = getTabDisplayLabel(owner.tab, true, metadata.metadata, metadata.volatileMetadata);
    useToastStore.getState().pushToast(
      `この会話は「${shownName(owner.workspace.name)} / ${label}」で動いています`,
      "warning",
      { label: "そのタブを開く", run: () => openWatchdogSession(conflict.ownerSessionId) },
    );
  }
  return true;
}

export function createPtyExitReporter(write: (notice: string) => void, onExit?: () => void): () => void {
  let reported = false;
  return () => {
    if (reported) return;
    reported = true;
    write(PTY_EXIT_NOTICE);
    onExit?.();
  };
}


interface XTermWrapperProps {
  // Workspace terminals derive this from pane visibility and tab selection.
  historyVisible?: boolean;
  openedFromLauncher?: boolean;
  workspaceId: string;
  sessionId: string;
  command: string;
  args?: string[];
  agentId?: string;
  agentKind?: "claude" | "codex" | "claude-codex" | "grok";
  onExit?: () => void;
  theme?: ITheme;
  fontSize?: number;
  fontFamily?: string;
  onZoomToggle?: () => void;
  onUrlClick?: (url: string) => void;
  onArtifactLinkClick?: (uri: string, screenPos: { x: number; y: number }) => void;
  cwd?: string;
  launchEnv?: Record<string, string>;
  restoreReason?: "saved-codex-pane";
  initialReplay?: string[];
}

const terminalVisibilityUpdates = new Map<string, Promise<void>>();
const TURN_LIST_PROMPT_CACHE_MS = 30_000;
const TURN_LIST_PROMPT_RETRY_MS = 500;
const TURN_LIST_PROMPT_RETRY_MAX = 5;
const turnListPromptCache = new Map<string, { fetchedAt: number; prompts: TranscriptPrompt[] }>();
export const __turnListPromptCacheForTests = turnListPromptCache;
registerTerminalCacheEvictionCleanup((sessionId) => turnListPromptCache.delete(sessionId));

/** Only a complete question screen needs the backend revision safety check. */
export async function scanTerminalAskQuestion(
  sessionId: string,
  source: readonly string[] | (() => readonly string[]),
  observedAt: number,
  readRevision = getSessionInputRevision,
) {
  const readLines = typeof source === "function" ? source : () => source;
  const lines = readLines();
  if (!scanAskQuestion(lines)) return ingestAskQuestionLines(sessionId, lines, observedAt);
  const observedInputRevision = await readRevision(sessionId);
  // Revision precedes the accepted screen snapshot, as in the original path.
  return ingestAskQuestionLines(sessionId, readLines(), observedAt, observedInputRevision);
}

const SCROLLBACK_RETRY_BASE_MS = 160;
const SCROLLBACK_RETRY_MAX_FAILURES = 6;

/** Stop a broken session from pulling the same scrollback forever. */
export class TerminalScrollbackRetry {
  private failures = 0;
  private retryAt = 0;
  private revision = 0;
  constructor(private readonly now: () => number = () => Date.now()) {}

  reset(): void {
    this.revision += 1;
    this.failures = 0;
    this.retryAt = 0;
  }

  get failureCount(): number { return this.failures; }

  delay(): number | null {
    return this.failures >= SCROLLBACK_RETRY_MAX_FAILURES
      ? null : Math.max(SCROLLBACK_RETRY_BASE_MS, this.retryAt - this.now());
  }

  async run(sync: () => Promise<boolean>, countFailure: () => boolean = () => true): Promise<boolean> {
    if (this.failures >= SCROLLBACK_RETRY_MAX_FAILURES || this.now() < this.retryAt) return false;
    const revision = this.revision;
    const synchronized = await sync().catch(() => false);
    if (revision !== this.revision || !countFailure()) return synchronized;
    if (synchronized) this.reset();
    else {
      this.failures += 1;
      this.retryAt = this.now() + SCROLLBACK_RETRY_BASE_MS * 2 ** (this.failures - 1);
    }
    return synchronized;
  }
}

function tabIdForSession(sessionId: string): string | null {
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === sessionId);
      if (tab) return tab.id;
    }
  }
  return null;
}

function applyTranscriptTurnPayload(sessionId: string, payload: TranscriptTurnRequestPayload): boolean {
  const tabId = tabIdForSession(sessionId);
  if (!tabId) return false;
  // Queue only: the in-pane transcript answers it. Leaving for the Dashboard is
  // now something the reader asks for, not something a turn jump does to them.
  return useDashboardViewStore.getState().queueTranscriptTurnRequest(tabId, payload);
}

function applyTranscriptTurn(sessionId: string, intent: TranscriptTurnIntent): boolean {
  const payload = resolveTranscriptTurnAction(intent, { tabId: tabIdForSession(sessionId) });
  if (!payload) return false;
  return applyTranscriptTurnPayload(sessionId, payload);
}

function queueTerminalVisibilityUpdate(sessionId: string, visible: boolean, channelId: number): Promise<void> {
  const previous = terminalVisibilityUpdates.get(sessionId) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => setFrontendVisible(sessionId, visible, channelId));
  terminalVisibilityUpdates.set(sessionId, next);
  void next
    .catch((error) => {
      console.warn(`[XTermWrapper] Failed to update frontend visibility for ${sessionId}:`, error);
    })
    .finally(() => {
      if (terminalVisibilityUpdates.get(sessionId) === next) {
        terminalVisibilityUpdates.delete(sessionId);
      }
    });
  return next;
}

function buildThemeFromConfig(
  cfg: { background: string; foreground: string; ansi: string[] },
  selectionBackground: string | undefined,
): ITheme {
  const theme: ITheme = {
    background: cfg.background,
    foreground: cfg.foreground,
    cursor: cfg.foreground,
    selectionBackground,
  };
  for (let i = 0; i < ANSI_KEYS.length && i < cfg.ansi.length; i++) {
    (theme as Record<string, string>)[ANSI_KEYS[i] as string] = cfg.ansi[i];
  }
  return theme;
}

// The contrast policy itself lives in compositionStore so live updates, cached
// reattach and cold init cannot drift apart. Media backgrounds retain the
// theme RGB reference, so xterm can correct truecolor as well as ANSI text.

function resolveEffectiveTerminalRendererFromStores(): "webgl" | "dom" {
  const setting = useSettingsStore.getState().terminalRenderer;
  const { mediaActive, terminalOpacity } = readLiveTerminalAppearance();
  return resolveEffectiveTerminalRenderer(setting, mediaActive, terminalOpacity);
}

// Cache terminal config globally - fetched once, reused across all panes
const sgrLightRewriters = new WeakMap<Terminal, SgrLightRewriter>();
const mouseModeSources = new Map<string, PtyReadGeneration>();
subscribePtyReads((id, retired) => { if (retired) mouseModeSources.delete(id); });

let cachedConfig: { theme: ITheme; fontSize: number; fontFamily: string; windowsBuildNumber: number | null } | null = null;
let configPromise: Promise<void> | null = null;

const TERMINAL_SNAPSHOT_MAX_LINE_CHARS = 8192;
const CODING_AGENT_HINT_PATTERN = /\b(?:ctrl|cmd|alt|shift)\+[\w?]+/gi;

// v0.7.1 diag: per-session aggregated write stats flushed every 1 s on console.
type DiagWriteStats = {
  writes: number;
  bytes: number;
  webgl: "on" | "fallback" | "never";
  webglLostAt: number | null;
  replays: number;
  replayLines: number;
};
const diagWriteStats = new Map<string, DiagWriteStats>();
registerTerminalCacheEvictionCleanup((sessionId) => {
  diagWriteStats.delete(sessionId);
});

function diagStatsFor(sessionId: string): DiagWriteStats {
  let stats = diagWriteStats.get(sessionId);
  if (!stats) {
    stats = { writes: 0, bytes: 0, webgl: "never", webglLostAt: null, replays: 0, replayLines: 0 };
    diagWriteStats.set(sessionId, stats);
  }
  return stats;
}

type WebglRendererState = {
  addon: WebglAddon;
  contextLossDisposable?: IDisposable;
};

const webglRendererBudget = new TerminalRendererBudget<Terminal>();
const acceptParkedTerminalKey = () => true;

function rendererDisposer(sessionId: string, term: Terminal): (requester?: Terminal) => boolean {
  return requester => {
    const { disposed } = disposeWebglRenderer(sessionId, term, false);
    if (disposed && requester) rendererDiagnostic("budget-evict", sessionId, term, {
      victim: terminalDiagnosticId(term), requester: terminalDiagnosticId(requester),
    });
    return disposed;
  };
}
// Cache entries bind just the terminal and session, without retaining the mount.
function disposeTerminalRenderer(sessionId: string, term: Terminal): void {
  try { disposeWebglRenderer(sessionId, term, false); }
  finally {
    webglRendererBudget.forget(term);
    webglRendererStates.delete(term);
  }
}
function rendererPriority(term: Terminal): { visible: boolean; focused: boolean } {
  const element = term.element;
  const rect = element?.getBoundingClientRect();
  const visible = Boolean(element && !element.closest("[inert]") && !element.closest("[data-terminal-pane-hidden]")
    && rect && rect.width > 0 && rect.height > 0
    && document.visibilityState !== "hidden"
    && (typeof element.checkVisibility === "function"
      ? element.checkVisibility({ checkVisibilityCSS: true }) : getComputedStyle(element).visibility !== "hidden"));
  return { visible, focused: Boolean(document.hasFocus() && term.textarea && term.textarea === document.activeElement) };
}
function actualTerminalRenderer(term: Terminal): "webgl" | "dom" | "unknown" {
  return webglRendererUnknown.has(term) ? "unknown" : webglRendererStates.has(term) ? "webgl" : "dom";
}
function rendererDiagnostic(event: import("../../lib/terminalDiagnostics").DiagnosticEvent, sessionId: string, term: Terminal, numbers: Record<string, number> = {}, error?: unknown): void {
  const priority = rendererPriority(term);
  reportTerminalDiagnostic("renderer", event, sessionId, term, {
    visible: Number(priority.visible), focused: Number(priority.focused), budget: webglRendererBudget.size,
    attempt: webglRetryCounts.get(term) ?? 0, ...numbers,
  }, { requested: useSettingsStore.getState().terminalRenderer,
    actual: actualTerminalRenderer(term), exception: error === undefined ? "none" : diagnosticException(error) });
}

const webglRendererStates = new WeakMap<Terminal, WebglRendererState>();
const webglRendererFailures = new WeakSet<Terminal>();
const webglRendererUnknown = new WeakSet<Terminal>();
const awaitingDomRender = new WeakSet<Terminal>();
const WEBGL_RETRY_DELAYS_MS = [2_000, 8_000, 30_000];
const webglRetryCounts = new WeakMap<Terminal, number>();
const webglRetryTimers = new WeakMap<Terminal, ReturnType<typeof setTimeout>>();
const webglRetryExhausted = new WeakSet<Terminal>();

function cancelWebglRetry(term: Terminal): void {
  const timer = webglRetryTimers.get(term);
  if (timer === undefined) return;
  clearTimeout(timer); webglRetryTimers.delete(term);
}
function scheduleWebglRetry(sessionId: string, term: Terminal): void {
  if (webglRetryTimers.has(term)) return;
  const attempt = webglRetryCounts.get(term) ?? 0;
  const delay = WEBGL_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) {
    if (!webglRetryExhausted.has(term)) {
      webglRetryExhausted.add(term); rendererDiagnostic("exhausted", sessionId, term);
    }
    return;
  }
  webglRetryTimers.set(term, setTimeout(() => {
    webglRetryTimers.delete(term);
    if (!webglRendererFailures.has(term)) return;
    // Only an executed attempt spends the finite budget, not a cancelled timer.
    webglRetryCounts.set(term, attempt + 1);
    webglRendererFailures.delete(term);
    rendererDiagnostic("retry", sessionId, term);
    if (webglRendererUnknown.has(term) && !disposeWebglRenderer(sessionId, term, true).disposed) {
      webglRendererFailures.add(term); scheduleWebglRetry(sessionId, term); return;
    }
    enableWebglRenderer(sessionId, term);
  }, delay));
}
function refreshDomRenderer(sessionId: string, term: Terminal): boolean {
  if (actualTerminalRenderer(term) !== "dom" || term.rows <= 0 || term.cols <= 0) return false;
  awaitingDomRender.add(term);
  try {
    term.refresh(0, term.rows - 1);
    return true; // readiness is logged only by a subsequent onRender event.
  } catch (error) {
    awaitingDomRender.delete(term);
    rendererDiagnostic("dispose-result", sessionId, term, { dom_ready: 0 }, error);
    return false;
  }
}
function disposeWebglRenderer(
  sessionId: string, term: Terminal, fallback: boolean, contextLost = false,
): { disposed: boolean; refreshed?: boolean } {
  const rendererState = webglRendererStates.get(term);
  if (contextLost) rendererDiagnostic("context-loss", sessionId, term);
  let disposed = true;
  let refreshed: boolean | undefined;
  if (rendererState) {
    try { rendererState.contextLossDisposable?.dispose(); } catch { /* still dispose addon */ }
    try { rendererState.addon.dispose(); } catch (error) {
      disposed = false; webglRendererUnknown.add(term);
      rendererDiagnostic("dispose-result", sessionId, term, { dispose_ok: 0, dom_ready: 0 }, error);
    }
    if (disposed) webglRendererStates.delete(term);
  }
  if (disposed) {
    webglRendererBudget.forget(term); webglRendererUnknown.delete(term);
    if (rendererState) {
      refreshed = refreshDomRenderer(sessionId, term);
      rendererDiagnostic("dispose-result", sessionId, term, { dispose_ok: 1, dom_ready: 0 });
    }
    recordRenderer(sessionId, "dom");
  }
  const stats = diagStatsFor(sessionId);
  stats.webgl = fallback ? "fallback" : "never";
  if (contextLost) {
    webglRendererFailures.add(term);
    stats.webglLostAt = Date.now(); recordWebglContextLoss(sessionId);
    scheduleWebglRetry(sessionId, term);
  } else { cancelWebglRetry(term); }
  return { disposed, refreshed };
}
function repaintTerminalDisplay(sessionId: string, term: Terminal): void {
  const { disposed, refreshed } = actualTerminalRenderer(term) === "dom" && webglRetryTimers.has(term)
    ? { disposed: true, refreshed: refreshDomRenderer(sessionId, term) }
    : disposeWebglRenderer(sessionId, term, true);
  if (!disposed || !(refreshed ?? refreshDomRenderer(sessionId, term))) {
    throw new Error("Terminal display repaint failed");
  }
}
function enableWebglRenderer(sessionId: string, term: Terminal): void {
  if (webglRendererUnknown.has(term)) webglRendererFailures.add(term);
  if (webglRendererFailures.has(term)) {
    diagStatsFor(sessionId).webgl = "fallback";
    // Cached return re-arms cancelled timers without resetting/spending budget.
    scheduleWebglRetry(sessionId, term); return;
  }
  if (webglRendererStates.has(term)) {
    webglRendererBudget.touch(term); diagStatsFor(sessionId).webgl = "on"; return;
  }
  if (!webglRendererBudget.reserve(term, rendererDisposer(sessionId, term), () => rendererPriority(term),
    protectedBudget => rendererDiagnostic("budget-denied", sessionId, term, { budget_protected: Number(protectedBudget) }))) {
    diagStatsFor(sessionId).webgl = "fallback"; refreshDomRenderer(sessionId, term); return;
  }
  try {
    const addon = new WebglAddon();
    const state: WebglRendererState = { addon };
    webglRendererStates.set(term, state);
    state.contextLossDisposable = addon.onContextLoss(() => {
      if (webglRendererStates.get(term) !== state) return;
      disposeWebglRenderer(sessionId, term, true, true);
    });
    term.loadAddon(addon);
    if (webglRendererStates.get(term)?.addon === addon) {
      diagStatsFor(sessionId).webgl = "on"; recordRenderer(sessionId, "webgl");
      awaitingDomRender.delete(term); webglRendererUnknown.delete(term);
      webglRetryCounts.delete(term); webglRetryExhausted.delete(term);
      webglRendererFailures.delete(term); cancelWebglRetry(term);
    }
  } catch (error) {
    // Reuse the exact cleanup path even after a partially completed load.
    const { disposed, refreshed } = disposeWebglRenderer(sessionId, term, true);
    if (disposed && refreshed === undefined) refreshDomRenderer(sessionId, term);
    webglRendererFailures.add(term);
    rendererDiagnostic("dispose-result", sessionId, term, { dom_ready: 0, dispose_ok: Number(disposed) }, error);
    scheduleWebglRetry(sessionId, term);
  }
}
function applyTerminalRenderer(sessionId: string, term: Terminal, renderer: "webgl" | "dom"): void {
  if (renderer === "webgl") { enableWebglRenderer(sessionId, term); }
  else {
    webglRendererFailures.delete(term); webglRetryCounts.delete(term); webglRetryExhausted.delete(term);
    disposeWebglRenderer(sessionId, term, false);
  }
}

// Flush per-session write stats once per second. Idle sessions are skipped.
// Debug builds only — `import.meta.env.DEV` is statically false in production,
// so Vite drops this interval (and its per-second console spam) entirely.
if (typeof window !== "undefined" && import.meta.env.DEV) {
  window.setInterval(() => {
    for (const [sid, s] of diagWriteStats) {
      if (s.writes === 0 && s.replays === 0 && s.webglLostAt === null) continue;
      console.log(
        `[mycmux-diag xterm:${sid}] writes/s=${s.writes} bytes/s=${s.bytes} webgl=${s.webgl} replays=${s.replays} replay_lines=${s.replayLines}`,
      );
      s.writes = 0;
      s.bytes = 0;
      s.replays = 0;
      s.replayLines = 0;
    }
  }, 1000);
}
const DEFAULT_TERMINAL_LINE_HEIGHT = 1.35;

function readLiveTerminalFont() {
  const { dragPreview, fontSize, fontFamily, lineHeight } = useThemeStore.getState();
  return {
    fontSize: dragPreview?.fontSize ?? fontSize ?? cachedConfig?.fontSize ?? 14,
    fontFamily: fontFamily ?? cachedConfig?.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY,
    lineHeight: dragPreview?.lineHeight ?? lineHeight ?? DEFAULT_TERMINAL_LINE_HEIGHT,
  };
}

function cleanTerminalSnapshotLine(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\x1b\].*?\x07/g, "")
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "")
    .trim();
}

function hasHighReplacementCharRatio(text: string): boolean {
  if (text.length === 0) return false;
  const replacements = [...text].filter((char) => char === "\uFFFD").length;
  return replacements / [...text].length > 0.3;
}

type TerminalBufferLineOptions = {
  excludeInitialReplay?: boolean;
};

export function hasTerminalBuffer(sessionId: string, requireParsed = false): boolean {
  const term = liveTerms.get(sessionId) ?? termCache.get(sessionId)?.term;
  return Boolean(term && (!requireParsed || isTerminalBufferReady(term)));
}

export function hasMountedTerminal(sessionId: string): boolean {
  return liveTerms.has(sessionId);
}

/** Reads a Gemini screen; marks the tab and rings once when it starts waiting for the user. */
export function observeGeminiTab(sessionId: string, lines: readonly string[] | null): void {
  const report = observeGeminiScreen(sessionId, lines);
  if (report === null) return;
  const panes = usePaneMetadataStore.getState();
  if (report !== "approval" && report !== "input") {
    if (panes.metadata[sessionId]?.agentStatus === "waiting") panes.clearAgentStatus(sessionId);
    return;
  }
  panes.setMetadata(sessionId, { agentStatus: "waiting" });
  if (useUiStore.getState().activePaneId === sessionId || !useSettingsStore.getState().notificationsEnabled) return;
  // 5 = the key the question card uses.
  if (usePaneMetadataStore.getState().notifyWaiting(sessionId, 5)
    && useSettingsStore.getState().notificationSoundEnabled) {
    playNotificationSound();
  }
}

/** Read the displayed physical rows without changing the PC viewport. */
export function getTerminalBufferScreen(sessionId: string, scrollback: unknown): TerminalScreenSnapshot {
  const term = liveTerms.get(sessionId) ?? termCache.get(sessionId)?.term;
  if (!term) throw new Error("no terminal buffer for session");
  return snapshotTerminalScreen(term, terminalScreenThemeFor(term, term.options.theme), {
    scrollback, cursorVisible: terminalScreenCursorVisible(term), paletteOverrides: terminalScreenPaletteOverrides(term),
  });
}

/** Read the last N non-empty logical lines of a pane's xterm buffer, ANSI/control-char stripped. */
export function getTerminalBufferLines(
  sessionId: string,
  maxLines: number,
  options: TerminalBufferLineOptions = {},
): string[] {
  const term = liveTerms.get(sessionId) ?? termCache.get(sessionId)?.term;
  if (!term || maxLines <= 0) return [];
  const hasLiveOutput = hasTerminalLiveOutput(sessionId);
  if (options.excludeInitialReplay && !hasLiveOutput) return [];
  try {
    const buf = term.buffer.active;
    const result: string[] = [];
    const replayMarker = options.excludeInitialReplay ? terminalInitialReplayMarkers.get(sessionId) : undefined;
    const replayBoundary = replayMarker && replayMarker.line >= 0 ? replayMarker.line : 0;
    const { bottom, minLineIndex } = terminalSnapshotBounds(buf, maxLines, replayBoundary);

    let lineIndex = bottom;
    while (lineIndex >= minLineIndex && result.length < maxLines) {
      let firstLineIndex = lineIndex;
      let wrappedRows = 0;
      while (
        firstLineIndex > minLineIndex &&
        wrappedRows < TERMINAL_SNAPSHOT_MAX_WRAPPED_LINES &&
        buf.getLine(firstLineIndex)?.isWrapped
      ) {
        firstLineIndex--;
        wrappedRows++;
      }

      let logicalLine = "";
      for (let i = firstLineIndex; i <= lineIndex; i++) {
        const lineObj = buf.getLine(i);
        if (!lineObj) continue;
        const nextIsWrapped = i < lineIndex && Boolean(buf.getLine(i + 1)?.isWrapped);
        const part = lineObj.translateToString(!nextIsWrapped);
        const remaining = TERMINAL_SNAPSHOT_MAX_LINE_CHARS - logicalLine.length;
        if (remaining > 0) {
          logicalLine += part.slice(0, remaining);
        }
      }

      const text = cleanTerminalSnapshotLine(logicalLine);
      if (text.length > 0 && !hasHighReplacementCharRatio(text)) {
        result.push(text);
      }

      lineIndex = firstLineIndex - 1;
    }
    return result.reverse();
  } catch {
    return [];
  }
}
function isShortcutHintLine(line: string): boolean {
  const shortcutCount = (line.match(CODING_AGENT_HINT_PATTERN) ?? []).length;
  return (
    shortcutCount >= 2
    || /shift\+enter/i.test(line)
    || /enter\s+(?:to|=)\s*(?:send|submit|continue|confirm)/i.test(line)
    || /esc\s+to\s+(?:interrupt|cancel)/i.test(line)
  );
}

function getShiftEnterSequence(command: string, processTitle?: string): string {
  const commandParts = command.split(/[\\/]/);
  const commandName = commandParts[commandParts.length - 1]
    ?.replace(/\.exe$/i, "")
    .toLowerCase();
  const processParts = processTitle?.split(/[\\/]/);
  const processName = processParts?.[processParts.length - 1]
    ?.replace(/\.exe$/i, "")
    .toLowerCase();
  if (commandName === "codex" || processName === "codex") {
    return "\x1b[13;2u";
  }
  return "\x1b[200~\n\x1b[201~";
}

function ensureConfigLoaded(): Promise<void> {
  if (cachedConfig) return Promise.resolve();
  if (configPromise) return configPromise;
  configPromise = getTerminalConfig()
    .then((cfg) => {
      // Ghostty/native terminals use physical pixels; xterm.js in a webview uses CSS pixels.
      // Scale up: values below 12 are physical-pixel sizes (e.g. Ghostty font-size = 9)
      // and need to be multiplied to look correct in the webview.
      const rawSize = cfg.font_size;
      const scaled = rawSize < 12 ? Math.round(rawSize * 1.6) : rawSize;
      const fontSize = Math.max(14, scaled);
      cachedConfig = {
        theme: buildThemeFromConfig(
          cfg,
          useThemeStore.getState().theme.terminal.selectionBackground,
        ),
        fontSize,
        fontFamily: `'${cfg.font_family}', monospace`,
        windowsBuildNumber: cfg.windows_build_number,
      };
    })
    .catch(() => {
      cachedConfig = null;
      configPromise = null;
    });
  return configPromise;
}

export { TERMINAL_SEARCH_EVENT } from "./terminalSearchEvents";

export default memo(function XTermWrapper({
  historyVisible = true,
  openedFromLauncher = false,
  workspaceId,
  sessionId,
  command,
  args = [],
  agentId,
  agentKind,
  onExit,
  theme,
  fontSize,
  fontFamily,
  onZoomToggle,
  onUrlClick,
  onArtifactLinkClick,
  cwd,
  launchEnv,
  restoreReason,
  initialReplay,
}: XTermWrapperProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const agentTabContent = useSettingsStore(state => state.agentTabContent);
  const conversationTabId = tabIdForSession(sessionId);
  const chosenTabView = useAgentTabViewStore(state => conversationTabId ? state.views[conversationTabId] : undefined);
  const { visiting: visitingTerminal, returned: visitReturned } = useTerminalVisit(conversationTabId, sessionId);
  const tabView = visitingTerminal ? "terminal" : chosenTabView ?? agentTabContent;
  const conversationRequests = useAgentTabViewStore(state => conversationTabId ? state.conversationRequests[conversationTabId] ?? 0 : 0);
  // Only a person's switch moves focus to the reply box, never a change of the default in settings.
  const composerFocusRequest = useRef({ chosenTabView, conversationRequests, request: 0 });
  if (composerFocusRequest.current.chosenTabView !== chosenTabView) {
    composerFocusRequest.current.chosenTabView = chosenTabView;
    visitReturned.current = false;
    if (chosenTabView === "conversation") composerFocusRequest.current.request++;
  }
  // Asked for while it waited: the choice was the conversation already.
  if (composerFocusRequest.current.conversationRequests < conversationRequests) {
    visitReturned.current = false;
    composerFocusRequest.current.request++;
  }
  composerFocusRequest.current.conversationRequests = conversationRequests;
  const conversationAgentKind = usePaneMetadataStore(state => resolveAgentConversationKind(
    state.volatileMetadata[sessionId], state.metadata[sessionId]?.agentKind, agentKind,
  ));
  const { transcriptPanelOpen, transcriptPanelFocusRequest, setTranscriptPanelOpen, closeTranscriptPanel: closeHistoryPanel, openAccepted } = useTerminalHistoryPanel(sessionId, historyVisible);
  // The history panel reads over the terminal. It covers the conversation without changing the choice.
  const conversationWanted = !!conversationTabId && !transcriptPanelOpen
    && isAgentConversationKind(conversationAgentKind) && tabView === "conversation";
  const [conversationReady, setConversationReady] = useState(false);
  const conversationFocusWasInside = useRef(false);
  const reportConversationVisible = useCallback((ready: boolean, focusedInside = false) => {
    conversationFocusWasInside.current = focusedInside;
    setConversationReady(ready);
  }, []);
  const [measuredFallbackHeight, setMeasuredFallbackHeight] = useState(0);
  const conversationFallbackHeight = conversationWanted ? measuredFallbackHeight : 0;
  const conversationCovered = conversationWanted && conversationReady;
  useLayoutEffect(() => {
    if (!conversationTabId) return;
    const store = useAgentTabViewStore.getState();
    store.setConversationVisible(conversationTabId, conversationCovered);
    return () => store.setConversationVisible(conversationTabId, false);
  }, [conversationTabId, conversationCovered]);
  const conversationCoveredRef = useRef(conversationCovered);
  conversationCoveredRef.current = conversationCovered;
  const resetPaintVisibilityRef = useRef<(() => void) | null>(null);
  // The style that hides a covered terminal leaves its box alone, so no observer reports it: without this
  // the terminal keeps the rows from before the conversation, and the prompt it was opened for is not there.
  const coverChangedRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    resetPaintVisibilityRef.current?.();
    coverChangedRef.current?.();
  }, [conversationCovered, historyVisible]);
  const conversationInputRef = useRef<HTMLTextAreaElement>(null);
  const [conversationSearchRequest, setConversationSearchRequest] = useState(0);
  const conversationFocusTarget = useCallback(() => conversationCoveredRef.current ? {
    focus: () => {
      const input = conversationInputRef.current;
      if (input && !input.disabled) input.focus();
      else input?.closest<HTMLElement>("[data-terminal-transcript-panel]")?.focus();
    },
    containsActiveElement: () => Boolean(conversationInputRef.current?.closest("[data-terminal-transcript-panel]")?.contains(document.activeElement)),
  } : null, []);
  const showConversationTerminal = useCallback(() => {
    const tabId = tabIdForSession(sessionId);
    if (tabId) beginTerminalVisit(tabId, sessionId);
  }, [sessionId]);
  const stopConversationReply = useCallback(() => {
    escapeReply(sessionId, conversationAgentKind);
  }, [sessionId, conversationAgentKind]);
  const historyPanelOpeningRef = useRef(false);
  const previousConversationCovered = useRef(false);
  const previousConversationView = useRef(tabView);
  useEffect(() => {
    const chosenViewChanged = previousConversationView.current !== tabView;
    const uncoveredOutsideConversation = previousConversationCovered.current && !conversationCovered && !conversationFocusWasInside.current;
    if ((chosenViewChanged && tabView === "terminal" || uncoveredOutsideConversation) && !historyPanelOpeningRef.current && historyVisible && !document.hidden
      && !useDashboardViewStore.getState().open && useUiStore.getState().activePaneId === sessionId) focusController.focusSessionSoon(sessionId);
    previousConversationCovered.current = conversationCovered;
    previousConversationView.current = tabView;
  }, [tabView, conversationCovered, historyVisible, sessionId]);
  // Nobody asked for the end of a visit, so the keyboard moves to the reply only from the terminal this covers.
  useEffect(() => {
    if (!visitReturned.current || !conversationCovered) return;
    visitReturned.current = false;
    const target = conversationFocusTarget();
    const focused = document.activeElement;
    // The terminal and the reply field below it are both under the conversation now.
    if (target && !target.containsActiveElement() && useUiStore.getState().activePaneId === sessionId && (!focused || focused === document.body
      || containerRef.current?.closest("[data-agent-tab-surface]")?.contains(focused))) target.focus();
  }, [visitingTerminal, visitReturned, conversationCovered, sessionId, conversationFocusTarget]);
  const isAtBottomRef = useRef(true);
  const syncResizeRef = useRef<(force?: boolean) => void>(() => {});
  useLayoutEffect(() => { syncResizeRef.current(true); }, [conversationFallbackHeight]);
  const settingsResizeTimerRef = useRef<number | null>(null);
  // Latest-value mirror of the PTY launch parameters. The terminal effect below
  // is keyed on [sessionId] alone (adding these would respawn the terminal on
  // every metadata update), so anything it reads *after* its first synchronous
  // pass — above all the async attach — must go through this ref instead of the
  // frozen closure. See terminalLaunchParams.ts for the failure it prevents.
  //
  // Refreshed during render rather than in an effect on purpose: the attach path
  // can resume from an in-flight promise between a commit and the passive-effect
  // flush, and that gap is exactly the race this ref exists to close. Safe here
  // because the values are derived from store state that never rolls back, and
  // this component is rendered without Suspense/transitions.
  const launchParamsRef = useRef<TerminalLaunchParams>({
    command,
    args,
    cwd,
    launchEnv,
    restoreReason,
  });
  launchParamsRef.current = { command, args, cwd, launchEnv };
  if (restoreReason) launchParamsRef.current.restoreReason = restoreReason;

  const [resumeRecovery, setResumeRecovery] = useState<ResumeRecoveryModel | null>(null);
  const [resumeConfirmation, setResumeConfirmation] = useState<{ working: boolean; hidden: boolean } | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeError, setResumeError] = useState(false);
  const resumeConfirmationRef = useRef<((yes: boolean) => void) | null>(null);
  const resumeFocusReturnRef = useRef<ReturnType<typeof capturePaneFocusReturn> | null>(null);
  const confirmedResumeFocusReturnRef = useRef<{
    restore: ReturnType<typeof capturePaneFocusReturn>;
    temporary: HTMLElement | null;
  } | null>(null);
  const resumeActionsRef = useRef({
    openOwner: () => {}, takeover: () => {}, fresh: () => {},
    original: (_id: string) => {}, saved: () => {}, cancel: () => {},
  });
  // Set while the new-conversation question was turned down: opening the tab again asks again.
  const askAgainRef = useRef<(() => void) | null>(null);
  const wasHiddenRef = useRef(false);
  useEffect(() => {
    if (!historyVisible) { wasHiddenRef.current = true; return; }
    if (!wasHiddenRef.current) return;
    wasHiddenRef.current = false;
    askAgainRef.current?.();
  }, [historyVisible]);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [turnChip, setTurnChip] = useState<{
    index: number;
    total: number;
    label: string;
    canPrev: boolean;
    canNext: boolean;
    mode: TurnChipMode;
  } | null>(null);
  const [chipWanted, setChipWanted] = useState(false);
  // Observable from outside (E2E / CDP): why the chip is or is not eligible.
  const [turnChipDiag, setTurnChipDiag] = useState<{ marks: number; buffer: string; mode: string }>({ marks: 0, buffer: "", mode: "" });
  const lastBufferTypeRef = useRef<string | null>(null);
  const [turnListRows, setTurnListRows] = useState<TurnListRow[]>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchFocusReturnRef = useRef<ReturnType<typeof capturePaneFocusReturn> | null>(null);
  useEffect(() => () => {
    searchFocusReturnRef.current?.cancel();
    resumeFocusReturnRef.current?.cancel();
    confirmedResumeFocusReturnRef.current?.restore.cancel();
  }, []);
  const openSearch = useCallback(() => {
    searchFocusReturnRef.current?.cancel();
    focusController.request("programmatic", { sessionId, focus: false });
    searchFocusReturnRef.current = captureTemporaryFocusReturn(
      containerRef.current?.parentElement ?? null,
      containerRef.current?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea") ?? null,
      () => searchInputRef.current?.parentElement ?? null,
    );
    setIsSearchOpen(true);
    searchInputRef.current?.focus();
  }, [sessionId]);

  useEffect(() => {
    if (isSearchOpen) searchInputRef.current?.focus();
  }, [isSearchOpen]);
  const previousSearchCovered = useRef(conversationCovered);
  useEffect(() => {
    if (!previousSearchCovered.current && conversationCovered && isSearchOpen) {
      setIsSearchOpen(false);
      setSearchQuery("");
      searchAddonRef.current?.clearDecorations();
    }
    previousSearchCovered.current = conversationCovered;
  }, [conversationCovered, isSearchOpen]);

  useEffect(() => {
    const handleSearchRequest = (event: Event) => {
      if ((event as CustomEvent<{ sessionId?: string }>).detail?.sessionId !== sessionId) return;
      if (conversationCoveredRef.current) setConversationSearchRequest(request => request + 1);
      else openSearch();
    };
    window.addEventListener(TERMINAL_SEARCH_EVENT, handleSearchRequest);
    return () => window.removeEventListener(TERMINAL_SEARCH_EVENT, handleSearchRequest);
  }, [sessionId, openSearch]);
  const turnChipRafRef = useRef<number | null>(null);
  const lastTurnChipRef = useRef<typeof turnChip>(null);
  const refreshTurnChipRef = useRef<() => void>(() => {});
  const turnListRequestRef = useRef(0);
  const turnChipVisibilityRef = useRef<TurnChipVisibilityController | null>(null);
  const turnListOpenRef = useRef(false);
  historyPanelOpeningRef.current = transcriptPanelOpen;
  useLayoutEffect(() => {
    if (!conversationTabId || !transcriptPanelOpen) return;
    const store = useAgentTabViewStore.getState();
    store.setHistoryCloser(conversationTabId, () => setTranscriptPanelOpen(false));
    return () => store.setHistoryCloser(conversationTabId, null);
  }, [conversationTabId, transcriptPanelOpen, setTranscriptPanelOpen]);
  const archiveEntry = useTerminalArchiveEntry(sessionId, tabIdForSession(sessionId), containerRef, termRef, transcriptPanelOpen, openAccepted, historyVisible);
  const archiveEntryRef = useRef(archiveEntry); archiveEntryRef.current = archiveEntry;
  const searchOpenRef = useRef(isSearchOpen); searchOpenRef.current = isSearchOpen;
  const closeTranscriptPanel = useCallback(() => {
    if (!archiveEntryRef.current.close()) useToastStore.getState().pushToast("端末の表示が更新されたため、現在の端末に戻りました", "info");
    closeHistoryPanel();
  }, [closeHistoryPanel]);
  const transcriptPanelOpenRef = useRef(transcriptPanelOpen);
  transcriptPanelOpenRef.current = transcriptPanelOpen;
  const progressViewportRef = useRef<(() => TerminalProgressViewport | null) | null>(null);
  const progressDiagnosticsEnabled = useSettingsStore((state) => state.terminalProgressDiagnosticsEnabled);
  const turnListRetryTimerRef = useRef<number | null>(null);
  const chipWantedRef = useRef(false);
  const turnChipExitMsRef = useRef<number | null>(null);
  if (turnChipExitMsRef.current == null) {
    turnChipExitMsRef.current =
      typeof window !== "undefined"
        && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ? 0
        : TURN_CHIP_EXIT_MS;
  }
  const { mounted: turnChipMounted, closing: turnChipLeaving } = useDeferredUnmount(
    chipWanted,
    turnChipExitMsRef.current,
  );
  const hasTurnTranscript = startsAsAgentTui(command, args, agentId, agentKind, launchEnv);

  const refreshTurnChip = useCallback(() => {
    if (turnChipRafRef.current != null) return;
    turnChipRafRef.current = requestAnimationFrame(() => {
      turnChipRafRef.current = null;
      const hideChip = (immediate: boolean): void => {
        if (immediate && lastTurnChipRef.current !== null) {
          lastTurnChipRef.current = null;
          setTurnChip(null);
        }
        if (chipWantedRef.current) {
          chipWantedRef.current = false;
          setChipWanted(false);
        }
      };
      const currentTerm = termRef.current;
      if (!currentTerm) {
        hideChip(true);
        setTurnChipDiag((prev) => (
          prev.marks === 0 && prev.buffer === "" && prev.mode === ""
            ? prev
            : { marks: 0, buffer: "", mode: "" }
        ));
        lastBufferTypeRef.current = null;
        return;
      }
      const buf = currentTerm.buffer.active;
      // Read the real position here rather than trusting the last onScroll: a
      // cached terminal re-attached while scrolled up never fires onScroll, and
      // the visibility timers must not depend on event ordering with the rAF.
      isAtBottomRef.current = buf.viewportY >= buf.baseY;
      // Only a real normal<->alternate flip discards the look-back history. The
      // first refresh after mount / session switch must not, or it would eat the
      // wheel intent that triggered it.
      const previousBufferType = lastBufferTypeRef.current;
      lastBufferTypeRef.current = buf.type;
      if (previousBufferType !== null && previousBufferType !== buf.type) {
        turnChipVisibilityRef.current?.reset({ preserveIntent: true });
      }
      const marks = getTurnMarkData(sessionId);
      const state = resolveTurnChipState({
        marks,
        viewportY: buf.viewportY,
        isAtBottom: isAtBottomRef.current,
        bufferType: buf.type,
        hasTranscript: hasTurnTranscript,
      });
      const mode = state?.mode ?? "";
      setTurnChipDiag((prev) => (
        prev.marks === marks.length && prev.buffer === buf.type && prev.mode === mode
          ? prev
          : { marks: marks.length, buffer: buf.type, mode }
      ));
      const visible = turnChipVisibilityRef.current?.setAtBottom(isAtBottomRef.current) ?? false;
      if (!state) {
        hideChip(true);
        return;
      }
      const next = {
        ...state,
        label: state.mode === "transcript"
          ? (marks[marks.length - 1]?.label ?? "")
          : (marks[state.index]?.label ?? ""),
      };
      const prev = lastTurnChipRef.current;
      const same = Boolean(
        prev &&
        prev.index === next.index &&
        prev.total === next.total &&
        prev.label === next.label &&
        prev.canPrev === next.canPrev &&
        prev.canNext === next.canNext &&
        prev.mode === next.mode,
      );
      lastTurnChipRef.current = next;
      if (!visible) {
        hideChip(false);
        return;
      }
      if (!chipWantedRef.current) {
        chipWantedRef.current = true;
        setChipWanted(true);
        setTurnChip(next);
        return;
      }
      if (same) return;
      setTurnChip(next);
    });
  }, [hasTurnTranscript, sessionId]);
  refreshTurnChipRef.current = refreshTurnChip;

  const runTurnJump = useCallback((
    intent: { kind: "step"; direction: -1 | 1 } | { kind: "mark"; markIndex: number },
  ) => {
    const currentTerm = termRef.current;
    const mode = lastTurnChipRef.current?.mode ?? "scroll";
    const restored = restoreTurnMarksFromBufferOnJump(sessionId, currentTerm, mode);
    const marks = getTurnMarkData(sessionId);
    // From the live tail, the first ▲ should land on the newest newly found
    // turn instead of asking the step resolver for a mark before index zero.
    const resolvedIntent = restored > 0 && intent.kind === "step" && intent.direction === -1
      ? { kind: "mark" as const, markIndex: marks.length - 1 }
      : intent;
    const action = resolveTurnJump(resolvedIntent, {
      marks,
      mode,
      viewportY: currentTerm?.buffer.active.viewportY ?? 0,
      chipIndex: lastTurnChipRef.current?.index ?? null,
      tabId: tabIdForSession(sessionId),
    });
    if (action.kind === "dashboard") {
      // Nothing in the buffer to move to: read the turn here rather than
      // sending the person to the Dashboard for it.
      if (applyTranscriptTurnPayload(sessionId, action.payload)) setTranscriptPanelOpen(true);
      return;
    }
    if (!currentTerm || action.kind === "none") return;
    if (action.kind === "scroll-to-line") currentTerm.scrollToLine(action.line);
    else currentTerm.scrollToBottom();
    refreshTurnChip();
  }, [refreshTurnChip, sessionId]);

  const jumpTurn = useCallback((direction: -1 | 1) => {
    runTurnJump({ kind: "step", direction });
  }, [runTurnJump]);

  const jumpTurnToMark = useCallback((markIndex: number) => {
    runTurnJump({ kind: "mark", markIndex });
  }, [runTurnJump]);

  const jumpTurnByLabel = useCallback((label: string) => {
    if (applyTranscriptTurn(sessionId, { kind: "row", label })) setTranscriptPanelOpen(true);
  }, [sessionId]);

  const openTranscriptPanel = useCallback(() => setTranscriptPanelOpen(true), []);

  const openTranscriptDashboard = useCallback(() => {
    const tabId = tabIdForSession(sessionId);
    const payload = resolveTranscriptTurnAction({ kind: "hint" }, { tabId });
    if (!tabId || !payload) return;
    if (isDetachedDashboardHost()) {
      void requestDashboard({ tabId, sessionId, turn: "latest" });
      return;
    }
    useDashboardViewStore.getState().openTranscriptTurnRequest(tabId, payload);
  }, [sessionId]);

  useEffect(() => registerTerminalCacheEvictionCleanup((closedSessionId) => {
    if (closedSessionId !== sessionId) return;
    turnListRequestRef.current += 1;
    if (turnListRetryTimerRef.current !== null) {
      window.clearTimeout(turnListRetryTimerRef.current);
      turnListRetryTimerRef.current = null;
    }
  }), [sessionId]);

  const openTurnList = useCallback(() => {
    const marks = getTurnMarkData(sessionId);
    const cached = turnListPromptCache.get(sessionId);
    const now = Date.now();
    if (cached && cached.prompts.length > 0 && now - cached.fetchedAt < TURN_LIST_PROMPT_CACHE_MS) {
      setTurnListRows(buildTurnListRows(marks, cached.prompts));
      return;
    }
    if (cached?.prompts.length === 0) turnListPromptCache.delete(sessionId);

    setTurnListRows(buildTurnListRows(marks, []));
    const request = turnListRequestRef.current + 1;
    turnListRequestRef.current = request;
    if (turnListRetryTimerRef.current !== null) {
      window.clearTimeout(turnListRetryTimerRef.current);
      turnListRetryTimerRef.current = null;
    }
    const fetchPrompts = (retryCount: number): void => {
      void getTranscriptUserPrompts(sessionId, 200)
        .catch((): TranscriptPrompt[] => [])
        .then((prompts) => {
          if (turnListRequestRef.current !== request) return;
          if (prompts.length > 0) {
            turnListPromptCache.set(sessionId, { fetchedAt: Date.now(), prompts });
          } else {
            turnListPromptCache.delete(sessionId);
          }
          const latestMarks = getTurnMarkData(sessionId);
          const listMarks = latestMarks.length > 0 ? latestMarks : marks;
          setTurnListRows(buildTurnListRows(listMarks, prompts));
          if (
            prompts.length === 0
            && listMarks.length === 0
            && turnListOpenRef.current
            && retryCount < TURN_LIST_PROMPT_RETRY_MAX
          ) {
            turnListRetryTimerRef.current = window.setTimeout(() => {
              turnListRetryTimerRef.current = null;
              fetchPrompts(retryCount + 1);
            }, TURN_LIST_PROMPT_RETRY_MS);
          }
        });
    };
    fetchPrompts(0);
  }, [sessionId]);

  useEffect(() => {
    isAtBottomRef.current = true;
    turnListRequestRef.current += 1;
    chipWantedRef.current = false;
    lastTurnChipRef.current = null;
    lastBufferTypeRef.current = null;
    turnListOpenRef.current = false;
    if (turnListRetryTimerRef.current !== null) {
      window.clearTimeout(turnListRetryTimerRef.current);
      turnListRetryTimerRef.current = null;
    }
    setChipWanted(false);
    setTurnChip(null);
    setTurnListRows([]);
    setTurnChipDiag({ marks: 0, buffer: "", mode: "" });
    const controller = createTurnChipVisibilityController({
      onChange: () => refreshTurnChipRef.current(),
    });
    turnChipVisibilityRef.current = controller;
    const onTurnMarks = (event: Event): void => {
      const markedSession = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (markedSession && markedSession !== sessionId) return;
      if (turnListOpenRef.current) {
        const prompts = turnListPromptCache.get(sessionId)?.prompts ?? [];
        setTurnListRows(buildTurnListRows(getTurnMarkData(sessionId), prompts));
      }
      refreshTurnChipRef.current();
    };
    window.addEventListener(TURN_MARKS_EVENT, onTurnMarks);
    return () => {
      turnListRequestRef.current += 1;
      window.removeEventListener(TURN_MARKS_EVENT, onTurnMarks);
      controller.dispose();
      if (turnChipVisibilityRef.current === controller) {
        turnChipVisibilityRef.current = null;
      }
      if (turnChipRafRef.current != null) {
        cancelAnimationFrame(turnChipRafRef.current);
        turnChipRafRef.current = null;
      }
      if (turnListRetryTimerRef.current !== null) {
        window.clearTimeout(turnListRetryTimerRef.current);
        turnListRetryTimerRef.current = null;
      }
    };
  }, [sessionId]);

  useEffect(() => {
    refreshTurnChipRef.current();
  }, [hasTurnTranscript]);

  const storeTheme = useThemeStore((s) => s.theme);
  const isLightThemeRef = useRef(storeTheme.colorScheme === "light");
  isLightThemeRef.current = storeTheme.colorScheme === "light";
  const storeFontSize = useThemeStore((s) => s.dragPreview?.fontSize ?? s.fontSize);
  const storeFontFamily = useThemeStore((s) => s.fontFamily);
  const storeLineHeight = useThemeStore((s) => s.dragPreview?.lineHeight ?? s.lineHeight);
  const storeTerminalOpacity = useThemeStore((s) => migrateSurfaceOpacity(s.theme, displayedBackground(s)).terminalOpacity);
  const terminalRenderer = useSettingsStore((s) => s.terminalRenderer);
  const colorAdaptCommands = useSettingsStore((s) => s.colorAdaptCommands);
  const colorAdaptCommandsRef = useRef(colorAdaptCommands);
  colorAdaptCommandsRef.current = colorAdaptCommands;
  const processTitle = usePaneMetadataStore((s) => s.volatileMetadata[sessionId]?.processTitle);
  const processTitleRef = useRef(processTitle);
  processTitleRef.current = processTitle;
  const colorAdapterRef = useRef(new LightDarkColorAdaptController());
  const previousTerminalRendererRef = useRef(terminalRenderer);
  // Primitive selectors only. Subscribing to the wallpaper cache object here
  // meant every percent of a download re-rendered every mounted terminal;
  // AppShell publishes the single boolean instead.
  const mediaBackgroundActive = useCompositionStore((s) => s.mediaActive);
  const backdrop = useCompositionStore(s => s.terminalBackdrop);
  const { terminalOpacity, minimumContrastRatio } = resolveTerminalAppearance({
    mediaActive: mediaBackgroundActive,
    isLight: storeTheme.colorScheme === "light",
    terminalOpacity: storeTerminalOpacity,
    backdrop,
  });
  // Single source of truth: is this tab the currently-focused terminal?
  // Used for scroll-to-bottom-on-activate.
  const isActivePane = useUiStore((s) => s.activePaneId === sessionId);
  const previousIsActivePaneRef = useRef(isActivePane);

  // Dynamically update terminal theme and font size
  useEffect(() => {
    if (!termRef.current) return;
    bumpPaintStat("settings", sessionId);
    termRef.current.options.theme = resolveTerminalTheme(storeTheme.terminal, terminalOpacity, mediaBackgroundActive, backdrop);
    resetTerminalScreenColors(termRef.current);
    termRef.current.options.minimumContrastRatio = minimumContrastRatio;
    termRef.current.options.fontSize = storeFontSize;
    termRef.current.options.fontFamily = storeFontFamily;
    termRef.current.options.lineHeight = storeLineHeight;
    if (settingsResizeTimerRef.current !== null) {
      window.clearTimeout(settingsResizeTimerRef.current);
    }
    settingsResizeTimerRef.current = window.setTimeout(() => {
      settingsResizeTimerRef.current = null;
      syncResizeRef.current(true);
    }, 60);
    return () => {
      if (settingsResizeTimerRef.current !== null) {
        window.clearTimeout(settingsResizeTimerRef.current);
        settingsResizeTimerRef.current = null;
      }
    };
  }, [storeTheme, storeFontSize, storeFontFamily, storeLineHeight, terminalOpacity, mediaBackgroundActive, minimumContrastRatio, backdrop]);

  // Return an activated tab to the live tail only if it is already following it.
  // Asked of the buffer rather than isAtBottomRef: the ref is refreshed on a
  // rAF, so immediately after the refit above it can still answer for the
  // previous frame.
  useEffect(() => {
    if (previousIsActivePaneRef.current !== isActivePane) {
      bumpPaintStat("focus-change", sessionId);
      previousIsActivePaneRef.current = isActivePane;
    }
    const currentTerm = termRef.current;
    if (currentTerm) {
      // Keep inactive panes from continuously dirtying their renderer layer.
      currentTerm.options.cursorBlink = isActivePane;
      recordCursorBlink(sessionId, isActivePane);
    }
    if (isActivePane && currentTerm) {
      setTimeout(() => {
        syncResizeRef.current(true);
        refreshTurnChipRef.current();
      }, 50);
    }
  }, [isActivePane]);

  useEffect(() => {
    const rendererSettingChanged = previousTerminalRendererRef.current !== terminalRenderer;
    previousTerminalRendererRef.current = terminalRenderer;
    if (termRef.current) {
      if (rendererSettingChanged) {
        bumpPaintStat("settings", sessionId);
      }
      applyTerminalRenderer(
        sessionId,
        termRef.current,
        resolveEffectiveTerminalRenderer(
          terminalRenderer,
          mediaBackgroundActive,
          terminalOpacity,
        ),
      );
    }
  }, [sessionId, terminalRenderer, mediaBackgroundActive, terminalOpacity]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const wheelScrollContainer: HTMLElement = container;
    recordPerf("xterm.mount.enter", sessionId);

    let disposed = false;
    let termDisposed = false;
    let resizeObserver: ResizeObserver | null = null;
    let resizeTimers: ReturnType<typeof setTimeout>[] = [];
    let refreshTimers: ReturnType<typeof setTimeout>[] = [];
    let unlistenExit: (() => void) | null = null;
    let writeParsedDisposable: { dispose: () => void } | null = null;
    let renderDisposable: { dispose: () => void } | null = null;
    let turnChipFirstRenderDisposable: IDisposable | null = null;
    let scrollDisposable: { dispose: () => void } | null = null;
    let dataDisposable: { dispose: () => void } | null = null;
    let binaryDisposable: { dispose: () => void } | null = null;
    let titleDisposable: { dispose: () => void } | null = null;
    let artifactLinkProviderDisposable: { dispose: () => void } | null = null;
    let term: Terminal | null = null;
    let fitAddon: FitAddon | null = null;
    let removeCompositionGuard: (() => void) | null = null;
    let removePaintFocusListeners: (() => void) | null = null;
    let removeFocusSync: (() => void) | null = null;
    let removeWheelFocusGuard: (() => void) | null = null;
    let removeWheelScrollGuard: (() => void) | null = null;
    let removeClickForwarding: (() => void) | null = null;
    let removePtyReplayTarget: (() => void) | null = null;
    let idleFlush: ReturnType<typeof setTimeout> | null = null;
    let backgroundScanThrottle: ReturnType<typeof setTimeout> | null = null;
    let outputActivityTimer: ReturnType<typeof setTimeout> | null = null;
    let backgroundScanResync = false;
    let scanInFlight = false;
    let scanPending = false;
    let recheckPrompt = false;
    let startupSettleTimeout: ReturnType<typeof setTimeout> | null = null;
    let startupSettled = false;
    let sessionStarted = false;
    let sessionExitPending = false;
    const reportSessionExit = createPtyExitReporter((notice) => term?.write(notice), onExit);
    let coldPersistedRestore = false;
    let lastLogLine = "";
    let approvalAbsentStreak = 0;
    let rateLimitAbsentStreak = 0;
    let rateLimitVisible = false;
    let visibleAskAttentionId: string | null = null;
    let lastScanSignature: string | null = null;
    let lastScanFinished = false;
    let finishedApproval: { text: string; pending: boolean } | null = null;
    let lastPromptBottom = 0;
    let claudeQuestionOutput: number | null = null;
    const currentSeat = () => useSessionAttentionStore.getState().seatBySession?.[sessionId];
    let stopWaitingForSeat: (() => void) | undefined;
    let isImeComposing = false;
    // A click may span ordinary writes, but never a change of view, channel
    // or input owner, even when the interruption ends before pointerup.
    let clickRevision = 0;
    let historyDragging = false;
    const historyAdmission = {
      composing: () => isImeComposing,
      onDragging: (dragging: boolean) => { historyDragging = dragging; },
      wheel: (event: WheelEvent, current: Terminal, interaction: { composing: boolean; dragging: boolean }) => !disposed && !termDisposed && archiveEntryRef.current.wheel(event, current, interaction, searchOpenRef.current || turnListOpenRef.current),
      boundary: (current: Terminal, interaction: { composing: boolean; dragging: boolean }) => !disposed && !termDisposed && archiveEntryRef.current.boundary(current, interaction, searchOpenRef.current || turnListOpenRef.current),
    };
    let resizePendingDuringComposition = false;
    const forceWheelMouseReport = startsAsAgentTui(command, args, agentId, agentKind, launchEnv);
    // An agent TUI owns the mouse *and* keeps its prompt on the bottom row.
    // Both behaviours key off the same launch predicate; the alias is here so
    // the viewport code does not read as if it were about wheel events.
    const isAgentTuiPane = forceWheelMouseReport;
    const repaintHold = createRepaintHoldController({ isStale: () => disposed });
    const openFocus = (focusController.takeFocusOnOpen(sessionId) || openedFromLauncher || isStartupSessionPending(sessionId))
      ? captureTerminalOpenFocus(sessionId, container) : undefined;
    let releaseOpenHold: (() => void) | undefined;
    let recoveryScreenOwners = 0;
    const readProgressViewport = (): TerminalProgressViewport | null => {
      if (disposed || termDisposed || !term) return null;
      const buffer = term.buffer.active;
      return { viewportY: buffer.viewportY, baseY: buffer.baseY,
        alternate: buffer.type === "alternate", cols: term.cols, rows: term.rows,
        overlayOwners: repaintHold.depth + recoveryScreenOwners + (transcriptPanelOpenRef.current ? 1 : 0) };
    };
    progressViewportRef.current = readProgressViewport;
    let lastSizeChangeAt: number | null = null;
    let repaintHoldTimer: ReturnType<typeof setTimeout> | null = null;
    let repaintHoldSettleTimer: ReturnType<typeof setTimeout> | null = null;
    let repaintHoldWriteDisposable: IDisposable | null = null;
    let repaintHoldFrame: number | null = null;
    let releaseResizeHold: (() => void) | null = null;
    let resizeHoldStartedAt = 0;
    let outputDecoder = getTerminalOutputDecoder(sessionId);
    let replayOutputDecoder = new TextDecoder();
    let replayMouseModeFilter = createTerminalMouseModeControlFilter();
    const diagStats = diagStatsFor(sessionId);
    const pendingBatches = new TerminalBatchQueue(takeDeferredTerminalBatches(sessionId));
    let pumpGeneration = 0;
    let ownedChannelId: number | undefined;
    const streamHealth = new TerminalStreamHealth();
    let cancelPaintCheck: (() => void) | undefined;
    const resetPaintVisibility = (): void => {
      streamHealth.resetPaintVisibility();
      cancelPaintCheck?.();
    };
    resetPaintVisibilityRef.current = resetPaintVisibility;
    const stopPaintReadChanges = subscribePtyReads(id => {
      if (id !== sessionId) return;
      clickRevision++;
      streamHealth.resetReadProgress();
      resetPaintVisibility();
    });
    const stopPaintDashboardChanges = useDashboardViewStore.subscribe((state, previous) => {
      if (state.open !== previous.open) resetPaintVisibility();
    });
    let channelAttempts = 0;
    let stopStreamHealth: (() => void) | null = null;
    let recoveryInFlight: Promise<void> | null = null;
    let writingBatch = false;
    let currentPendingBatch: PendingFrontendBatch | null = null;
    const stopQueueDiagnostics = watchTerminalQueue(sessionId, () => term && !termDisposed ? {
      term: terminalDiagnosticId(term),
      bytes: pendingBatches.retainedBytes + (currentPendingBatch?.batch.bytes ?? 0),
      batches: pendingBatches.length + Number(currentPendingBatch !== null),
    } : undefined);
    let frontendChannelReady = false;
    let attachedInThisMount = false;
    let replayActive = false;
    let firstSpawnRead = false;
    let scrollbackSyncInFlight: Promise<boolean> | null = null;
    let hasReadScrollback = false;
    let lastSynchronizedScrollbackEnd = 0;
    // Accepted bytes are skipped on replay even if the parser has yet to confirm them.
    let unconfirmedEnd: number | undefined;
    let channelRecovery: {
      attempt: number; generation: number; from: number; target: number; synchronized?: PtyReadGeneration;
    } | undefined;
    let verifiedClickGeneration: PtyReadGeneration | undefined;
    let windowRevision = 0;
    let synchronizedWindowRevision = 0;
    let recoveryRedrawTimer: ReturnType<typeof setTimeout> | null = null;
    let recoveryRedrawDelayResolve: (() => void) | null = null;
    let recoveryRedrawInFlight: Promise<boolean> | null = null;
    // R1: while set, fits wait for the output this terminal missed to be written at the old size.
    let replayFitHold: ReturnType<typeof setTimeout> | null = null;
    // R1: size sends of this mount, so the one-row-shorter redraw can tell a real resize went out.
    let sizeSendSerial = 0;
    // R1: the attach's own size send, owed when the read it waited for failed; whatever releases the
    // hold makes it (R1 check r4 R4-1-1).
    let owedAttachSizeSend: (() => void) | null = null;
    let pendingDrainTimer: ReturnType<typeof setTimeout> | null = null;
    let frontendVisible: boolean | null = null;
    let lastVisibilityUpdate: Promise<void> | undefined;
    let terminalPaintedVisible: boolean | null = null;
    const ackCoalescer = new TerminalAckCoalescer(({ generation, seq, bytes }) => (
      ackFrontendData(sessionId, generation, seq, bytes)
    ));
    let stopVisibilityTracking: (() => void) | null = null;
    let containerVisibilityMemo:
      | {
        sampledAt: number;
        displayed: boolean;
        painted: boolean;
        paintedInWindow: boolean;
        writableSize: boolean;
      }
      | null = null;
    // Set when the pane stopped painting only because the window went behind
    // something. Read once by the resync that follows the window coming back.
    let parkedByWindowOnly = false;
    let lastObservedWidth = -1;
    let lastObservedHeight = -1;
    const cachedSize = terminalSizeCache.get(sessionId);
    let lastSentCols = cachedSize?.cols ?? -1;
    let lastSentRows = cachedSize?.rows ?? -1;

    const clearResizeTimer = (): void => {
      for (const timer of resizeTimers) {
        clearTimeout(timer);
      }
      resizeTimers = [];
    };

    const clearRefreshTimers = (): void => {
      for (const timer of refreshTimers) {
        clearTimeout(timer);
      }
      refreshTimers = [];
    };

    const clearPendingDrainTimer = (): void => {
      if (!pendingDrainTimer) return;
      clearTimeout(pendingDrainTimer);
      pendingDrainTimer = null;
    };

    const clearScanTimers = (): void => {
      if (startupSettleTimeout) {
        clearTimeout(startupSettleTimeout);
        startupSettleTimeout = null;
      }
      if (idleFlush) {
        clearTimeout(idleFlush);
        idleFlush = null;
      }
      if (backgroundScanThrottle) {
        clearTimeout(backgroundScanThrottle);
        backgroundScanThrottle = null;
      }
    };

    const setOutputActive = (active: boolean): void => {
      const current = usePaneMetadataStore.getState().volatileMetadata[sessionId]?.outputActive === true;
      if (current === active) return;
      usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { outputActive: active });
    };

    const noteOutputActivity = (): void => {
      setOutputActive(true);
      if (outputActivityTimer) clearTimeout(outputActivityTimer);
      outputActivityTimer = setTimeout(() => {
        outputActivityTimer = null;
        setOutputActive(false);
      }, ACTIVITY_WINDOW_MS);
    };

    const settleStartupSession = (): void => {
      if (startupSettled) {
        return;
      }
      startupSettled = true;
      if (startupSettleTimeout) {
        clearTimeout(startupSettleTimeout);
        startupSettleTimeout = null;
      }
      markStartupSessionSettled(sessionId);
    };

    const rememberContainerSize = (): boolean => {
      const rect = container.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width === lastObservedWidth && height === lastObservedHeight) {
        return false;
      }
      lastObservedWidth = width;
      lastObservedHeight = height;
      return true;
    };

    const refreshVisibleRows = (currentTerm: Terminal): void => {
      if (disposed || termDisposed || currentTerm.rows <= 0 || !isContainerWritable()) return;
      try {
        currentTerm.refresh(0, Math.max(0, currentTerm.rows - 1));
      } catch {
        // Terminal was disposed between scheduling and refresh.
      }
    };

    const scheduleFullRefresh = (
      currentTerm: Terminal,
      delays: readonly number[] = [0, 48, 160],
    ): void => {
      clearRefreshTimers();
      for (const delay of delays) {
        const timer = setTimeout(() => {
          refreshTimers = refreshTimers.filter((entry) => entry !== timer);
          refreshVisibleRows(currentTerm);
        }, delay);
        refreshTimers.push(timer);
      }
    };

    const clearResizeHoldWatchers = (): void => {
      if (repaintHoldTimer !== null) {
        clearTimeout(repaintHoldTimer);
        repaintHoldTimer = null;
      }
      if (repaintHoldSettleTimer !== null) {
        clearTimeout(repaintHoldSettleTimer);
        repaintHoldSettleTimer = null;
      }
      repaintHoldWriteDisposable?.dispose();
      repaintHoldWriteDisposable = null;
      if (repaintHoldFrame !== null) {
        cancelAnimationFrame(repaintHoldFrame);
        repaintHoldFrame = null;
      }
    };

    // Reveal the pane again. The viewport needs no correction here: fit() already
    // put a reader who was following the live end back on it, and the repaint we
    // waited for is what closes the blank rows underneath.
    const endResizeHold = (): void => {
      clearResizeHoldWatchers();
      const release = releaseResizeHold;
      releaseResizeHold = null;
      release?.();
    };

    /**
     * Cover the window between the local reflow and the shell's repaint at the
     * new size.
     *
     * The repaint is several kilobytes split across writes, so the pane is
     * revealed once writes have been quiet for REPAINT_HOLD_SETTLE_MS and the
     * frame after that has been painted -- not on the first write, which would
     * show the repaint half finished. A pane whose process never answers, or one
     * streaming output continuously, is revealed at the deadline instead.
     */
    const beginResizeHold = (currentTerm: Terminal): void => {
      clickRevision++;
      clearResizeHoldWatchers();
      const now = Date.now();
      const deadline = resolveRepaintHoldDeadline({
        now,
        holdStartedAt: resizeHoldStartedAt,
        hasOutstandingHold: releaseResizeHold !== null,
      });
      if (!releaseResizeHold) {
        releaseResizeHold = repaintHold.acquire(currentTerm.element ?? null);
        resizeHoldStartedAt = now;
      }
      const revealAfterNextFrame = (): void => {
        if (repaintHoldFrame !== null) return;
        repaintHoldFrame = requestAnimationFrame(() => {
          repaintHoldFrame = null;
          endResizeHold();
        });
      };
      // The deadline reveals directly rather than waiting for a frame: rAF is
      // suspended while the window is hidden or occluded, and a backstop that
      // can itself be suspended is not a backstop.
      repaintHoldTimer = setTimeout(() => {
        repaintHoldTimer = null;
        endResizeHold();
      }, Math.max(0, deadline - now));
      repaintHoldWriteDisposable = currentTerm.onWriteParsed(() => {
        if (repaintHoldFrame !== null) return;
        const settleAt = Math.min(Date.now() + REPAINT_HOLD_SETTLE_MS, deadline);
        if (repaintHoldSettleTimer !== null) clearTimeout(repaintHoldSettleTimer);
        repaintHoldSettleTimer = setTimeout(() => {
          repaintHoldSettleTimer = null;
          revealAfterNextFrame();
        }, Math.max(0, settleAt - Date.now()));
      });
    };

    // Taken when a terminal comes back (from the cache, or shown again) with output it missed still
    // to be read. The PTY produced that output at the size it still has, which is the size this
    // terminal still has, so a fit before it is written would wrap it (R1 review MAJOR-1). Only these
    // two moments take it: a visible pane whose read keeps failing must still follow its pane's size.
    // `restart` counts the limit from now for a hold already taken: a terminal hidden and shown again
    // before its read gets the whole wait from this showing (R1 second review MINOR-4).
    const holdFitUntilReplayed = (restart = false): void => {
      if (replayFitHold !== null) {
        if (!restart) return;
        clearTimeout(replayFitHold);
      }
      replayFitHold = setTimeout(() => {
        replayFitHold = null;
        // A slow or failing read must not leave the terminal at the old size.
        if (!disposed && !termDisposed && term && fitAddon) fitAndSyncResize(term, fitAddon, true);
        payOwedAttachSizeSend();
      }, REPLAY_FIT_HOLD_MAX_MS);
    };

    const releaseReplayFitHold = (): void => {
      if (replayFitHold === null) return;
      clearTimeout(replayFitHold);
      replayFitHold = null;
      if (!disposed && !termDisposed && term && fitAddon) fitAndSyncResize(term, fitAddon, true);
      payOwedAttachSizeSend();
    };

    const payOwedAttachSizeSend = (): void => {
      const send = owedAttachSizeSend;
      owedAttachSizeSend = null;
      send?.();
    };

    const fitAndSyncResize = (currentTerm: Terminal, currentFitAddon: FitAddon, force = false): void => {
      if (disposed || termDisposed || !isContainerWritable()) return;
      // The fit runs, forced, when the hold is released.
      if (replayFitHold !== null) return;
      if (isImeComposing) {
        resizePendingDuringComposition = true;
        return;
      }

      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const containerSizeChanged = rememberContainerSize();
      if (!force && !containerSizeChanged) return;

      // Read the live buffer rather than isAtBottomRef: that ref only moves on
      // the scroll event, so a resize arriving before the event lands would see
      // a stale answer and drop the reader somewhere up the scrollback.
      const wasPinnedToBottom = viewportIsAtBottom(currentTerm.buffer.active);

      try {
        currentFitAddon.fit();
        bumpPaintStat("resize", sessionId);
      } catch {
        return;
      }

      // fit() reflows the wrapped lines, which moves viewportY. A viewport that
      // was following the live end has to be put back; one the reader had
      // scrolled up to is left exactly where they left it. Scrolling by zero
      // lines is not harmless here: see resyncScrollbarAfterFit.
      resyncScrollbarAfterFit(currentTerm);
      if (wasPinnedToBottom && !viewportIsAtBottom(currentTerm.buffer.active)) currentTerm.scrollToBottom();

      if (currentTerm.cols <= 0 || currentTerm.rows <= 0) return;
      fittedTerminals.add(currentTerm);
      const nextCols = currentTerm.cols;
      const nextRows = currentTerm.rows;
      const terminalSizeChanged = nextCols !== lastSentCols || nextRows !== lastSentRows;

      if (!terminalSizeChanged) {
        if (force || containerSizeChanged) {
          scheduleFullRefresh(currentTerm);
        }
        return;
      }

      // Decided before lastSent* moves. The hold covers the gap between the
      // reflow fit() just performed and the repaint the shell sends back at the
      // new size; it is taken in the same synchronous pass as that fit, so the
      // browser never paints the half-moved frame.
      const sizeChangedAt = Date.now();
      if (sessionStarted && shouldHoldRepaint({
        isAgentTuiPane,
        previous: { cols: lastSentCols, rows: lastSentRows },
        next: { cols: nextCols, rows: nextRows },
        msSinceLastSizeChange: lastSizeChangeAt === null
          ? null
          : sizeChangedAt - lastSizeChangeAt,
      })) {
        beginResizeHold(currentTerm);
      }
      lastSizeChangeAt = sizeChangedAt;

      lastSentCols = nextCols;
      lastSentRows = nextRows;
      terminalSizeCache.set(sessionId, { cols: nextCols, rows: nextRows });
      if (sessionStarted) {
        sizeSendSerial += 1;
        resizeSession(sessionId, nextCols, nextRows)
          .then(() => scheduleFullRefresh(currentTerm, [16, 80, 200]))
          .catch((error) => {
            console.error(error);
            scheduleFullRefresh(currentTerm, [16, 120]);
          });
      } else {
        scheduleFullRefresh(currentTerm);
      }
    };

    syncResizeRef.current = (force = false) => {
      if (!term || !fitAddon) return;
      fitAndSyncResize(term, fitAddon, force);
    };

    const scheduleResize = (currentTerm: Terminal, currentFitAddon: FitAddon, delay: number, force = false): void => {
      if (isImeComposing) {
        resizePendingDuringComposition = true;
        return;
      }
      const timer = setTimeout(() => {
        resizeTimers = resizeTimers.filter((entry) => entry !== timer);
        fitAndSyncResize(currentTerm, currentFitAddon, force);
      }, delay);
      resizeTimers.push(timer);
    };

    const scheduleResizeBurst = (currentTerm: Terminal, currentFitAddon: FitAddon): void => {
      clearResizeTimer();
      scheduleResize(currentTerm, currentFitAddon, 24, true);
      scheduleResize(currentTerm, currentFitAddon, 100, true);
      scheduleResize(currentTerm, currentFitAddon, 240, true);
    };

    const registerResizeObserver = (currentTerm: Terminal, currentFitAddon: FitAddon): void => {
      resizeObserver?.disconnect();
      resizeObserver = new ResizeObserver(() => {
        invalidateContainerVisibilityMemo();
        refreshFrontendVisible();
        refreshTerminalPaintedVisible();
        if (isContainerWritable()) {
          scheduleResizeBurst(currentTerm, currentFitAddon);
          if (
            (pendingBatches.length > 0 || terminalScrollbackResyncNeeded.has(sessionId))
            && canWritePendingBatches()
          ) {
            void pumpTerminalWrites();
          }
        } else {
          clearResizeTimer();
          clearRefreshTimers();
        }
      });
      resizeObserver.observe(container);
    };

    const registerScrollListener = (currentTerm: Terminal): void => {
      scrollDisposable?.dispose();
      scrollDisposable = currentTerm.onScroll(() => {
        if (termDisposed) return;
        isAtBottomRef.current = viewportIsAtBottom(currentTerm.buffer.active);
        refreshTurnChipRef.current();
      });
    };

    const registerPaintFocusListeners = (currentTerm: Terminal): void => {
      removePaintFocusListeners?.();
      const textarea = currentTerm.textarea;
      if (!textarea) {
        removePaintFocusListeners = null;
        return;
      }
      const handleFocusChange = (): void => {
        bumpPaintStat("focus-change", sessionId);
        if (textarea === document.activeElement) webglRendererBudget.touch(currentTerm);
        recordXtermFocus(sessionId, textarea === document.activeElement);
      };
      textarea.addEventListener("focus", handleFocusChange);
      textarea.addEventListener("blur", handleFocusChange);
      recordXtermFocus(sessionId, textarea === document.activeElement);
      removePaintFocusListeners = () => {
        textarea.removeEventListener("focus", handleFocusChange);
        textarea.removeEventListener("blur", handleFocusChange);
      };
    };

    let awaitingInputPaint = false;
    let firstTerminalPaint = true;
    let lastDomRender = 0;
    const registerRenderListener = (currentTerm: Terminal): void => {
      renderDisposable?.dispose();
      renderDisposable = currentTerm.onRender(({ start, end }) => {
        webglRendererBudget.touch(currentTerm);
        streamHealth.rendered();
        if (awaitingDomRender.delete(currentTerm) && actualTerminalRenderer(currentTerm) === "dom") {
          lastDomRender = streamHealth.renderCount;
          rendererDiagnostic("fallback-ready", sessionId, currentTerm, { dom_ready: 1 });
        }
        recordTerminalFlowRender(sessionId);
        terminalProgressDiagnostics.render(sessionId);
        if (firstTerminalPaint) {
          firstTerminalPaint = false;
          recordPerf("terminal.first.paint", sessionId);
        }
        if (awaitingInputPaint) {
          awaitingInputPaint = false;
          recordPerf("terminal.input.painted", sessionId);
        }
        if (import.meta.env.DEV) recordRender(start, end, currentTerm.rows, sessionId);
      });
    };

    const refreshTurnChipAfterFirstRender = (currentTerm: Terminal): void => {
      turnChipFirstRenderDisposable?.dispose();
      let disposable: IDisposable | null = null;
      disposable = currentTerm.onRender(() => {
        disposable?.dispose();
        if (turnChipFirstRenderDisposable === disposable) {
          turnChipFirstRenderDisposable = null;
        }
        refreshTurnChipRef.current();
      });
      turnChipFirstRenderDisposable = disposable;
    };

    const registerCompositionGuard = (currentTerm: Terminal, currentFitAddon: FitAddon): void => {
      removeCompositionGuard?.();
      const textarea = currentTerm.textarea;
      if (!textarea) {
        removeCompositionGuard = null;
        return;
      }

      const handleCompositionStart = (): void => {
        clickRevision++;
        isImeComposing = true;
        resizePendingDuringComposition = false;
        clearResizeTimer();
      };
      const handleCompositionEnd = (): void => {
        isImeComposing = false;
        if (resizePendingDuringComposition) {
          resizePendingDuringComposition = false;
          scheduleResize(currentTerm, currentFitAddon, 80, true);
        }
      };

      textarea.addEventListener("compositionstart", handleCompositionStart);
      textarea.addEventListener("compositionend", handleCompositionEnd);
      removeCompositionGuard = () => {
        textarea.removeEventListener("compositionstart", handleCompositionStart);
        textarea.removeEventListener("compositionend", handleCompositionEnd);
      };
    };

    const noteTypedInput = (): void => {
      noteHumanSent(sessionId, usePaneMetadataStore.getState().metadata[sessionId]?.agentSessionId);
    };

    const attachTerminalKeyHandler = (currentTerm: Terminal): void => {
      currentTerm.attachCustomKeyEventHandler((e: KeyboardEvent) => {
        if (currentTerm.element?.closest("[inert]")) return false;
        const shiftEnter = e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
        if (e.type !== "keydown" && !(e.type === "keypress" && shiftEnter)) return true;
        if (e.type === "keydown") recordPerf("terminal.keydown", sessionId);

        // Hand Ctrl+V to the browser's paste path instead of the PTY. Not on
        // macOS: there Control belongs to the shell — ⌃V is quoted-insert —
        // and pasting is ⌘V, which never reaches this branch anyway.
        if (e.key === "v" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && !IS_MAC) {
          return false;
        }

        if (e.isComposing || e.key === "Process" || e.keyCode === 229) {
          return true;
        }

        if (shiftEnter) {
          // Returning false skips only this xterm event. A following keypress would send CR.
          e.preventDefault();
          e.stopPropagation();
          if (e.type === "keypress" || !shouldAcceptTerminalInput(sessionId)) return false;
          noteTypedInput();
          const processTitle = usePaneMetadataStore.getState().volatileMetadata[sessionId]?.processTitle;
          enqueueSessionWrite(
            sessionId,
            getShiftEnterSequence(launchParamsRef.current.command, processTitle),
          );
          return false;
        }

        if (isPlainTerminalInputEvent(e)) {
          // Plain keys never reach user shortcut overrides. Try the guarded
          // history boundary before handing Shift+PageUp back to xterm.
          if (isHistoryBoundaryKey(e) && useSettingsStore.getState().conversationHistoryMode !== "legacy" && !e.defaultPrevented && !disposed && !termDisposed) {
            const interaction = { composing: isImeComposing, dragging: historyDragging };
            const overlay = searchOpenRef.current || turnListOpenRef.current;
            if (archiveEntryRef.current.boundary(currentTerm, interaction, overlay)) {
              e.preventDefault(); e.stopPropagation(); return false;
            }
          }
          e.stopPropagation();
          return true;
        }

        const keybindingStore = useKeybindingStore.getState();
        const actions = keybindingStore.getActionsForEvent(e);

        if (actions.length > 0) {
          // Actions handled inline here must NOT also reach AppShell's
          // window-level keydown dispatcher, or they fire twice. For toggle
          // actions (pane.zoom.toggle) the second fire cancels the first,
          // leaving the shortcut dead in terminal panes. Returning false only
          // tells xterm to skip PTY forwarding — it does NOT stop DOM
          // propagation — so we stop it explicitly here. Other matched actions
          // fall through to `return false` below and intentionally keep
          // bubbling to AppShell, which is their sole handler.
          if (actions.includes("terminal.search")) {
            e.preventDefault();
            e.stopPropagation();
            openSearch();
            return false;
          }

          if (actions.includes("pane.zoom.toggle")) {
            e.preventDefault();
            e.stopPropagation();
            onZoomToggle?.();
            return false;
          }

          return false;
        }

        const interaction = { composing: isImeComposing, dragging: historyDragging };
        const overlay = searchOpenRef.current || turnListOpenRef.current;
        const accepted = !e.defaultPrevented && !disposed && !termDisposed && (
          isExplicitHistoryKey(e, IS_MAC) && archiveEntryRef.current.explicit(currentTerm, interaction, overlay)
        );
        if (accepted) { e.preventDefault(); e.stopPropagation(); return false; }
        return true;
      });
    };

    const publishScreenScanEvidence = (
      attention: "approval" | "rate_limited" | "none",
      attentionId: string | null,
      resync: boolean,
    ): void => {
      void emit("mycmux:session-state-evidence", {
        session_id: sessionId,
        attention,
        attention_id: attentionId,
        detail: null,
        observed_at: Date.now(),
        confidence: 0.7,
        stale_after: 30_000,
        complete: true,
        resync,
      }).catch((error) => {
        if (import.meta.env.DEV) {
          console.warn("[mycmux-diag] failed to publish screen scan evidence", error);
        }
      });
    };

    const readPromptRows = (terminal: Terminal, onInput = false) => {
      const buf = terminal.buffer.active;
      // A question asked at startup is drawn at the top of a tall terminal, above empty rows.
      // What has scrolled off the screen no longer asks anything.
      const lastRow = buf.length - 1;
      const first = onInput ? buf.baseY : Math.max(0, Math.min(buf.baseY, lastRow - 15));
      let bottom = lastRow;
      if (onInput) {
        // Reuse the scan's bottom instead of walking through a tall blank tail on every key.
        // On a redraw include the hints below the cursor in the 16-row read.
        bottom = Math.min(lastRow, claudeQuestionOutput === getTerminalWriteCounter(sessionId)
          ? lastPromptBottom : buf.baseY + buf.cursorY + 7);
      } else {
        while (bottom > first && !buf.getLine(bottom)?.translateToString(true).trim()) bottom--;
        lastPromptBottom = bottom;
      }
      const top = Math.max(first, bottom - 15);
      const cols = terminal.cols || 80;
      const scanLines: string[] = [];
      const wrapped: boolean[] = [];
      let historyLines = 0;
      // Rows as drawn, for the limit notice. A wrapped row continues a
      // sentence, so it never starts one.
      const noticeRows: string[] = [];
      let lastNonEmpty = "";
      for (let i = top; i <= bottom; i++) {
        const lineObj = buf.getLine(i);
        if (!lineObj) continue;
        const row = lineObj
          .translateToString(true)
          .replace(/\x1b\[[0-9;]*m/g, "");
        if (!lineObj.isWrapped) noticeRows.push(row);
        const text = row.trim();
        if (text || cols < NARROW_COLS) {
          scanLines.push(text);
          if (cols < NARROW_COLS) wrapped.push(lineObj.isWrapped);
          if (i < buf.baseY) historyLines++;
          if (text) lastNonEmpty = text;
        }
      }
      // A short terminal can still show the choices after the question scrolls off.
      const selectedChoice = scanLines.some((line, index) => index >= historyLines && isChoiceRow(line));
      const keepHeader = first === buf.baseY || selectedChoice || scanLines.some((line, index) => index >= historyLines
        && /^(?:[\u2502\u2503|]\s*)?(?:[\u276f\u203a\u25b6>]\s*)?(?:\d+\.\s*)?(?:(?:yes|no)(?:,|$)|write-in\b|submit$)/i.test(line));
      if (!keepHeader) {
        scanLines.splice(0, historyLines);
        wrapped.splice(0, historyLines);
      }
      // The same dialog takes more rows in a narrow terminal. Read further up, but only on the screen.
      const above: string[] = [];
      if (!onInput && cols < NARROW_COLS) {
        const highest = Math.max(buf.baseY, bottom + 1 - Math.ceil(16 * 80 / cols));
        for (let i = top - 1; i >= highest; i--) {
          const line = buf.getLine(i);
          above.unshift(line?.translateToString(true).replace(/\x1b\[[0-9;]*m/g, "").trim() ?? "");
          wrapped.unshift(line?.isWrapped === true);
        }
      }
      return { cols, above, scanLines, wrapped, keepHeader, selectedChoice, noticeRows, lastNonEmpty };
    };

    const currentCli = () => resolveAgentConversationKind(
      usePaneMetadataStore.getState().volatileMetadata[sessionId],
      usePaneMetadataStore.getState().metadata[sessionId]?.agentKind,
      agentKind ?? resolveDisplayAgentKind(launchEnv?.MYCMUX_LAUNCH_TARGET, [command]) ?? undefined,
    );

    const runScan = async (allowDetached = false, resync = false): Promise<void> => {
      if (!term || termDisposed || (!allowDetached && disposed)) return;
      // A returning pane can still be showing the buffer from before it was hidden.
      const returning = recheckPrompt;
      if (returning && (!frontendVisible || writingBatch || scrollbackSyncInFlight
        || pendingBatches.length || terminalScrollbackResyncNeeded.has(sessionId))) return;
      const scanStartedAt = import.meta.env.DEV ? performance.now() : null;
      let rows;
      try {
        rows = readPromptRows(term);
      } catch {
        return;
      }
      // What it asks is still open behind that, and is drawn again afterwards.
      if (currentCli() === "codex" && coversPrompt(rows.scanLines)) return;
      recheckPrompt = false;
      if (returning) approvalAbsentStreak = 0;
      const { cols, above, scanLines, wrapped, keepHeader, selectedChoice, noticeRows, lastNonEmpty } = rows;
      const scannedOutput = getTerminalWriteCounter(sessionId);
      const observedAt = Date.now();
      let askScreen: ReturnType<typeof ingestAskQuestionLines> = null;
      if (agentKind === "claude" || agentKind === "claude-codex") {
        try {
          const readChoices = keepHeader || scanLines.some((line) => /^\d+\.\s+\S/.test(line));
          askScreen = await scanTerminalAskQuestion(sessionId, () =>
            disposed || termDisposed || !readChoices ? [] : getTerminalBufferLines(
              sessionId, ASK_QUESTION_TAIL_LINES, { excludeInitialReplay: true },
            ), observedAt);
        } catch {
          failAskQuestionRead(sessionId, observedAt);
        }
      } else {
        useAskQuestionStore.getState().clearScreen(sessionId, null, observedAt);
      }
      const nextAskAttentionId = askScreen
        ? askQuestionAttentionId(sessionId, askScreen)
        : null;
      const publishedAskAttentionId = publishedAskQuestionAttentionId(sessionId);
      if (visibleAskAttentionId === null && publishedAskAttentionId !== null) {
        visibleAskAttentionId = publishedAskAttentionId;
      }
      const canonicalAttention = useSessionAttentionStore.getState().attentionBySession[sessionId];
      const canonicalAskMismatch = nextAskAttentionId !== null && canonicalAttention
        ? canonicalAttention.attentionId !== nextAskAttentionId || canonicalAttention.kind !== "input"
        : false;
      const askAttentionChanged = nextAskAttentionId !== visibleAskAttentionId
        || canonicalAskMismatch;
      const scanCli = currentCli();
      // Gemini has its own reader: these patterns also match words in its replies.
      const isGemini = scanCli === "agy" || scanCli === "antigravity";
      // On a tall terminal its dialog can sit above 16 empty rows, so read the last rows with text.
      if (isGemini && (keepHeader || scanLines.some((line) => /^>\s+\S/.test(line)))) {
        scanLines.splice(0, scanLines.length, ...getTerminalBufferLines(sessionId, 16).map((row) => row.trim()));
      }
      const isClaude = scanCli === "claude" || scanCli === "claude-codex";
      const seat = currentSeat();
      const tracksTurns = scanCli === "codex" || isClaude;
      const finished = tracksTurns && isTurnOver(seat);
      const scanSignature = [scanCli, wrapped.join(), ...above, ...scanLines].join("\n");
      const sameScreen = scanSignature === lastScanSignature;
      const scanUnchanged = (
        !returning && sameScreen && finished === lastScanFinished
        && !askAttentionChanged
        && approvalAbsentStreak === 0
        && rateLimitAbsentStreak === 0
      );
      lastScanSignature = scanSignature;
      lastScanFinished = finished;
      if (scanUnchanged) {
        if (claudeQuestionOutput !== null) claudeQuestionOutput = scannedOutput;
        return;
      }
      const workingPatternVisible = scanLines.some((line) => (
        WORKING_INDICATOR_PATTERNS.some((pattern) => pattern.test(line))
      ));
      const previousWorkingPatternVisible =
        usePaneMetadataStore.getState().volatileMetadata[sessionId]?.workingPatternVisible === true;
      if (workingPatternVisible !== previousWorkingPatternVisible) {
        usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { workingPatternVisible });
      }
      const isNoiseLine =
        /\d+k?\s+tokens/i.test(lastNonEmpty) ||
        /access \d+/i.test(lastNonEmpty) ||
        /past research/i.test(lastNonEmpty) ||
        /http:\/\/localhost/i.test(lastNonEmpty) ||
        isShortcutHintLine(lastNonEmpty) ||
        /^\s*[\u2500-\u257F]+\s*$/.test(lastNonEmpty) ||
        lastNonEmpty.length < 3;
      const logChanged = lastNonEmpty !== lastLogLine;
      if (!isNoiseLine && logChanged) {
        lastLogLine = lastNonEmpty;
        usePaneMetadataStore.getState().setMetadata(sessionId, {
          lastLogLine: lastNonEmpty,
        });
      }

      bumpPaintStat("scan", sessionId);
      const rateLimit = scanRateLimit(noticeRows.join("\n"), scanCli);
      if (!isGemini) forgetGeminiScreen(sessionId);
      // Prefer the newest line of prose so a quote cannot mask a new request below it.
      // Keep the original notification key for a menu as its selection moves.
      const matched = isGemini ? null : findApprovalMatch([...above, ...scanLines], cols, wrapped, tracksTurns && !selectedChoice);
      const composer = tracksTurns && !!(matched || askScreen || seat?.ask?.blocking) && hasPromptComposer(scanLines);
      const choice = selectedChoice && !composer;
      const screenStatus = usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus;
      // A quote can stay above the next turn. A real choice, even with the same words, replaces it.
      if (!tracksTurns || choice || matched?.text !== finishedApproval?.text) finishedApproval = null;
      if (finished && matched && !choice) {
        // A lone new line without a menu or editor can precede the next turn.
        const pending = !composer && screenStatus !== "waiting" && (finishedApproval?.pending ?? true);
        finishedApproval = { text: matched.text, pending };
      } else if (finishedApproval?.pending) {
        // Only a prompt that stopped output needs retrying when the seat catches up.
        if (sameScreen) finishedApproval = null;
        else finishedApproval.pending = false;
      }
      const approvalPatternId = finishedApproval || (seat && composer) ? 0 : matched?.patternId ?? 0;

      // The end record clears screen evidence even if a choice is already waiting.
      const waitForEnd = tracksTurns && (!seat || seat.turn_active) && matched && !askScreen;
      stopWaitingForSeat?.();
      stopWaitingForSeat = undefined;
      if ((finishedApproval?.pending || waitForEnd) && !disposed) {
        stopWaitingForSeat = useSessionAttentionStore.subscribe(state => {
          const next = state.seatBySession[sessionId];
          if (waitForEnd ? !isTurnOver(next) : !next?.turn_active && !next?.ask) return;
          stopWaitingForSeat?.();
          stopWaitingForSeat = undefined;
          if (!frontendVisible || disposed) return;
          if (waitForEnd) recheckPrompt = true;
          scheduleBackgroundScan();
        });
      }
      const geminiScreen = isGemini ? readGeminiScreen(scanLines) : null;
      // A question or approval waits for the user, so it outranks the limit
      // words. It takes their place: publishing "none" would clear it too.
      const awaitingAnswer = askScreen !== null || approvalPatternId > 0
        || geminiScreen === "approval" || geminiScreen === "input";
      claudeQuestionOutput = isClaude && (awaitingAnswer || (seat?.ask?.blocking && claudeAsks(scanLines)))
        && !composer ? scannedOutput : null;
      const limitStop = rateLimit.kind === "limit-reached" && !awaitingAnswer;
      const replacesLimit = rateLimitVisible && awaitingAnswer;
      if (replacesLimit) {
        rateLimitVisible = false;
        rateLimitAbsentStreak = 0;
      }
      const askWasPublished = nextAskAttentionId !== null
        && hasPublishedAskQuestionEvidence(sessionId, nextAskAttentionId);
      // A previous wait does not cover an approval replacing another prompt or seen again on return.
      const replacesAsk = visibleAskAttentionId !== null && approvalPatternId > 0;
      const prevStatus = replacesLimit || replacesAsk || (returning && approvalPatternId > 0)
        ? undefined
        : screenStatus;
      if (limitStop) {
        if (visibleAskAttentionId !== null) {
          releaseAskQuestionEvidence(sessionId);
          visibleAskAttentionId = null;
        }
        const newlyVisible = !rateLimitVisible;
        rateLimitVisible = true;
        rateLimitAbsentStreak = 0;
        if (newlyVisible) {
          publishScreenScanEvidence(
            "rate_limited",
            `rate-limit:${sessionId}:${observedAt}`,
            resync,
          );
        }
      } else if (rateLimitVisible) {
        rateLimitAbsentStreak += 1;
        if (rateLimitAbsentStreak >= 2) {
          rateLimitVisible = false;
          rateLimitAbsentStreak = 0;
          publishScreenScanEvidence("none", null, resync);
        }
      }
      if (limitStop) {
        // An answered approval or question stops waiting while the notice stays.
        const answered = resolveWaitingTransition(
          { waiting: prevStatus === "waiting", absentStreak: approvalAbsentStreak },
          0,
        );
        approvalAbsentStreak = answered.absentStreak;
        if (answered.clear) usePaneMetadataStore.getState().clearAgentStatus(sessionId);
        if (scanStartedAt !== null) recordApprovalScan(performance.now() - scanStartedAt, sessionId);
        return;
      }
      if (askScreen) {
        const published = await publishAskQuestionEvidence(
          sessionId,
          askScreen,
          observedAt,
          canonicalAttention
            ? { attentionId: canonicalAttention.attentionId, kind: canonicalAttention.kind }
            : undefined,
          returning,
        );
        if (published || askWasPublished) {
          visibleAskAttentionId = publishedAskQuestionAttentionId(sessionId);
        }
      } else if (visibleAskAttentionId !== null) {
        if (replacesAsk) {
          releaseAskQuestionEvidence(sessionId);
          visibleAskAttentionId = null;
        } else {
          const cleared = await clearAskQuestionEvidence(sessionId, observedAt);
          if (cleared || !hasPublishedAskQuestionEvidence(sessionId, visibleAskAttentionId)) {
            visibleAskAttentionId = null;
          }
        }
      }
      if (isGemini) {
        observeGeminiTab(sessionId, scanLines);
        if (scanStartedAt !== null) recordApprovalScan(performance.now() - scanStartedAt, sessionId);
        return;
      }
      const waitingPatternId = approvalPatternId > 0
        ? approvalPatternId
        : askScreen
          ? 5
          : 0;
      const transition = resolveWaitingTransition(
        { waiting: prevStatus === "waiting", absentStreak: approvalAbsentStreak },
        waitingPatternId,
      );
      approvalAbsentStreak = transition.absentStreak;
      if (waitingPatternId > 0) {
        if (prevStatus !== "waiting" && !askScreen) {
          publishScreenScanEvidence(
            "approval",
            `screen:${sessionId}:${approvalPatternId}:${observedAt}`,
            resync,
          );
        }
        usePaneMetadataStore.getState().setMetadata(sessionId, {
          agentStatus: "waiting",
        });
        const activePaneId = useUiStore.getState().activePaneId;
        if (activePaneId !== sessionId && useSettingsStore.getState().notificationsEnabled) {
          const didNotify = usePaneMetadataStore.getState().notifyWaiting(sessionId, waitingPatternId);
          if (didNotify && useSettingsStore.getState().notificationSoundEnabled) {
            playNotificationSound();
          }
        }
      } else if (transition.clear || finished) {
        if (prevStatus === "waiting") {
          publishScreenScanEvidence("none", null, resync);
          usePaneMetadataStore.getState().clearAgentStatus(sessionId);
        }
      }
      if (scanStartedAt !== null) recordApprovalScan(performance.now() - scanStartedAt, sessionId);
    };

    const requestBackgroundScan = (resync = false): void => {
      backgroundScanResync ||= resync;
      if (scanInFlight) {
        scanPending = true;
        return;
      }
      scanInFlight = true;
      const scanWasResync = backgroundScanResync;
      backgroundScanResync = false;
      void runScan(true, scanWasResync).finally(() => {
        scanInFlight = false;
        if (scanPending && !disposed) {
          scanPending = false;
          requestBackgroundScan();
        }
      });
    };

    const scheduleBackgroundScan = (resync = false): void => {
      if (!term) return;
      backgroundScanResync ||= resync;
      if (!backgroundScanThrottle) {
        backgroundScanThrottle = setTimeout(() => {
          backgroundScanThrottle = null;
          requestBackgroundScan();
        }, 300);
      }
      if (idleFlush) clearTimeout(idleFlush);
      idleFlush = setTimeout(() => {
        idleFlush = null;
        requestBackgroundScan();
      }, 200);
    };

    const batchDataToBytes = (data: FrontendDataBatch["data"]): Uint8Array => {
      if (data instanceof Uint8Array) return data;
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      return new Uint8Array(data);
    };

    const ackBatch = (batch: FrontendDataBatch): void => {
      ackCoalescer.enqueue({
        generation: batch.generation,
        seq: batch.seq,
        bytes: batch.bytes,
      });
    };

    const ackPendingBatch = (pending: PendingFrontendBatch): void => {
      if (pending.acked) return;
      pending.acked = true;
      ackBatch(pending.batch);
    };

    const enforcePendingBatchCap = (): void => {
      const dropped = pendingBatches.trim(TERMINAL_BATCH_RETAINED_MAX_BYTES);
      if (!dropped) return;
      terminalScrollbackResyncNeeded.add(sessionId);
      for (const pending of dropped) {
        ackPendingBatch(pending);
      }
    };

    const invalidateContainerVisibilityMemo = (): void => {
      containerVisibilityMemo = null;
    };

    const readContainerVisibilitySnapshot = (): {
      displayed: boolean;
      painted: boolean;
      paintedInWindow: boolean;
      writableSize: boolean;
    } => {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (containerVisibilityMemo && now - containerVisibilityMemo.sampledAt < 16) {
        return containerVisibilityMemo;
      }
      let displayed = container.isConnected;
      // `paintedInWindow` answers the layout question alone — would this pane be
      // on screen if the window were? The window's own state is folded in
      // afterwards, so the two reasons a pane stops painting stay separable.
      let paintedInWindow = displayed;
      let current: HTMLElement | null = container;
      while (current && (displayed || paintedInWindow)) {
        const style = window.getComputedStyle(current);
        if (style.display === "none") {
          displayed = false;
          paintedInWindow = false;
          break;
        }
        if (style.visibility === "hidden" || style.visibility === "collapse") {
          paintedInWindow = false;
        }
        current = current.parentElement;
      }
      const rect = container.getBoundingClientRect();
      const snapshot = {
        displayed,
        painted: paintedInWindow && document.visibilityState !== "hidden",
        paintedInWindow,
        writableSize: rect.width > 0 && rect.height > 0,
      };
      containerVisibilityMemo = { sampledAt: now, ...snapshot };
      return snapshot;
    };

    const isContainerPainted = (): boolean => {
      return readContainerVisibilitySnapshot().painted;
    };

    const hasWritableTerminalSize = (): boolean => {
      return readContainerVisibilitySnapshot().writableSize;
    };

    const isContainerWritable = (): boolean => {
      return isContainerPainted() && hasWritableTerminalSize();
    };

    const isEligibleFocusTarget = (): boolean => {
      if (disposed || termDisposed) return false;
      invalidateContainerVisibilityMemo();
      return isContainerWritable();
    };

    // The window sitting behind another app is the one "not painting" that must
    // stay cheap: the pane keeps its box and its place, and the reader will be
    // looking straight at it again. On macOS that happens on every Cmd-Tab, and
    // it used to cost each visible pane a full scrollback round trip. Every
    // other reason (a background pane, a zero-sized box, a detached container)
    // still parks the stream the old way.
    const isParkedByWindowOnly = (): boolean => {
      const snapshot = readContainerVisibilitySnapshot();
      return !snapshot.painted && snapshot.paintedInWindow && snapshot.writableSize;
    };

    // Read-only twin of rememberContainerSize: it must not consume the
    // "changed" signal that fitAndSyncResize reads.
    const containerSizeMatchesLastFit = (): boolean => {
      const rect = container.getBoundingClientRect();
      return Math.round(rect.width) === lastObservedWidth
        && Math.round(rect.height) === lastObservedHeight;
    };

    const canSkipWindowRefit = (): boolean => parkedByWindowOnly && containerSizeMatchesLastFit();

    const canWritePendingBatches = (): boolean => {
      return Boolean(
        !replayActive
        && frontendChannelReady
        && term
        && !termDisposed
        && isContainerWritable()
      );
    };

    const registerReadAuthority = (mounted: Terminal): void => {
      registerCurrentOutputParser(sessionId, mounted, () => {
        invalidateContainerVisibilityMemo();
        return term === mounted && !disposed && !termDisposed && canWritePendingBatches()
          && !replayActive && !scrollbackSyncInFlight && !writingBatch && pendingBatches.length === 0
          && !terminalScrollbackResyncNeeded.has(sessionId);
      });
    };

    const schedulePendingWriteDrain = (delay = 80): void => {
      if (disposed || termDisposed || pendingDrainTimer) return;
      pendingDrainTimer = setTimeout(() => {
        pendingDrainTimer = null;
        refreshFrontendVisible();
        refreshTerminalPaintedVisible();
        const needsScrollback = terminalScrollbackResyncNeeded.has(sessionId);
        if (pendingBatches.length === 0 && !needsScrollback) return;
        // A window retry must respect the original skipRefit decision. If the pane
        // changed size, releasing the replay hold already takes care of the fit.
        const catchingUpWindow = windowRevision !== synchronizedWindowRevision
          && (needsScrollback || hasTerminalClickMode(sessionId));
        if (!catchingUpWindow && term && fitAddon && isContainerWritable()) {
          fitAndSyncResize(term, fitAddon, true);
        }
        if (canWritePendingBatches()) {
          void pumpTerminalWrites();
        } else if (isContainerWritable()) {
          schedulePendingWriteDrain(120);
        }
      }, delay);
    };

    const terminalHoldsFocus = (): boolean => {
      const textarea = term?.textarea;
      return Boolean(textarea && textarea === document.activeElement);
    };

    const runFrontendResync = (): void | Promise<void> => {
      if (disposed || termDisposed || !term || !fitAddon) return;
      if (!isContainerWritable()) return;
      // The three-step refit burst exists for the ConPTY resize/repaint gap: the
      // shell needs a moment to answer at a new size. A window coming back from
      // behind another app is not a resize — the box is the same one the last
      // fit measured — so refitting it three times only burns frames. A pane
      // that did change size while the window was away still gets the burst.
      const skipRefit = canSkipWindowRefit();
      parkedByWindowOnly = false;
      if (skipRefit) {
        clearResizeTimer();
      } else {
        scheduleResizeBurst(term, fitAddon);
      }
      // The repaint count stays at three: WebKit hands the layer back over
      // several frames, and a single refresh can land before the surface is
      // there. Repaints are local to the pane; the refit was the costly half.
      scheduleFullRefresh(term, [0, 48, 160]);
      if (pendingBatches.length > 0 || terminalScrollbackResyncNeeded.has(sessionId)) {
        if (canWritePendingBatches()) {
          return pumpTerminalWrites();
        }
        if (isContainerWritable()) {
          schedulePendingWriteDrain();
        }
      }
    };

    const scheduleFrontendResync = (options: { stagger?: boolean } = {}): void => {
      if (disposed || termDisposed || !term || !fitAddon) return;
      refreshFrontendVisible();
      refreshTerminalPaintedVisible();
      if (!isContainerWritable()) {
        cancelTerminalResync(sessionId);
        clearResizeTimer();
        clearRefreshTimers();
        return;
      }
      if (options.stagger) {
        // Every mounted pane wakes in the same tick when the window returns.
        // Let the pane the reader is in catch up first and space the rest out.
        requestTerminalResync(sessionId, terminalHoldsFocus(), runFrontendResync);
        return;
      }
      void runFrontendResync();
    };

    const setFrontendVisibleIfChanged = (visible: boolean): boolean => {
      if (frontendVisible === visible) return false;
      const wasHidden = frontendVisible === false;
      // A refit after an attach must not erase the first failed read.
      if (visible && wasHidden) {
        scrollbackRetry.reset();
        recheckPrompt = true;
        scheduleBackgroundScan();
      }
      frontendVisible = visible;
      // A kept-mounted terminal shown again reads back what it missed while hidden; the refit that
      // the showing starts waits for it (R1 review MAJOR-1). Only a hidden terminal shown again: an
      // attach resets the value to null, and a pane that stayed on screen while its channel was
      // recovered keeps following its pane's size (R1 second review MINOR-1).
      const queued = pendingBatches.length > 0 || writingBatch;
      if (!visible) {
        firstSpawnRead = false;
        clickRevision++;
        if (frontendChannelReady && isParkedByWindowOnly()) windowRevision++;
      } else if (!queued && needsWindowTailCheck()) {
        terminalScrollbackResyncNeeded.add(sessionId);
      }
      // Queued bytes can themselves turn click mode on or off. Wait for them and any tail read
      // they require, but never force a fit on release for an unchanged window.
      const queuedWindowOutput = queued && windowRevision !== synchronizedWindowRevision;
      if (visible && wasHidden && term && !termDisposed && sessionStarted && frontendChannelReady
        && fittedTerminals.has(term) && (queuedWindowOutput || terminalScrollbackResyncNeeded.has(sessionId))
        && !canSkipWindowRefit()) holdFitUntilReplayed(true);
      if (ownedChannelId !== undefined) lastVisibilityUpdate = queueTerminalVisibilityUpdate(sessionId, visible, ownedChannelId);
      return true;
    };

    const refreshFrontendVisible = (): boolean => {
      const visible = Boolean(term && !termDisposed && isContainerWritable());
      if (visible && frontendChannelReady) openFocus?.focus();
      return setFrontendVisibleIfChanged(visible);
    };

    const refreshTerminalPaintedVisible = (): boolean => {
      const visible = Boolean(term && !termDisposed && isContainerWritable());
      if (terminalPaintedVisible === visible) return false;
      terminalPaintedVisible = visible;
      resetPaintVisibility();
      if (visible && term) webglRendererBudget.touch(term);
      return true;
    };

    const handleFrontendVisibilitySignal = (): void => {
      invalidateContainerVisibilityMemo();
      const frontendChanged = refreshFrontendVisible();
      const paintChanged = refreshTerminalPaintedVisible();
      if (frontendChanged && !frontendVisible) {
        // A pane parked only because the window went behind something keeps its
        // batches: replaying those on return is one incremental write, where a
        // resync is a 256 KB round trip for every pane at once.
        parkedByWindowOnly = isParkedByWindowOnly();
        if (!parkedByWindowOnly) terminalScrollbackResyncNeeded.add(sessionId);
        clearResizeTimer();
        clearRefreshTimers();
      }
      const shouldResync =
        (frontendVisible && (frontendChanged || pendingBatches.length > 0))
        || (terminalPaintedVisible && paintChanged);
      if (shouldResync) {
        // Returning retained views rejoin the renderer LRU as well as the
        // output flow; a context evicted while hidden can become WebGL again.
        if (term) applyTerminalRenderer(sessionId, term, resolveEffectiveTerminalRendererFromStores());
        scheduleFrontendResync({ stagger: true });
      }
    };

    coverChangedRef.current = handleFrontendVisibilitySignal;

    const handleTerminalLayoutSignal = (event: Event): void => {
      const detail = (event as CustomEvent<{ workspaceId?: string }>).detail;
      if (detail?.workspaceId && detail.workspaceId !== workspaceId) return;
      invalidateContainerVisibilityMemo();
      refreshFrontendVisible();
      refreshTerminalPaintedVisible();
      scheduleFrontendResync();
    };

    const startVisibilityObserver = (): void => {
      stopVisibilityTracking?.();
      stopVisibilityTracking = observeTerminalVisibility(
        container,
        workspaceId,
        handleFrontendVisibilitySignal,
        () => handleTerminalLayoutSignal(new CustomEvent("mycmux:terminal-layout-change", { detail: { workspaceId } })),
      );
    };

    const stopVisibilityObserver = (): void => {
      stopVisibilityTracking?.();
      stopVisibilityTracking = null;
    };

    const writeTerminalOutput = (
      output: string | Uint8Array,
      source: "history" | "live",
      watchdogMs = 2000,
      progressEnd?: number,
      progressGeneration?: number,
      sourceGeneration: PtyReadGeneration = ptyReadGeneration(sessionId),
    ): Promise<"parsed" | "timeout" | "failed"> => {
      return new Promise((resolve) => {
        if (!term || termDisposed) {
          resolve("failed");
          return;
        }
        const writeTerm = term;
        const completeParse = beginTerminalBufferWrite(sessionId, writeTerm, sourceGeneration);
        const generation = pumpGeneration;
        const measuredBytes = terminalWriteByteLength(output);
        const writeMeasurement = recordTerminalWriteStart(sessionId, measuredBytes);
        const flowWrite = startTerminalFlowWrite(sessionId, output);
        const progressWrite = terminalProgressDiagnostics.startWrite(sessionId, progressEnd, progressGeneration);
        let callbackObserved = false;
        let settled = false;
        const watchdog = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve("timeout");
          // xterm has already accepted the bytes when write() returns. Resolve
          // before the backend's 5s ACK timeout so a busy renderer cannot force
          // an otherwise lossless stream into AutoConsume/resync mode.
        }, watchdogMs);
        const finish = (result: "parsed" | "failed"): void => {
          if (!callbackObserved) {
            callbackObserved = true;
            if (result === "parsed") recordTerminalWriteCallback(writeMeasurement);
            finishTerminalFlowWrite(flowWrite);
          }
          if (settled) return;
          settled = true;
          window.clearTimeout(watchdog);
          resolve(result);
        };
        try {
          const colorAdaptEnabled = shouldAdaptLightColorsForPane(
            launchParamsRef.current.command,
            processTitleRef.current,
            colorAdaptCommandsRef.current,
            { sessionId, launchTarget: launchParamsRef.current.launchEnv?.MYCMUX_LAUNCH_TARGET },
          );
          const displayOutput = typeof output === "string"
            ? colorAdapterRef.current.transform(output, colorAdaptEnabled)
            : output;
          const rewrittenOutput = typeof displayOutput === "string"
            ? sgrLightRewriters.get(term)!.transform(displayOutput, isLightThemeRef.current)
            : displayOutput;
          writeTerminalChunk(writeTerm, rewrittenOutput, source === "history", () => {
            // A timeout or thrown write is not proof that xterm parsed the bytes.
            if (completeParse(true)) markTerminalBufferReady(writeTerm, sourceGeneration);
            if (!disposed && !termDisposed && writeTerm === term && !callbackObserved) {
              if (generation === pumpGeneration
                && streamHealth.observeCurrentParse(sessionId, sourceGeneration, progressGeneration, progressEnd)) {
                terminalProgressDiagnostics.finishWrite(sessionId, progressWrite);
              }
              // A retired read can settle the same terminal's queue, never prove new output.
              if (progressEnd !== undefined) {
                if (unconfirmedEnd !== undefined && progressEnd >= unconfirmedEnd) unconfirmedEnd = undefined;
                finishChannelRecovery();
              }
            }
            finish("parsed");
          });
          if (!callbackObserved && progressEnd !== undefined) unconfirmedEnd = progressEnd;
        } catch {
          completeParse(false);
          finish("failed");
        }
      });
    };

    const restoreOutputDecoder = (accepted?: Uint8Array): void => {
      outputDecoder = resetTerminalOutputDecoder(sessionId);
      // Only the last three accepted bytes can belong to an unfinished UTF-8 character.
      if (accepted) outputDecoder.decode(accepted.subarray(-3), { stream: true });
    };

    const scheduleTuiRecoveryRedraw = (): Promise<boolean> => {
      if (recoveryRedrawInFlight) return recoveryRedrawInFlight;
      const sizeSendsAtRequest = sizeSendSerial;
      const request = (async (): Promise<boolean> => {
        const generation = pumpGeneration;
        if (!forceWheelMouseReport || !term || termDisposed) return false;
        await new Promise<void>((resolve) => {
          recoveryRedrawDelayResolve = resolve;
          recoveryRedrawTimer = setTimeout(() => {
            recoveryRedrawTimer = null;
            recoveryRedrawDelayResolve = null;
            resolve();
          }, 16);
        });
        if (disposed || termDisposed || !term) return false;
        // A real resize since this was asked for already makes the TUI redraw its whole screen. The
        // one-row-shorter round trip on top of it was two more redraws, one of them a row short
        // (R1 review MAJOR-2).
        if (sizeSendSerial !== sizeSendsAtRequest) return false;
        const cols = term.cols;
        const rows = term.rows;
        if (cols <= 0 || rows <= 0) return false;
        const temporaryRows = rows > 2 ? rows - 1 : rows + 1;
        try {
          await resizeSession(sessionId, cols, temporaryRows);
          // Put the rows back even if the pane was hidden, reattached or unmounted meanwhile: lastSent*
          // still say `rows`, so no later fit would (R1 review MINOR-7).
          if (sizeSendSerial === sizeSendsAtRequest) {
            await resizeSession(sessionId, cols, rows);
            return generation === pumpGeneration;
          }
          // A size sent meanwhile is where the PTY should end. Send it again after the shorter one,
          // so the two cannot land in the wrong order.
          if (!disposed && lastSentCols > 0 && lastSentRows > 0) {
            await resizeSession(sessionId, lastSentCols, lastSentRows);
          }
          return false;
        } catch (error) {
          if (import.meta.env.DEV) {
            console.warn("[mycmux-diag xterm] failed to request TUI redraw", error);
          }
          return false;
        }
      })().finally(() => {
        if (recoveryRedrawInFlight === request) {
          recoveryRedrawInFlight = null;
        }
      });
      recoveryRedrawInFlight = request;
      return request;
    };

    const performBackendScrollbackSync = async (): Promise<boolean> => {
      const generation = pumpGeneration;
      const readGeneration = ptyReadGeneration(sessionId);
      if (!canWritePendingBatches() || !currentPtyRead(sessionId, readGeneration)) return false;
      const knownTail = lastSynchronizedScrollbackEnd === 0
        ? terminalRawTailBySession.get(sessionId)?.snapshot()
        : undefined;
      let scrollbackSnapshot: Awaited<ReturnType<typeof getSessionScrollback>>;
      try {
        if (windowRevision !== synchronizedWindowRevision) {
          refreshFrontendVisible();
          const update = lastVisibilityUpdate;
          if (!frontendVisible || !update) return false;
          try {
            await update;
          } catch {
            if (lastVisibilityUpdate === update) frontendVisible = null;
            return false;
          }
          if (update !== lastVisibilityUpdate || !currentPtyRead(sessionId, readGeneration)
            || generation !== pumpGeneration || !canWritePendingBatches()) return false;
        }
        scrollbackSnapshot = await withTerminalDeadline(getSessionScrollback(sessionId), "get_session_scrollback");
      } catch {
        return false;
      }
      // Visibility can change while the IPC request is in flight. Never reset
      // or write into a terminal that became hidden in that interval.
      invalidateContainerVisibilityMemo();
      if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed || !term || !canWritePendingBatches()) return false;
      const scrollback = new Uint8Array(scrollbackSnapshot.data);
      if (scrollbackSnapshot.endOffset < lastSynchronizedScrollbackEnd) {
        // A replacement PTY starts its own byte positions. Leave the old cursor for the rebuild plan.
        unconfirmedEnd = undefined;
        if (channelRecovery) {
          channelRecovery.from = 0;
          channelRecovery.target = scrollbackSnapshot.endOffset;
        }
      }
      if (channelRecovery && scrollbackSnapshot.endOffset < channelRecovery.target) return false;
      // A new PTY can issue its startup queries before its first channel
      // frame arrives. Only the prefix from the previous process is history.
      const spawned = firstSpawnRead;
      firstSpawnRead = false;
      const previous = mouseModeSources.get(sessionId);
      const sameProducer = previous === readGeneration
        || (readGeneration.epoch !== undefined && previous?.epoch === readGeneration.epoch);
      if (!sameProducer || (!scrollback.byteLength && lastSynchronizedScrollbackEnd !== scrollbackSnapshot.endOffset)) {
        resetTerminalMouseModeStream(sessionId);
      }
      mouseModeSources.set(sessionId, readGeneration);
      verifiedClickGeneration = undefined;
      if (scrollback.byteLength === 0) {
        replaceTerminalRawTail(sessionId, scrollback);
        lastSynchronizedScrollbackEnd = scrollbackSnapshot.endOffset;
        // Fetching no bytes does not prove that this Terminal parsed this
        // producer. Keep its existing parse proof; an old buffer stays fenced.
        return true;
      }
      const recoveryPlan = planTerminalScrollbackRecovery(
        scrollback,
        scrollbackSnapshot.startOffset,
        scrollbackSnapshot.endOffset,
        lastSynchronizedScrollbackEnd,
        knownTail,
        scrollbackSnapshot.persistedEnd,
      );
      // Only a contiguous append can inherit modes and an incomplete escape.
      // A reconstructed frame has lost the original mouse control stream.
      if (recoveryPlan.action !== "append") resetTerminalMouseModeStream(sessionId);
      if (recoveryPlan.action === "rebuild-truncated") {
        const prepared = await buildTerminalRecoveryFrame(scrollback, scrollbackSnapshot.startOffset, term.cols, term.rows);
        if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed || !canWritePendingBatches()) return false;
        const releaseScreen = await freezeTerminalScreen(term);
        recoveryScreenOwners += 1;
        // Keep diagnostic bookkeeping in the screen release callback.
        const unfreeze = (): void => {
          recoveryScreenOwners -= 1;
          releaseScreen();
        };
        if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed || !term || !canWritePendingBatches()) {
          unfreeze();
          return false;
        }
        const releaseHold = repaintHold.acquire(term.element ?? null);
        try {
          colorAdapterRef.current.reset();
          snapshotTurnMarksForReset(sessionId, term);
          sgrLightRewriters.get(term)?.reset();
          term.reset();
          resetTerminalScreenState(term);
          outputDecoder = prepared.decoder;
          backgroundScanResync = true;
          if (await writeTerminalOutput(stripTerminalMouseModeControlSequences(prepared.text), "history",
            8000, scrollbackSnapshot.endOffset, undefined, readGeneration) === "failed") return false;
          if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed) return false;
          reanchorTurnMarks(sessionId, term);
          term.refresh(0, term.rows - 1);
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 80);
            requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
          });
        } finally { releaseHold(); unfreeze(); }
        if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed) return false;
        replaceTerminalRawTail(sessionId, scrollback);
        lastSynchronizedScrollbackEnd = scrollbackSnapshot.endOffset;
        bumpTerminalWriteCounter(sessionId);
        // Ask agent TUIs to restore state that predates the retained byte ring,
        // without making a slow resize own the scrollback pump again.
        void scheduleTuiRecoveryRedraw();
        return true;
      }
      const replay = recoveryPlan.data;
      if (replay.byteLength === 0) {
        if (sameProducer && cached?.term === term && cached.parsedClickEnd === scrollbackSnapshot.endOffset
          && lastSynchronizedScrollbackEnd === scrollbackSnapshot.endOffset
          && scrollbackSnapshot.sessionEpoch === readGeneration.epoch && scrollbackSnapshot.persistedEnd !== undefined
          && hasParsedClickBuffer(term, readGeneration) && !pendingBatches.length && !currentPendingBatch
          && ownedChannelId !== undefined && ownedChannelId === getSessionChannelId(sessionId)
          && getSessionClickRevision(sessionId) !== null) {
          verifiedClickGeneration = readGeneration;
        }
        replaceTerminalRawTail(sessionId, scrollback);
        lastSynchronizedScrollbackEnd = scrollbackSnapshot.endOffset;
        return true;
      }
      if (!canWritePendingBatches() || !currentPtyRead(sessionId, readGeneration)) return false;
      const replacesVisibleBuffer = recoveryPlan.action === "replace"
        || recoveryPlan.action === "initial-replay";
      let releaseHold: (() => void) | null = null;
      const replayTerm = term;
      try {
        // Everything that can throw -- resetting the buffer, snapshotting the
        // turn marks, decoding -- sits inside the try that releases the hold. A
        // leaked hold would keep the reference count above zero for the rest of
        // this mount and leave the pane hidden with output still flowing in.
        if (replacesVisibleBuffer) {
          releaseHold = repaintHold.acquire(term.element ?? null);
          colorAdapterRef.current.reset();
          snapshotTurnMarksForReset(sessionId, term);
          sgrLightRewriters.get(term)?.reset();
          term.reset();
          resetTerminalScreenState(term);
          outputDecoder = resetTerminalOutputDecoder(sessionId);
        }
        const replayStart = scrollbackSnapshot.endOffset - replay.byteLength;
        const persistedEnd = scrollbackSnapshot.persistedEnd;
        const savedBytes = Math.max(0, (persistedEnd ?? scrollbackSnapshot.endOffset) - replayStart);
        const restoreSavedScreen = savedBytes > 0 && (persistedEnd !== undefined || coldPersistedRestore);
        const finalizePersistedReplay = shouldFinalizePersistedInitialReplay(restoreSavedScreen, recoveryPlan.action);
        bumpPaintStat("resync", sessionId);
        const resyncStartedAt = import.meta.env.DEV ? performance.now() : null;
        backgroundScanResync = true;
        recordPerf("xterm.backend-replay.enter", sessionId);
        if (savedBytes > 0) {
          resetTerminalMouseModeStream(sessionId);
          const prefix = replay.subarray(0, savedBytes);
          const newline = replayStart > 0 && replacesVisibleBuffer ? prefix.indexOf(10) : -1;
          const savedStart = replayStart === 0 || !replacesVisibleBuffer ? 0 : newline < 0 ? savedBytes : newline + 1;
          const saved = new TextDecoder().decode(prefix.subarray(savedStart));
          // Cancel any unfinished control and the old process's focus subscription.
          // The new process can request focus reports again in its own output.
          const savedOutput = stripTerminalMouseModeControlSequencesForResync(sessionId, saved, saved.length);
          if (await writeTerminalOutput(restoreSavedScreen ? savedOutput + "\x18\x1b[?1004l" : savedOutput,
            "history", 8000, replayStart + savedBytes, undefined, readGeneration) === "failed") return false;
          if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed) return false;
          if (recoveryPlan.action === "append") lastSynchronizedScrollbackEnd = replayStart + savedBytes;
          if (restoreSavedScreen && replayTerm.buffer.active.type === "alternate") {
            if (await writeTerminalOutput("\x1b[?1049l\x1b[?25h\x1b[0m\r\n", "history",
              2000, undefined, undefined, readGeneration) === "failed") return false;
            if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed) return false;
          }
        }
        if (finalizePersistedReplay) {
          terminalInitialReplayMarkers.get(sessionId)?.dispose();
          const replayMarker = replayTerm.registerMarker(0);
          if (replayMarker) {
            terminalInitialReplayMarkers.set(sessionId, replayMarker);
          }
        }
        if (savedBytes < replay.byteLength) {
          let start = replayStart + savedBytes;
          const pending = pendingBatches.snapshot();
          const ranges = snapshotOutputRanges(start, scrollbackSnapshot.endOffset, spawned,
            currentPendingBatch ? [currentPendingBatch, ...pending] : pending);
          for (const { end, live } of ranges) {
            const bytes = replay.subarray(start - replayStart, end - replayStart);
            const activeText = outputDecoder.decode(bytes, { stream: true });
            const result = await writeTerminalOutput(stripTerminalMouseModeControlSequencesForResync(sessionId, activeText),
              live ? "live" : "history", replacesVisibleBuffer ? 8000 : 2000, end, undefined, readGeneration);
            if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed) return false;
            if (result === "failed") {
              if (!replacesVisibleBuffer) restoreOutputDecoder(scrollback.subarray(0, start - scrollbackSnapshot.startOffset));
              return false;
            }
            // Preserve an accepted prefix if a later range in this read throws.
            if (recoveryPlan.action === "append") lastSynchronizedScrollbackEnd = end;
            start = end;
          }
        }
        recordPerf("xterm.backend-replay.done", sessionId);
        reanchorTurnMarks(sessionId, replayTerm);
        if (finalizePersistedReplay && getTurnMarkData(sessionId).length === 0) {
          noteRestoreBoundaryTurn(sessionId);
          // Everything above the boundary was drawn, not typed here. Put the
          // turns back by matching the transcript once the redraw settles.
          void restoreTurnMarksFromTranscript(sessionId);
        }
        if (resyncStartedAt !== null) {
          recordResync(replay.byteLength, performance.now() - resyncStartedAt, sessionId);
        }
      } finally {
        releaseHold?.();
      }
      if (!currentPtyRead(sessionId, readGeneration) || generation !== pumpGeneration || disposed || termDisposed || !term) return false;
      replaceTerminalRawTail(sessionId, scrollback);
      lastSynchronizedScrollbackEnd = scrollbackSnapshot.endOffset;
      if (!canWritePendingBatches() || !currentPtyRead(sessionId, readGeneration)) return false;
      markTerminalHasLiveOutput(sessionId);
      bumpTerminalWriteCounter(sessionId);
      scheduleFullRefresh(term, [0, 48, 160]);
      return true;
    };

    const syncBackendScrollbackToTerminal = (): Promise<boolean> => {
      if (scrollbackSyncInFlight) return scrollbackSyncInFlight;
      clickRevision++;
      const syncingWindow = windowRevision;
      const request = performBackendScrollbackSync().then(synchronized => {
        if (synchronized) synchronizedWindowRevision = syncingWindow;
        return synchronized;
      }).finally(() => {
        if (scrollbackSyncInFlight === request) {
          scrollbackSyncInFlight = null;
        }
      });
      scrollbackSyncInFlight = request;
      return request;
    };

    const scrollbackRetry = new TerminalScrollbackRetry();
    const scheduleScrollbackRetry = (): void => {
      const delay = scrollbackRetry.delay();
      if (delay !== null) schedulePendingWriteDrain(delay);
    };

    const needsWindowTailCheck = (): boolean =>
      windowRevision !== synchronizedWindowRevision && hasTerminalClickMode(sessionId);

    /**
     * "written": nothing missed is left to write. "unwritable": the terminal cannot be written to now,
     * so a fit would do nothing either. "pending": the read failed or a newer attach took over; a
     * retry or that attach releases the hold (R1 second review MINOR-2).
     */
    const syncDroppedBatchScrollbackIfNeeded = async (): Promise<"written" | "unwritable" | "pending"> => {
      if (!terminalScrollbackResyncNeeded.has(sessionId) && !needsWindowTailCheck()) {
        // The queued output itself may have disabled click mode, leaving no tail read to release the fit.
        if (windowRevision !== synchronizedWindowRevision && !scrollbackSyncInFlight) releaseReplayFitHold();
        return "written";
      }
      if (!canWritePendingBatches()) return "unwritable";
      const generation = pumpGeneration;
      const read = ptyReadGeneration(sessionId);
      terminalScrollbackResyncNeeded.delete(sessionId);
      const synchronized = await scrollbackRetry.run(syncBackendScrollbackToTerminal,
        () => generation === pumpGeneration && canWritePendingBatches());
      if (generation !== pumpGeneration || disposed || termDisposed) return "pending";
      if (!synchronized) {
        terminalScrollbackResyncNeeded.add(sessionId);
        return "pending";
      }
      hasReadScrollback = true;
      // Written at the size it was produced at: the fit it held runs now (R1 review MAJOR-1).
      releaseReplayFitHold();
      if (channelRecovery) {
        channelRecovery.synchronized = read;
        channelRecovery.target = Math.max(channelRecovery.target, lastSynchronizedScrollbackEnd, streamHealth.receivedEnd ?? 0);
        if (!recoveryInFlight) finishChannelRecovery();
      }
      return "written";
    };

    async function pumpTerminalWrites(): Promise<void> {
      if (writingBatch || scrollbackSyncInFlight || disposed || termDisposed) return;
      const generation = pumpGeneration;
      writingBatch = true;
      try {
        if (terminalScrollbackResyncNeeded.has(sessionId)) await syncDroppedBatchScrollbackIfNeeded();
        if (generation !== pumpGeneration || disposed || termDisposed) return;
        if (terminalScrollbackResyncNeeded.has(sessionId)) {
          scheduleScrollbackRetry();
          return;
        }
        while (generation === pumpGeneration && pendingBatches.length > 0) {
          const pending = pendingBatches.shift()!;
          const { batch } = pending;
          if (!term || termDisposed) {
            ackPendingBatch(pending);
            continue;
          }
          if (terminalScrollbackResyncNeeded.has(sessionId)) {
            ackPendingBatch(pending);
            pendingBatches.unshift(pending);
            break;
          }
          if (!canWritePendingBatches()) {
            if (!isContainerWritable() && !isParkedByWindowOnly()) {
              terminalScrollbackResyncNeeded.add(sessionId);
              ackPendingBatch(pending);
              continue;
            }
            ackPendingBatch(pending);
            pendingBatches.unshift(pending);
            if (isContainerWritable()) {
              schedulePendingWriteDrain();
            }
            break;
          }
          try {
            currentPendingBatch = pending;
            clearPendingDrainTimer();
            settleStartupSession();
            if (batch.scrollbackStart > lastSynchronizedScrollbackEnd) {
              terminalScrollbackResyncNeeded.add(sessionId);
              // Keep this live range identifiable while reading back the gap.
              ackPendingBatch(pending);
              await syncDroppedBatchScrollbackIfNeeded();
              continue;
            }
            const fullChunk = batchDataToBytes(batch.data);
            const chunk = sliceBatchAfterScrollbackOffset(
              batch,
              fullChunk,
              lastSynchronizedScrollbackEnd,
            );
            if (chunk.byteLength === 0) {
              continue;
            }
            if (chunk.byteLength > 0 && !hasTerminalLiveOutput(sessionId)) {
              markTerminalHasLiveOutput(sessionId);
            }
            const decodedText = outputDecoder.decode(chunk, { stream: true });
            const displayText = stripTerminalMouseModeControlSequencesForSession(sessionId, decodedText);
            // PTY output is a stateful byte stream. Do not rewrite its text or
            // cursor sequences: they were emitted against the original widths.
            // The write helper only changes non-printing SGR color parameters
            // for configured commands immediately before xterm rendering.
            const output = displayText;
            if (import.meta.env.DEV) {
              diagStats.writes += 1;
              diagStats.bytes += new Blob([output]).size;
            }
            bumpTerminalWriteCounter(sessionId);
            bumpPaintStat("pty-batch", sessionId);
            const result = await writeTerminalOutput(output, "live", 2000, batch.scrollbackEnd, batch.generation);
            if (generation !== pumpGeneration || disposed || termDisposed) return;
            if (result === "failed") {
              restoreOutputDecoder(terminalRawTailBySession.get(sessionId)?.snapshot());
              terminalScrollbackResyncNeeded.add(sessionId);
              break;
            }
            rememberTerminalRawTail(sessionId, chunk);
            lastSynchronizedScrollbackEnd = Math.max(
              lastSynchronizedScrollbackEnd,
              batch.scrollbackEnd,
            );
          } finally {
            ackPendingBatch(pending);
            if (currentPendingBatch === pending) currentPendingBatch = null;
          }
        }
        if (generation === pumpGeneration && !disposed && !termDisposed && !pendingBatches.length
          && !terminalScrollbackResyncNeeded.has(sessionId)) await syncDroppedBatchScrollbackIfNeeded();
      } finally {
        if (generation !== pumpGeneration || disposed || termDisposed) return;
        writingBatch = false;
        if (
          pendingBatches.length > 0
          && !terminalScrollbackResyncNeeded.has(sessionId)
          && canWritePendingBatches()
        ) {
          void pumpTerminalWrites();
        } else if (
          (pendingBatches.length > 0 || terminalScrollbackResyncNeeded.has(sessionId))
          && isContainerWritable()
        ) {
          if (terminalScrollbackResyncNeeded.has(sessionId)) scheduleScrollbackRetry();
          else schedulePendingWriteDrain(160);
        } else if (recheckPrompt && frontendVisible) {
          scheduleBackgroundScan();
        }
      }
    }

    removePtyReplayTarget = registerPtyReplayTarget(sessionId, {
      begin: () => {
        if (!term || termDisposed || disposed) {
          throw new Error(`PTY replay target ${sessionId} is not ready`);
        }
        if (
          replayActive
          || writingBatch
          || currentPendingBatch
          || pendingBatches.length > 0
          || scrollbackSyncInFlight
          || terminalScrollbackResyncNeeded.has(sessionId)
        ) {
          throw new Error(`PTY replay target ${sessionId} is not quiescent`);
        }
        clickRevision++;
        resetTerminalMouseModeStream(sessionId);
        replayOutputDecoder = new TextDecoder();
        replayMouseModeFilter = createTerminalMouseModeControlFilter();
        colorAdapterRef.current.reset();
        sgrLightRewriters.get(term)?.reset();
        term.reset();
        resetTerminalScreenState(term);
        replayActive = true;
      },
      write: async (data) => {
        if (!replayActive) throw new Error(`PTY replay target ${sessionId} stopped`);
        recordPtyBatch(data.byteLength, sessionId);
        bumpPaintStat("pty-batch", sessionId);
        const decodedText = replayOutputDecoder.decode(data, { stream: true });
        await writeTerminalOutput(replayMouseModeFilter(decodedText), "history");
      },
      end: async () => {
        replayActive = false;
        terminalScrollbackResyncNeeded.add(sessionId);
        if (canWritePendingBatches()) {
          await pumpTerminalWrites();
        }
      },
    });

    const enqueueFrontendBatch = (batch: FrontendDataBatch): void => {
      if (disposed || termDisposed) { ackBatch(batch); return; }
      const source = ptyReadGeneration(sessionId);
      if (currentPtyRead(sessionId, source)) streamHealth.observeReceipt(source, batch.generation, batch.scrollbackEnd);
      else streamHealth.received(false);
      recordTerminalFlowReceive(sessionId, batch.bytes, batch.resync);
      terminalProgressDiagnostics.receive(sessionId, batch.generation, batch.scrollbackEnd);
      if (replayActive) {
        // The recording owns the display until end(). Keep live ranges in
        // the bounded queue so the subsequent ring read can answer them.
        terminalScrollbackResyncNeeded.add(sessionId);
        pendingBatches.push({ batch, acked: true });
        ackBatch(batch);
        enforcePendingBatchCap();
        return;
      }
      // Replayed scrollback is historical output — only live batches count as
      // agent activity for the working indicator.
      noteOutputActivity();
      recordPtyBatch(batch.bytes, sessionId);
      recordPtyBatchForRecording(sessionId, {
        generation: batch.generation,
        seq: batch.seq,
        resync: batch.resync,
        scrollbackStart: batch.scrollbackStart,
        scrollbackEnd: batch.scrollbackEnd,
        data: batchDataToBytes(batch.data),
      });
      if (batch.resync) {
        terminalScrollbackResyncNeeded.add(sessionId);
      }
      if (!isContainerWritable() && !isParkedByWindowOnly()) {
        terminalScrollbackResyncNeeded.add(sessionId);
        ackBatch(batch);
        return;
      }
      // Parked by the window alone: keep the bytes. They are ACKed below
      // without being written, so the backend's in-flight window keeps moving
      // while the queue holds the catch-up. enforcePendingBatchCap bounds it
      // and falls back to a scrollback resync past the cap.
      const pending: PendingFrontendBatch = { batch, acked: false };
      pendingBatches.push(pending);
      enforcePendingBatchCap();
      if (scrollbackSyncInFlight) {
        ackPendingBatch(pending);
        return;
      }
      if (canWritePendingBatches()) {
        void pumpTerminalWrites();
      } else {
        ackPendingBatch(pending);
        if (isContainerWritable()) {
          schedulePendingWriteDrain();
        }
      }
    };

    let recoveryLaunch: TerminalLaunchParams | null = null;
    let restoreConfirmed = false;
    let disposeResumeRecovery: (() => void) | null = null;
    const clearResumeRecovery = (): void => {
      disposeResumeRecovery?.();
      disposeResumeRecovery = null;
      resumeConfirmationRef.current?.(false);
      resumeConfirmationRef.current = null;
      resumeFocusReturnRef.current?.cancel();
      resumeFocusReturnRef.current = null;
      confirmedResumeFocusReturnRef.current?.restore.cancel();
      confirmedResumeFocusReturnRef.current = null;
    };
    const attachFrontendChannel = async (
      cols: number, rows: number, mode: SessionAttachOptions["reason"] | "reattach" = "mount",
      beforeAttachmentCommit?: () => void,
    ): Promise<"written" | "unwritable" | "pending" | undefined> => {
      let generation = pumpGeneration;
      const reason = mode === "reattach" ? "mount" : mode;
      const reattachOnly = mode === "reattach" || (reason === "mount" && hasTearoutSessionAttachment(sessionId));
      const attachment = captureSessionAttachment(sessionId, reattachOnly);
      // Read the launch parameters at attach time, not at effect-setup time:
      // the resume env (MYCMUX_AGENT_KIND / MYCMUX_SESSION_ID / MYCMUX_RESUME)
      // can land between this effect's first pass and the actual spawn.
      const launch = recoveryLaunch ? buildLaunchRequest(recoveryLaunch) : buildLaunchRequest(launchParamsRef.current);
      const attached = await createSession(
        sessionId,
        launch.command,
        launch.args,
        cols,
        rows,
        (batch) => {
          if (generation !== pumpGeneration || disposed) { ackBatch(batch); return; }
          enqueueFrontendBatch(batch);
        },
        launch.cwd,
        launch.env,
        reattachOnly,
        {
          reason, restoreConfirmed, restoreReason: launch.restoreReason, attachment,
          stillOwned: () => generation === pumpGeneration && !disposed && !termDisposed,
          beforeAttachmentCommit: beforeAttachmentCommit && (() => {
            beforeAttachmentCommit();
            generation = pumpGeneration;
          }),
        },
      ).catch(error => { failTearoutSessionAttachment(sessionId, attachment, error); throw error; });
      if (generation !== pumpGeneration || disposed || termDisposed || !attachment.current() || !attached) return;
      if (launch.restoreReason) consumeCodexRestoreReason(sessionId);
      ownedChannelId = getSessionChannelId(sessionId, attached.context);
      if (ownedChannelId !== attached.channelId) return;
      firstSpawnRead = attached.context.existing_only === false && isContainerWritable();
      if (reason === "mount") streamHealth.attached();
      if (launch.env?.MYCMUX_HANDOFF?.trim()) consumeHandoffLaunchEnv(sessionId);
      frontendChannelReady = true;
      releaseOpenHold?.();
      attachedInThisMount = true;
      if (term) registerReadAuthority(term);
      markTearoutSessionAttached(sessionId, attached);
      // Sync the size the terminal has now, not the one captured before the attach: sending the
      // captured size undid a fit made during the attach, and an agent's TUI redraws its whole
      // screen on every resize, so a workspace switch looked garbled for seconds (R1, test machine
      // r1lag1204). A terminal never fitted to its pane has xterm's default size, which a live PTY
      // must not get (R1 review MINOR-5).
      const syncAttachedSize = (): void => {
        if (!term || termDisposed || !fittedTerminals.has(term)) return;
        cols = term.cols;
        rows = term.rows;
        if (cols <= 0 || rows <= 0) return;
        lastSentCols = cols;
        lastSentRows = rows;
        terminalSizeCache.set(sessionId, { cols, rows });
        sizeSendSerial += 1;
        void resizeSession(sessionId, cols, rows).catch((error) => {
          console.error("[XTermWrapper] Failed to sync backend size after attach:", error);
        });
      };
      // A cached terminal coming back holds its fits until the output it missed is written (R1
      // review MAJOR-1); its size goes out once, after that.
      const sizeWaitsForReplay = replayFitHold !== null;
      if (!sizeWaitsForReplay) syncAttachedSize();
      // createSession replaces the backend channel and resets visibility to
      // true. Force the actual CSS visibility back into the backend after the
      // attach, even when the local boolean was already false before it.
      frontendVisible = null;
      refreshFrontendVisible();
      terminalScrollbackResyncNeeded.add(sessionId);
      const sizeSendsBeforeReplay = sizeSendSerial;
      const replay = await syncDroppedBatchScrollbackIfNeeded();
      // A failed read leaves the hold to its retry or to the limit, so the retry still writes at the
      // old size; an attach that was overtaken leaves it to the newer one (R1 second review MINOR-2).
      // The refit sends nothing when the size did not change. Send it anyway, as the attach always
      // has, unless a size went out meanwhile or the one-row-shorter redraw is about to end on it.
      const sendAttachSizeIfNoneWentOut = (): void => {
        if (generation === pumpGeneration && !disposed && sizeSendSerial === sizeSendsBeforeReplay
          && !recoveryRedrawInFlight) {
          syncAttachedSize();
        }
      };
      if (sizeWaitsForReplay && replay !== "pending") {
        releaseReplayFitHold();
        sendAttachSizeIfNoneWentOut();
      } else if (sizeWaitsForReplay && generation === pumpGeneration && !disposed) {
        // The read failed: the retry or the limit releases the hold, and sends this then (R1 check
        // r4 R4-1-1). A read slower than the limit finds the hold already released. An attach that
        // was overtaken leaves it to the newer one.
        if (replayFitHold === null) sendAttachSizeIfNoneWentOut();
        else owedAttachSizeSend = sendAttachSizeIfNoneWentOut;
      }
      scheduleFrontendResync();
      if (recheckPrompt && frontendVisible && replay === "written") scheduleBackgroundScan();
      return replay;
    };

    const restartAgent = async (kind: string, id: string, fresh: boolean, confirmed = false): Promise<void> => {
      if (disposed || termDisposed || !term) return;
      const owner = containerRef.current?.parentElement ?? null;
      const confirmedFocus = confirmedResumeFocusReturnRef.current;
      const returnFocus = confirmedFocus?.restore ?? capturePaneFocusReturn(owner,
        containerRef.current?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea") ?? null);
      confirmedResumeFocusReturnRef.current = null;
      setResumeBusy(true);
      setResumeError(false);
      recoveryLaunch = buildAgentRecoveryLaunch(recoveryLaunch ?? launchParamsRef.current, kind, id, fresh);
      restoreConfirmed = confirmed;
      try {
        await attachFrontendChannel(term.cols, term.rows);
        if (disposed || termDisposed) return;
        sessionStarted = true;
        sessionExitPending = false;
        try {
          if (fresh) {
          usePaneMetadataStore.getState().clearAgentSessionId(sessionId);
          usePaneMetadataStore.getState().clearClaudeSessionId(sessionId);
          useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata(sessionId, null);
        }
        useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata(sessionId,
            recoveredSessionMarker(recoveryLaunch, kind as import("../../types").AgentSessionKind, id, fresh));
        } catch (error) {
          // A renderer subscriber cannot undo an already-created PTY/channel.
          console.warn("[XTermWrapper] Recovery marker observer failed:", error);
        }
        setResumeRecovery(null);
        setResumeConfirmation(null);
        returnFocus(confirmedFocus ? confirmedFocus.temporary : owner?.querySelector("[data-agent-resume-recovery]") ?? null);
      } catch (error) {
        handleResumeBlock(error);
        throw error;
      } finally {
        returnFocus.cancel();
        if (!disposed) setResumeBusy(false);
      }
    };
    const performResumeAction = (action: () => Promise<void>): void => {
      setResumeError(false);
      void action().then(() => {
        if (frontendChannelReady && !disposed) clearResumeRecovery();
      }).catch(error => {
        confirmedResumeFocusReturnRef.current?.restore.cancel();
        confirmedResumeFocusReturnRef.current = null;
        if (disposed) return;
        console.warn("[XTermWrapper] Agent recovery failed:", error);
        setResumeError(true);
      });
    };
    const handleResumeBlock = (error: unknown): boolean => {
      const conflict = parseAgentSessionAlreadyRunning(error);
      const choice = parseAgentRestoreChoice(error);
      if (!conflict && !choice) return false;
      clearResumeRecovery();
      setResumeError(false);
      setResumeConfirmation(null);
      if (conflict) {
        let peerOwnerVisible = false;
        let current = true;
        const ownerVisible = () => peerOwnerVisible || findAgentSessionOwner(useWorkspaceListStore.getState().workspaces, conflict.ownerSessionId) !== null;
        const refreshOwnerVisibility = async (): Promise<void> => {
          const location = await agentResumeOwnerLocation(conflict.ownerSessionId);
          if (disposed || !current) return;
          peerOwnerVisible = location !== null;
          setResumeRecovery(model => model?.type === "conflict" ? { ...model, hiddenOwner: !ownerVisible(), owner: location } : model);
        };
        void refreshOwnerVisibility().catch(error => console.warn("[resume] Owner window snapshot unavailable:", error));
        setResumeRecovery({ type: "conflict", hiddenOwner: !ownerVisible() });
        const controller = createAgentResumeRecovery(conflict, {
          ownerPresent: async () => (await getAgentConversationOwner(conflict.kind, conflict.agentSessionId)) === conflict.ownerSessionId,
          ownerVisible,
          ownerWorking: () => useSessionAttentionStore.getState().attentionBySession[conflict.ownerSessionId]?.uiState === "working"
            || usePaneMetadataStore.getState().metadata[conflict.ownerSessionId]?.agentStatus === "working",
          openOwner: () => { performResumeAction(() => openAgentResumeOwner(conflict.ownerSessionId)); },
          confirmStop: (working, hidden) => new Promise(resolve => {
            if (disposed) { resolve(false); return; }
            resumeConfirmationRef.current = resolve;
            const owner = containerRef.current?.parentElement ?? null;
            resumeFocusReturnRef.current?.cancel();
            resumeFocusReturnRef.current = captureTemporaryFocusReturn(owner,
              owner?.ownerDocument.activeElement instanceof HTMLElement ? owner.ownerDocument.activeElement : null,
              () => containerRef.current?.parentElement?.querySelector<HTMLElement>("[role='alertdialog']") ?? null);
            setResumeConfirmation({ working, hidden });
          }),
          stopOwner: killSession,
          resume: () => restartAgent(conflict.kind, conflict.agentSessionId, false),
          fresh: () => restartAgent(conflict.kind, crypto.randomUUID(), true),
          reopened: () => useToastStore.getState().pushToast(resumeRecoveryStrings.reopened, "info"),
        });
        const timer = window.setInterval(() => {
          if (!disposed) {
            setResumeRecovery(current => current?.type === "conflict" ? { ...current, hiddenOwner: !ownerVisible() } : current);
            void refreshOwnerVisibility().catch(error => console.warn("[resume] Owner window snapshot unavailable:", error));
            performResumeAction(controller.ownerEnded);
          }
        }, 2000);
        let exitUnlisten: (() => void) | null = null;
        void onPtyExit(conflict.ownerSessionId, () => performResumeAction(controller.ownerEnded)).then(unlisten => {
          if (current) exitUnlisten = unlisten; else unlisten();
        }).catch(error => console.warn("[XTermWrapper] Owner exit listener unavailable:", error));
        disposeResumeRecovery = () => {
          current = false;
          controller.dispose();
          window.clearInterval(timer);
          exitUnlisten?.();
        };
        resumeActionsRef.current = {
          openOwner: () => performResumeAction(controller.openOwner),
          takeover: () => performResumeAction(controller.takeover),
          fresh: () => performResumeAction(controller.fresh), original: () => {}, saved: () => {}, cancel: () => {},
        };
      } else if (choice) {
        setResumeRecovery({ type: "restore", choice });
        resumeActionsRef.current = {
          openOwner: () => {}, takeover: () => {}, cancel: () => {},
          fresh: () => performResumeAction(() => restartAgent(choice.kind, crypto.randomUUID(), true)),
          original: id => performResumeAction(() => restartAgent(choice.kind, id, false)),
          saved: () => performResumeAction(() => restartAgent(choice.kind, choice.agentSessionId, false, true)),
        };
      }
      return true;
    };

    const offerNewConversation = ({ pane, tab, kind }: NonNullable<ReturnType<typeof findUnnamedConversation>>): void => {
      askAgainRef.current = null;
      clearResumeRecovery();
      setResumeError(false);
      setResumeBusy(false);
      setResumeRecovery({ type: "missing" });
      resumeActionsRef.current = {
        openOwner: () => {}, takeover: () => {}, original: () => {}, saved: () => {},
        fresh: () => {
          recoveryLaunch = buildNewConversationLaunch(pane, tab, kind, { getAgent, getDefaultAgent });
          performResumeAction(() => restartAgent(kind, crypto.randomUUID(), true));
        },
        cancel: () => {
          setResumeRecovery(null);
          term?.writeln(`\r\n${resumeRecoveryStrings.declined}`);
          askAgainRef.current = () => offerNewConversation({ pane, tab, kind });
        },
      };
    };
    // Opening a stopped tab continues its conversation. Without its id, ask first:
    // the saved launch would start over, and may send the first request again.
    const attachOnOpen = async (cols: number, rows: number): Promise<boolean> => {
      const unnamed = findUnnamedConversation(useWorkspaceListStore.getState().workspaces, sessionId);
      try {
        // The PTY can exit between a liveness check and the attachment grant.
        await attachFrontendChannel(cols, rows, unnamed ? "reattach" : "mount");
        return true;
      } catch (error) {
        if (!unnamed || error !== "tearout_session_not_alive") throw error;
        if (!disposed && !termDisposed) offerNewConversation(unnamed);
        return false;
      }
    };

    const resyncPending = () => terminalScrollbackResyncNeeded.has(sessionId) || !!scrollbackSyncInFlight || needsWindowTailCheck();

    const reportStalledDisplay = (target: Terminal, reason: "channel" | "paint",
      stall?: "channel" | "write"): void => {
      const source = ptyReadGeneration(sessionId);
      const numbers = currentPtyRead(sessionId, source) ? streamHealth.diagnosticProgress(source) : {};
      reportTerminalDiagnostic("progress", "stall", sessionId, target, {
        ...numbers, observed_at_ms: Date.now(), resync_failures: scrollbackRetry.failureCount,
        resync_pending: Number(resyncPending()), suppressed_ms: terminalHealthMonitor.suppressedMs,
      }, { reason, stall, actual: actualTerminalRenderer(target) });
    };

    // A ring read and its real parser callback can finish in either order.
    function finishChannelRecovery(): void {
      const recovery = channelRecovery;
      if (!recovery || disposed || termDisposed || !term || sessionExitPending || recovery.generation !== pumpGeneration
        || !frontendChannelReady || ownedChannelId === undefined || getSessionChannelId(sessionId) !== ownedChannelId) return;
      if (!recovery.synchronized || !currentPtyRead(sessionId, recovery.synchronized) || resyncPending()) return;
      const parsed = streamHealth.parsedEnd(recovery.synchronized);
      const idle = recovery.target === recovery.from && unconfirmedEnd === undefined && parsed === undefined;
      if (!idle && (parsed === undefined || parsed <= recovery.from || parsed < recovery.target)) return;
      channelRecovery = undefined;
      if (idle) streamHealth.attached();
      reportTerminalDiagnostic("recovery", "end", sessionId, term,
        { attempt: recovery.attempt, reused: 1, no_new_output: Number(idle) }, { reason: "channel" });
    }

    // A new admission can still be refused while the previous replay is pending.
    let pendingChannelAttempt: number | undefined;
    const closeChannelAttempt = (attempt: number, event: "aborted" | "failed", delay?: number): void => {
      if (pendingChannelAttempt === attempt) pendingChannelAttempt = undefined;
      else if (channelRecovery?.attempt === attempt) channelRecovery = undefined;
      else return;
      if (term) reportTerminalDiagnostic("recovery", event, sessionId, term, {
        attempt, reused: 1, ...(delay === undefined ? {} : { suppressed_ms: delay }),
      }, { reason: "channel" });
    };
    const abortChannelRecovery = (): void => {
      if (pendingChannelAttempt !== undefined) closeChannelAttempt(pendingChannelAttempt, "aborted");
      if (channelRecovery) closeChannelAttempt(channelRecovery.attempt, "aborted");
    };

    const recoverFrontendStream = (reason: "channel-stall" | "write-stall"): Promise<void> => {
      if (recoveryInFlight) return recoveryInFlight;
      if (disposed || termDisposed || sessionExitPending || !term || !isContainerWritable()) return Promise.resolve();
      clickRevision++;
      const attempt = ++channelAttempts;
      pendingChannelAttempt = attempt;
      reportStalledDisplay(term, "channel", reason === "write-stall" || unconfirmedEnd !== undefined ? "write" : "channel");
      reportTerminalDiagnostic("recovery", "start", sessionId, term, { attempt, reused: 1 }, { reason: "channel" });
      let recoveryGeneration: number | undefined;
      const request = attachFrontendChannel(term.cols, term.rows, reason, () => {
        if (pendingChannelAttempt !== attempt) return;
        pendingChannelAttempt = undefined;
        recoveryGeneration = ++pumpGeneration;
        lastSynchronizedScrollbackEnd = Math.max(lastSynchronizedScrollbackEnd, unconfirmedEnd ?? 0);
        const target = Math.max(lastSynchronizedScrollbackEnd, streamHealth.receivedEnd ?? 0, channelRecovery?.target ?? 0);
        if (channelRecovery) closeChannelAttempt(channelRecovery.attempt, "aborted");
        channelRecovery = { attempt, generation: recoveryGeneration, from: lastSynchronizedScrollbackEnd, target };
        frontendChannelReady = false;
        writingBatch = false;
        scrollbackSyncInFlight = null;
        recoveryRedrawInFlight = null;
        clearPendingDrainTimer();
        if (currentPendingBatch) ackPendingBatch(currentPendingBatch);
        currentPendingBatch = null;
        for (const pending of pendingBatches.drain()) ackPendingBatch(pending);
        scrollbackRetry.reset();
        terminalScrollbackResyncNeeded.add(sessionId);
      }).then(replay => {
        if (!replay || disposed || termDisposed || pumpGeneration !== recoveryGeneration
          || !frontendChannelReady || ownedChannelId === undefined || getSessionChannelId(sessionId) !== ownedChannelId) {
          closeChannelAttempt(attempt, "aborted");
        } else if (replay === "written") finishChannelRecovery();
      }, error => {
        if (error === "terminal_reconnect_session_ended" && !disposed && !termDisposed) {
          // The PTY can disappear before the exit event reaches this document.
          sessionExitPending = true;
          abortChannelRecovery();
          if (sessionStarted) reportSessionExit();
        }
        const suppression = terminalReconnectSuppression(error);
        if (suppression) channelAttempts--;
        closeChannelAttempt(attempt, suppression ? "aborted" : "failed", suppression?.delayMs);
        throw error;
      }).finally(() => {
        if (recoveryInFlight === request) recoveryInFlight = null;
      });
      recoveryInFlight = request;
      return request;
    };

    const paintSurfaceExposed = (): boolean => !conversationCoveredRef.current && !container.hasAttribute("data-terminal-pane-hidden");
    const paintSurfaceVisible = (): boolean => paintSurfaceExposed() && isContainerWritable();
    const stopManualRepaint = registerManualDisplayRepaint(sessionId, () => {
      invalidateContainerVisibilityMemo();
      const observation = usePaneMetadataStore.getState().volatileMetadata[sessionId];
      const observedStopped = observation?.ptyAlive === false && observation.liveAgentObservationKnown !== false;
      if (!term || liveTerms.get(sessionId) !== term || disposed || termDisposed || !attachedInThisMount
        || sessionExitPending || observedStopped || ptyExitConfirmed(sessionId, ptyReadGeneration(sessionId).epoch)
        || !paintSurfaceVisible()) return;
      const target = term;
      return { term: target, repaint: () => repaintTerminalDisplay(sessionId, target) };
    });

    const repairPaint = (): void => {
      if (!term || disposed || termDisposed || !paintSurfaceVisible()) return;
      const target = term;
      const { state, attempt } = admitPaintRepair(sessionId);
      const report = (event: "start" | "end" | "aborted" | "failed") =>
        reportTerminalDiagnostic("recovery", event, sessionId, target, { attempt, reused: 1 }, { reason: "paint", actual: actualTerminalRenderer(target) });
      if (state !== "admitted") {
        if (state === "exhausted") report("aborted");
        return;
      }
      reportStalledDisplay(target, "paint");
      report("start");
      const before = streamHealth.renderCount;
      try { repaintTerminalDisplay(sessionId, target); }
      catch {
        report("failed");
        return;
      }
      const timer = setTimeout(() => {
        cancelPaintCheck = undefined;
        const domPainted = lastDomRender > before;
        if (disposed || termDisposed || target !== term || !paintSurfaceVisible()
          || (!domPainted && actualTerminalRenderer(target) !== "dom")) report("aborted");
        else report(domPainted ? "end" : "failed");
      }, 2000);
      cancelPaintCheck = () => { clearTimeout(timer); cancelPaintCheck = undefined; report("aborted"); };
    };

    stopStreamHealth = terminalHealthMonitor.watch({
      sessionId, health: streamHealth, recover: recoverFrontendStream,
      resync: () => {
        if (!canWritePendingBatches() || !resyncPending()) return;
        if (scrollbackSyncInFlight) return "retrying";
        if (!scrollbackRetry.failureCount) return;
        if (scrollbackRetry.delay() !== null) return "retrying";
        if (!hasReadScrollback || Math.max(streamHealth.receivedEnd ?? 0, channelRecovery?.target ?? 0) > lastSynchronizedScrollbackEnd) return "missed";
      },
      paint: { sized: () => Boolean(paintSurfaceExposed() && term && term.cols > 0 && term.rows > 0), repair: repairPaint },
      visible: () => {
        invalidateContainerVisibilityMemo();
        const visible = !disposed && !termDisposed && !replayActive && Boolean(term) && paintSurfaceVisible();
        if (!visible) resetPaintVisibility();
        return visible;
      },
    });

    const registerScanListener = (currentTerm: Terminal): void => {
      writeParsedDisposable?.dispose();
      writeParsedDisposable = currentTerm.onWriteParsed(() => {
        if (disposed) return;
        recordWriteParsed(sessionId);
        scheduleBackgroundScan();
      });
    };

    // Tauri's unlisten throws (reading 'handlerId' of undefined) when the
    // listener is already gone, and its rejection reaches the app as an error
    // toast. Docking a detached pane back by drag reached that state: the
    // desired end — no listener — is the same either way, so drop the handle
    // first and let a late unregister be a no-op.
    const releaseExitListener = (unlisten: (() => void) | null): void => {
      if (!unlisten) return;
      try {
        const result = unlisten() as unknown;
        if (result && typeof (result as Promise<void>).catch === "function") {
          void (result as Promise<void>).catch((error) => {
            if (import.meta.env.DEV) console.debug(`[mycmux-diag xterm:${sessionId}] exit unlisten ignored`, error);
          });
        }
      } catch (error) {
        if (import.meta.env.DEV) console.debug(`[mycmux-diag xterm:${sessionId}] exit unlisten ignored`, error);
      }
    };

    const registerExitListener = async (): Promise<void> => {
      const nextUnlisten = await onPtyExit(sessionId, () => {
        if (disposed || termDisposed) return;
        sessionExitPending = true;
        abortChannelRecovery();
        if (sessionStarted) reportSessionExit();
      });
      if (disposed) {
        releaseExitListener(nextUnlisten);
        return;
      }
      const previous = unlistenExit;
      unlistenExit = nextUnlisten;
      releaseExitListener(previous);
    };

    const registerInputListeners = (currentTerm: Terminal): void => {
      dataDisposable?.dispose();
      binaryDisposable?.dispose();
      titleDisposable?.dispose();
      removeClickForwarding?.();

      const withAcceptedInput = (inputData: string, accept: () => void): void => {
        if (!inputData || conversationCoveredRef.current) return;
        if (focusController.deferHoverFocusReport(sessionId, inputData, accept)) return;
        if (shouldAcceptTerminalInput(sessionId)) accept();
      };

      // The pane's pointerup capture can select it before the grid sees the
      // release. Require an already selected pane at both ends of the gesture.
      let lastChannelRevision: number | null = null;
      const currentClickRevision = (): number | null => {
        if (!isActiveTerminalInputTarget(sessionId) || isImeComposing || !paintSurfaceExposed()
          || currentTerm.element?.querySelector(".composition-view.active")
          || repaintHold.depth > 0 || recoveryScreenOwners > 0 || recoveryInFlight
          || !sessionStarted || sessionExitPending || ptyExitConfirmed(sessionId, ptyReadGeneration(sessionId).epoch)
          || ownedChannelId === undefined || getSessionChannelId(sessionId) !== ownedChannelId
          || liveTerms.get(sessionId) !== currentTerm) return null;
        const channelRevision = getSessionClickRevision(sessionId);
        if (channelRevision === null) return null;
        if (lastChannelRevision !== channelRevision) {
          lastChannelRevision = channelRevision;
          clickRevision++;
        }
        if (windowRevision !== synchronizedWindowRevision) {
          if (!writingBatch && !pendingBatches.length && !scrollbackSyncInFlight && !terminalScrollbackResyncNeeded.has(sessionId)) {
            terminalScrollbackResyncNeeded.add(sessionId);
            scheduleFrontendResync();
          }
          return null;
        }
        if (!isTerminalParsingCurrentOutput(sessionId) && !(verifiedClickGeneration
          && isReattachedClickBufferCurrent(sessionId, currentTerm, verifiedClickGeneration))) return null;
        return clickRevision;
      };
      removeClickForwarding = attachTerminalClick(currentTerm, sessionId, currentClickRevision, (report) => {
        // A mouse report must not be recorded as a keystroke or part of the prompt.
        withAcceptedInput(report, () => chunkedWrite(sessionId, report));
      });

      const answersClaudeQuestion = (data: string): boolean => {
        const seat = currentSeat();
        if (seat?.ask?.blocking === false || (!seat?.ask && claudeQuestionOutput === null)) return false;
        const cli = currentCli();
        if (cli !== "claude" && cli !== "claude-codex") return false;
        const current = isTerminalParsingCurrentOutput(sessionId);
        if ((!seat || seat.ask) && claudeQuestionOutput !== null
          && (current ? claudeQuestionOutput === getTerminalWriteCounter(sessionId) : data === "\r")) return true;

        // A choice or typed answer redraws the dialog between scheduled scans.
        // Check the visible rows; the editor can return before the seat changes.
        const arrow = /^\x1b(?:\[|O)[ABCD]$/.test(data);
        if (frontendVisible === false || (!seat && !current && !arrow)) return false;
        const { cols, scanLines, wrapped, selectedChoice } = readPromptRows(currentTerm, true);
        if (hasPromptComposer(scanLines)) {
          claudeQuestionOutput = null;
          return false;
        }
        // The screen can lead the seat. A finished reply by itself is not a dialog.
        if (seat && !seat.ask) {
          if (selectedChoice) return true;
          if (isTurnOver(seat)) return false;
        }
        // Enter can land halfway through a redraw, before the editor is restored.
        if (data === "\r" && claudeQuestionOutput !== null) return true;
        // A scan between keys can see just the options, without the question title or footer.
        if (seat?.ask?.blocking && (arrow || data === "\r") && (claudeQuestionOutput !== null || selectedChoice)) return true;
        return (seat?.ask?.blocking && claudeAsks(scanLines)) || scanForApproval(scanLines, cols, wrapped) > 0
          || scanAskQuestion(scanLines) !== null;
      };

      dataDisposable = currentTerm.onData((data) => {
        if (isReplayReport(currentTerm, data)) return;
        if (isLiveTerminalReply(currentTerm, data)) {
          withAcceptedInput(data, () => enqueueSessionWrite(sessionId, { terminalReply: data }));
          return;
        }
        const { data: inputData, hasNonWheelInput } = filterWheelFocusInputSequences(
          sessionId,
          filterTerminalMouseInputSequences(data),
        );
        withAcceptedInput(inputData, () => {
          if (hasNonWheelInput) {
            // Live terminal replies also reach onData, even outside replay.
            if (stripVtSequences(inputData)) noteTypedInput();
            recordPerf("terminal.input.accepted", sessionId);
            awaitingInputPaint = true;
            clearActiveTerminalNotification(sessionId);
            focusTerminalIfNeeded(currentTerm, sessionId);
          }
          const answering = answersClaudeQuestion(inputData);
          if (!answering) {
            noteTurnInput(sessionId, inputData, lastSynchronizedScrollbackEnd);
            observeSessionInput(sessionId, inputData);
          }
          chunkedWrite(sessionId, inputData, answering);
          if (hasNonWheelInput) {
            try {
              window.dispatchEvent(
                new CustomEvent("mycmux:keystroke", { detail: { sessionId, data: inputData } }),
              );
            } catch {
              // Ignore dispatch failures; the input-probe event is non-critical.
            }
          }
        });
      });

      binaryDisposable = currentTerm.onBinary((data) => {
        const { data: inputData, hasNonWheelInput } = filterWheelFocusInputSequences(
          sessionId,
          filterTerminalMouseInputSequences(data),
        );
        if (!inputData || conversationCoveredRef.current) return;
        if (!shouldAcceptTerminalInput(sessionId)) return;
        if (hasNonWheelInput) {
          if (stripVtSequences(inputData)) noteTypedInput();
          clearActiveTerminalNotification(sessionId);
          focusTerminalIfNeeded(currentTerm, sessionId);
        }
        noteTurnInput(sessionId, inputData, lastSynchronizedScrollbackEnd);
        enqueueSessionWrite(sessionId, inputData);
      });

      titleDisposable = currentTerm.onTitleChange((title) => {
        if (termDisposed || !title) return;
        usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { processTitle: title });
      });
    };

    const cacheCurrentTerminal = (): void => {
      const currentSearchAddon = searchAddonRef.current;
      if (term && term.element && fitAddon && currentSearchAddon) {
        // Parsed buffer and renderer share a bounded lifetime. Moving back
        // to this terminal reuses its context instead of allocating another.
        cancelWebglRetry(term);
        term.attachCustomKeyEventHandler(acceptParkedTerminalKey);
        const element = term.element;
        if (element.parentNode === container) {
          container.removeChild(element);
        }
        // Route through cacheOrDisposeOnUnmount so an active-tab close (which
        // evicted the cache slot while this Terminal was still mounted) disposes
        // the Terminal instead of leaking it into termCache forever (FE-N1).
        const outcome = cacheOrDisposeOnUnmount(sessionId, {
          term,
          fitAddon,
          searchAddon: currentSearchAddon,
          xtermElement: element,
          unlistenExit: null,
          // The cached Terminal keeps its accepted write queue even while detached.
          scrollbackEnd: Math.max(lastSynchronizedScrollbackEnd, unconfirmedEnd ?? 0),
          parsedClickEnd: !writingBatch && !scrollbackSyncInFlight && !replayActive && !currentPendingBatch
            && !pendingBatches.length && !terminalScrollbackResyncNeeded.has(sessionId)
            && hasParsedClickBuffer(term, ptyReadGeneration(sessionId)) ? lastSynchronizedScrollbackEnd : undefined,
          disposeRenderer: disposeTerminalRenderer.bind(null, sessionId, term),
        });
        if (outcome === "disposed") {
          termDisposed = true;
        }
        return;
      }
      if (term) {
        termDisposed = true;
        disposeTerminalRenderer(sessionId, term);
        cancelTerminalBufferWrites(term); term.dispose();
      }
    };

    const registerArtifactLinks = (currentTerm: Terminal): void => {
      artifactLinkProviderDisposable?.dispose();
      artifactLinkProviderDisposable = registerArtifactLinkProvider(currentTerm, sessionId, (uri, event) => {
        if (onArtifactLinkClick) {
          onArtifactLinkClick(uri, { x: event.clientX, y: event.clientY });
        } else if (onUrlClick) {
          onUrlClick(uri);
        } else {
          openPathWithDefaultApp(uri).catch(err => console.error("Failed to open local artifact:", err));
        }
      }, () => usePaneMetadataStore.getState().metadata[sessionId]?.cwd ?? launchParamsRef.current.cwd);
    };

    const cleanup = (): void => {
      openFocus?.cancel();
      releaseOpenHold?.();
      if (progressViewportRef.current === readProgressViewport) progressViewportRef.current = null;
      clearResumeRecovery();
      resumeActionsRef.current = { openOwner: () => {}, takeover: () => {}, fresh: () => {}, original: () => {}, saved: () => {}, cancel: () => {} };
      askAgainRef.current = null;
      stopManualRepaint();
      stopPaintReadChanges();
      stopPaintDashboardChanges();
      resetPaintVisibilityRef.current = null;
      coverChangedRef.current = null;
      cancelPaintCheck?.();
      abortChannelRecovery();
      stopStreamHealth?.();
      stopStreamHealth = null;
      pumpGeneration += 1;
      colorAdapterRef.current.reset();
      invalidateContainerVisibilityMemo();
      clearResizeTimer();
      clearRefreshTimers();
      clearPendingDrainTimer();
      // Release before the Terminal is cached: an element parked at opacity 0
      // would come back invisible on the next attach.
      clearResizeHoldWatchers();
      releaseResizeHold?.();
      releaseResizeHold = null;
      if (recoveryRedrawTimer) {
        clearTimeout(recoveryRedrawTimer);
        recoveryRedrawTimer = null;
      }
      recoveryRedrawDelayResolve?.();
      recoveryRedrawDelayResolve = null;
      if (replayFitHold !== null) {
        clearTimeout(replayFitHold);
        replayFitHold = null;
      }
      clearScanTimers();
      stopWaitingForSeat?.();
      if (outputActivityTimer) {
        clearTimeout(outputActivityTimer);
        outputActivityTimer = null;
      }
      setOutputActive(false);
      stopVisibilityObserver();
      frontendChannelReady = false;
      setFrontendVisibleIfChanged(false);
      resizeObserver?.disconnect();
      resizeObserver = null;
      disposed = true;
      stopQueueDiagnostics();
      writeParsedDisposable?.dispose();
      writeParsedDisposable = null;
      renderDisposable?.dispose();
      renderDisposable = null;
      turnChipFirstRenderDisposable?.dispose();
      turnChipFirstRenderDisposable = null;
      scrollDisposable?.dispose();
      scrollDisposable = null;
      dataDisposable?.dispose();
      dataDisposable = null;
      binaryDisposable?.dispose();
      binaryDisposable = null;
      titleDisposable?.dispose();
      titleDisposable = null;
      artifactLinkProviderDisposable?.dispose();
      artifactLinkProviderDisposable = null;
      removeCompositionGuard?.();
      removeCompositionGuard = null;
      removePaintFocusListeners?.();
      removePaintFocusListeners = null;
      removeFocusSync?.();
      removeFocusSync = null;
      removeWheelFocusGuard?.();
      removeWheelFocusGuard = null;
      removeWheelScrollGuard?.();
      removeWheelScrollGuard = null;
      removeClickForwarding?.();
      removeClickForwarding = null;
      removePtyReplayTarget?.();
      removePtyReplayTarget = null;
      disposeSelectionCopyListener(term);
      const exitListener = unlistenExit;
      unlistenExit = null;
      releaseExitListener(exitListener);
      cacheCurrentTerminal();
      if (term && liveTerms.get(sessionId) === term) {
        liveTerms.delete(sessionId);
        useTerminalObservationStore.getState().markUnobserved(sessionId);
      }
      recordXtermUnmounted(sessionId);
      if (pendingBatches.length > 0) {
        const carry = pendingBatches.drain();
        if (termDisposed) {
          for (const pending of carry) {
            ackPendingBatch(pending);
          }
        } else {
          stashDeferredTerminalBatches(sessionId, carry, (pending) => {
            ackPendingBatch(pending);
          });
        }
      }
      if (currentPendingBatch) ackPendingBatch(currentPendingBatch);
      ackCoalescer.flushAndDispose();
      if (sessionStarted && !termDisposed && !terminalRawTailBySession.has(sessionId)) {
        replaceTerminalRawTail(sessionId, new Uint8Array());
      }
      searchAddonRef.current = null;
      termRef.current = null;
      fitAddonRef.current = null;
      syncResizeRef.current = () => {};
    };

    const attachCachedTerminal = (cached: CachedTerm): void => {
      releaseExitListener(cached.unlistenExit ?? null);
      termCache.delete(sessionId);
      container.appendChild(cached.xtermElement);
      // Defence in depth: a repaint hold belongs to the mount that took it, so
      // one left outstanding by the previous mount must never make this pane
      // come back invisible.
      cached.xtermElement.style.opacity = "";
      registerRenderListener(cached.term);
      invalidateContainerVisibilityMemo();
      term = cached.term;
      fitAddon = cached.fitAddon;
      recheckPrompt = usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus === "waiting";
      sessionStarted = true;
      // The PTY kept this terminal's size while it was cached, and the output it missed was laid out
      // for that size. The fits below wait until the attach has written that output (R1 review MAJOR-1).
      if (fittedTerminals.has(cached.term)) holdFitUntilReplayed();
      if (sessionExitPending) reportSessionExit();
      liveTerms.set(sessionId, cached.term);
      registerReadAuthority(cached.term);
      useTerminalObservationStore.getState().markObserved(sessionId);
      recordXtermMounted(sessionId);
      applyTerminalRenderer(sessionId, cached.term, resolveEffectiveTerminalRendererFromStores());
      termRef.current = cached.term;
      fitAddonRef.current = cached.fitAddon;
      searchAddonRef.current = cached.searchAddon;
      lastSynchronizedScrollbackEnd = cached.scrollbackEnd ?? 0;
      // Same resolver as the live-update effect and cold init, read fresh:
      // a reattach can land after the wallpaper or the solid toggle moved.
      const attachAppearance = readLiveTerminalAppearance();
      cached.term.options.theme = resolveTerminalTheme(
        useThemeStore.getState().theme.terminal,
        attachAppearance.terminalOpacity,
        attachAppearance.mediaActive,
        useCompositionStore.getState().terminalBackdrop,
      );
      resetTerminalScreenColors(cached.term);
      cached.term.options.minimumContrastRatio = attachAppearance.minimumContrastRatio;
      cached.term.options.fontSize = storeFontSize;
      cached.term.options.fontFamily = storeFontFamily;
      cached.term.options.lineHeight = storeLineHeight;
      cached.term.options.cursorBlink = useUiStore.getState().activePaneId === sessionId;
      recordCursorBlink(sessionId, cached.term.options.cursorBlink === true);
      cached.term.options.altClickMovesCursor = false;
      registerScrollListener(cached.term);
      registerCompositionGuard(cached.term, cached.fitAddon);
      registerPaintFocusListeners(cached.term);
      registerSelectionCopyListener(cached.term, sessionId, cached.searchAddon);
      removeWheelScrollGuard = attachTerminalWheelScroll(wheelScrollContainer, cached.term, sessionId, forceWheelMouseReport, historyAdmission);
      removeWheelFocusGuard = registerTerminalWheelFocusGuard(cached.term, sessionId);
      removeFocusSync = registerTerminalFocusSync(cached.term, sessionId, isEligibleFocusTarget, conversationFocusTarget);
      attachTerminalKeyHandler(cached.term);
      registerInputListeners(cached.term);
      registerScanListener(cached.term);
      registerArtifactLinks(cached.term);
      void registerExitListener();
      setTimeout(() => {
        if (disposed || termDisposed) return;
        // The refit re-pins a pane that was following the live end; one the
        // reader had scrolled up in keeps its place, including across a tab or
        // workspace switch.
        fitAndSyncResize(cached.term, cached.fitAddon, true);
        scheduleFrontendResync();
        refreshTurnChipRef.current();
      }, 30);
      registerResizeObserver(cached.term, cached.fitAddon);
      startVisibilityObserver();
      scheduleFrontendResync();
    };

    const cached = termCache.get(sessionId);
    if (cached) {
      if (import.meta.env.DEV) {
        console.log(`[mycmux-diag xterm:${sessionId}] cache_hit`);
      }
      attachCachedTerminal(cached);
      void attachOnOpen(cached.term.cols, cached.term.rows).catch((err) => {
        if (err instanceof SessionClosedError || disposed || termDisposed) return;
        if (handleResumeBlock(err)) return;
        console.error("[XTermWrapper] Failed to reattach session:", err);
        useToastStore.getState().pushToast(cliAccountLaunchErrorMessage(err) ?? "Terminal reattach failed", "error");
      });
      return cleanup;
    }
    if (import.meta.env.DEV) {
      console.log(`[mycmux-diag xterm:${sessionId}] cache_miss`);
    }

    async function init(): Promise<void> {
      if (disposed) return;
      let sessionAlive = true;
      let persistedScrollback = false;
      try {
        sessionAlive = await isSessionAlive(sessionId);
        if (!sessionAlive) {
          persistedScrollback = await hasPersistedScrollback(sessionId);
        }
      } catch {
        persistedScrollback = false;
      }
      // A tab can close or leave the mounted LRU while these IPC reads wait.
      // Do not allocate a terminal after its only cleanup has already run.
      if (disposed) return;
      const restorePolicy = resolveScrollbackRestorePolicy({
        isSessionAlive: sessionAlive,
        hasPersistedScrollback: persistedScrollback,
        isAgentTab: hasTurnTranscript,
        initialReplay,
      });
      coldPersistedRestore = restorePolicy.usePersistedScrollback;
      if (!restorePolicy.usePersistedScrollback) {
        // Persist snapshots are bottom-relative to the raw ring. The 160-line
        // fallback and a fresh PTY cannot place them, so drop the seed rather
        // than reanchor against the wrong buffer later.
        seedTurnMarkSnapshots(sessionId, []);
      }
      const cfg = cachedConfig;
      // Everything above this line awaited IPC. Re-resolve from the live stores
      // rather than from the values this effect closed over at mount, or a
      // wallpaper that finished downloading (or a solid/glass toggle) during
      // the wait would be baked out of the terminal being created.
      const liveThemeState = useThemeStore.getState();
      const initAppearance = readLiveTerminalAppearance();
      const initTheme = resolveTerminalTheme(
        theme ?? liveThemeState.theme.terminal,
        initAppearance.terminalOpacity,
        initAppearance.mediaActive,
        useCompositionStore.getState().terminalBackdrop,
      );
      const liveFont = readLiveTerminalFont();

      const windowsBuildNumber = cfg?.windowsBuildNumber ?? undefined;

      term = new Terminal(buildTerminalOptions({
        cursorBlink: useUiStore.getState().activePaneId === sessionId,
        fontSize: fontSize ?? liveFont.fontSize,
        fontFamily: fontFamily ?? liveFont.fontFamily,
        lineHeight: liveFont.lineHeight,
        theme: initTheme,
        minimumContrastRatio: initAppearance.minimumContrastRatio,
        windowsBuildNumber,
      }));
      trackTerminalScreenState(term, () => term!.options.theme, sessionId);
      const sgrLightRewriter = new SgrLightRewriter();
      sgrLightRewriters.set(term, sgrLightRewriter);
      term.loadAddon({
        activate() {},
        dispose() { sgrLightRewriter.reset(); },
      });
      termRef.current = term;

      fitAddon = new FitAddon();
      fitAddonRef.current = fitAddon;
      const searchAddon = new SearchAddon();
      searchAddonRef.current = searchAddon;
      const unicode11Addon = new Unicode11Addon();

      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(unicode11Addon);
      term.unicode.activeVersion = "11";
      term.loadAddon(new WebLinksAddon((_e, uri) => {
        if (onUrlClick) {
          onUrlClick(uri);
        } else {
          open(uri).catch(err => console.error("Failed to open URL:", err));
        }
      }, { urlRegex: HTTP_LINK_REGEX }));
      registerArtifactLinks(term);

      registerRenderListener(term);
      term.open(container!);
      // A restored screen can paint before its input channel exists.
      if (openFocus) releaseOpenHold = repaintHold.acquire(term.element ?? null);
      registerCompositionGuard(term, fitAddon);
      recordPerf("xterm.mount.opened", sessionId);
      refreshTurnChipAfterFirstRender(term);
      invalidateContainerVisibilityMemo();
      liveTerms.set(sessionId, term);
      registerReadAuthority(term);
      useTerminalObservationStore.getState().markObserved(sessionId);
      recordXtermMounted(sessionId);
      recordCursorBlink(sessionId, term.options.cursorBlink === true);
      applyTerminalRenderer(sessionId, term, resolveEffectiveTerminalRendererFromStores());
      if (restorePolicy.initialReplay && restorePolicy.initialReplay.length > 0) {
        recordPerf("xterm.replay.enter", sessionId);
        const replayText = restorePolicy.initialReplay.join("\r\n");
        const displayReplay = replayText;
        const replayBytes = new Blob([displayReplay]).size;
        diagStats.replays += 1;
        diagStats.replayLines += restorePolicy.initialReplay.length;
        if (import.meta.env.DEV) {
          console.log(
            `[mycmux-diag xterm:${sessionId}] initial_replay lines=${restorePolicy.initialReplay.length} bytes=${replayBytes} source=initialReplay`,
          );
        }
        const replayTerm = term;
        const replayReadGeneration = ptyReadGeneration(sessionId);
        await new Promise<void>((resolve) => {
          const output = `${stripTerminalMouseModeControlSequences(displayReplay)}\r\n`;
          const measuredBytes = terminalWriteByteLength(output);
          const writeMeasurement = recordTerminalWriteStart(sessionId, measuredBytes);
          const colorAdaptEnabled = shouldAdaptLightColorsForPane(
            launchParamsRef.current.command,
            processTitleRef.current,
            colorAdaptCommandsRef.current,
            { sessionId, launchTarget: launchParamsRef.current.launchEnv?.MYCMUX_LAUNCH_TARGET },
          );
          const adaptedOutput = colorAdapterRef.current.transform(output, colorAdaptEnabled);
          const rewrittenOutput = sgrLightRewriter.transform(adaptedOutput, isLightThemeRef.current);
          const completeParse = beginTerminalBufferWrite(sessionId, replayTerm, replayReadGeneration);
          try {
            replayTerm.write(rewrittenOutput, () => {
              if (completeParse(true)) markTerminalBufferReady(replayTerm, replayReadGeneration);
              recordTerminalWriteCallback(writeMeasurement);
              resolve();
            });
          } catch (error) {
            completeParse(false);
            throw error;
          }
        });
        recordPerf("xterm.replay.done", sessionId);
        bumpTerminalWriteCounter(sessionId);
        scheduleFullRefresh(replayTerm, [0, 48, 160]);
        if (disposed || termDisposed || !term) return;
        terminalInitialReplayMarkers.get(sessionId)?.dispose();
        const replayMarker = replayTerm.registerMarker(0);
        if (replayMarker) {
          terminalInitialReplayMarkers.set(sessionId, replayMarker);
        }
        noteRestoreBoundaryTurn(sessionId);
        void restoreTurnMarksFromTranscript(sessionId);
      }
      registerScrollListener(term);
      registerPaintFocusListeners(term);
      registerSelectionCopyListener(term, sessionId, searchAddon);
      removeWheelScrollGuard = attachTerminalWheelScroll(wheelScrollContainer, term, sessionId, forceWheelMouseReport, historyAdmission);
      removeWheelFocusGuard = registerTerminalWheelFocusGuard(term, sessionId);
      removeFocusSync = registerTerminalFocusSync(term, sessionId, isEligibleFocusTarget, conversationFocusTarget);
      attachTerminalKeyHandler(term);

      // OSC 9988: mycmux HTML sidetab. Payload = file URL or absolute path.
      // The TerminalPane listener consumes "mycmux:html-out" and opens/reloads
      // a browser tab in the same pane. Returning true suppresses xterm display.
      term.parser.registerOscHandler(9988, (payload) => {
        try {
          window.dispatchEvent(
            new CustomEvent("mycmux:html-out", {
              detail: { paneSessionId: sessionId, payload },
            }),
          );
        } catch {
          // non-critical
        }
        return true;
      });

      registerInputListeners(term);

      registerScanListener(term);
      await registerExitListener();

      if (disposed || !term || !fitAddon) {
        return;
      }

      fitAndSyncResize(term, fitAddon, true);
      const cols = term.cols;
      const rows = term.rows;
      if (fittedTerminals.has(term)) {
        lastSentCols = cols;
        lastSentRows = rows;
        terminalSizeCache.set(sessionId, { cols, rows });
      } else {
        // A hidden pane could not be measured, and the PTY's size is not known here: the first fit
        // sends whatever it finds (R1 review MINOR-5).
        lastSentCols = -1;
        lastSentRows = -1;
      }

      try {
        registerResizeObserver(term, fitAddon);
        startVisibilityObserver();
        const opened = await attachOnOpen(cols, rows);
        if (disposed || termDisposed) return;
        if (opened) {
          sessionStarted = true;
          if (sessionExitPending) reportSessionExit();
          startupSettleTimeout = setTimeout(() => {
            settleStartupSession();
          }, 250);
        } else {
          settleStartupSession();
        }
      } catch (err) {
        settleStartupSession();
        if (err instanceof SessionClosedError || disposed || termDisposed) return;
        if (!handleResumeBlock(err)) {
          console.error("[XTermWrapper] Failed to create session:", err);
          const message = err === "grok_record_not_found" ? conversationRecordProblems.not_found
            : err === "grok_record_ambiguous" ? conversationRecordProblems.ambiguous
            : cliAccountLaunchErrorMessage(err) ?? `Failed to start: ${err}`;
          term.writeln(`\r\n\x1b[31m${message}\x1b[0m`);
        }
      }

      if (!cfg && !fontSize && !fontFamily) {
        ensureConfigLoaded().then(() => {
          if (disposed || termDisposed || !term || !cachedConfig) return;
          Object.assign(term.options, readLiveTerminalFont());
          if (fitAddon) {
            fitAndSyncResize(term, fitAddon, true);
          }
        });
      }
    }

    void init().finally(() => {
      if (!attachedInThisMount) openFocus?.cancel();
      releaseOpenHold?.();
    });

    return cleanup;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    if (!progressDiagnosticsEnabled) return;
    return terminalProgressDiagnostics.watch(sessionId, () => progressViewportRef.current?.() ?? null);
  }, [sessionId, progressDiagnosticsEnabled]);

  const searchDecorations = useMemo(() => {
    const match = storeTheme.terminal.selectionBackground;
    const active = storeTheme.chrome.accent;
    return {
      matchBackground: match,
      matchBorder: active,
      matchOverviewRuler: active,
      activeMatchBackground: active,
      activeMatchBorder: active,
      activeMatchColorOverviewRuler: active,
    };
  }, [storeTheme]);

  const handleSearchChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setSearchQuery(val);
    if (val && searchAddonRef.current) {
      if (searchAddonRef.current.findNext(val, { decorations: searchDecorations })) markTerminalSearchSelection(termRef.current);
    } else if (searchAddonRef.current) {
      searchAddonRef.current.clearDecorations();
    }
  }, [searchDecorations]);

  const moveSearch = useCallback((previous: boolean) => {
    const addon = searchAddonRef.current;
    if (previous ? addon?.findPrevious(searchQuery) : addon?.findNext(searchQuery)) {
      markTerminalSearchSelection(termRef.current);
    }
  }, [searchQuery]);

  const handleSearchKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    // On a Mac the key that ends a conversion comes after its end, marked only by the key code.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Enter") {
      moveSearch(e.shiftKey);
    } else if (e.key === "Escape") {
      setIsSearchOpen(false);
      setSearchQuery("");
      searchAddonRef.current?.clearDecorations();
      searchFocusReturnRef.current?.(searchInputRef.current?.parentElement ?? null);
    }
  }, [moveSearch]);

  const closeSearch = useCallback(() => {
    setIsSearchOpen(false);
    setSearchQuery("");
    searchAddonRef.current?.clearDecorations();
    searchFocusReturnRef.current?.(searchInputRef.current?.parentElement ?? null);
  }, []);

  const noteLookBackIntent = useCallback(() => {
    turnChipVisibilityRef.current?.noteLookBackIntent();
    refreshTurnChipRef.current();
  }, []);

  const setTurnListOpen = useCallback((open: boolean) => {
    turnListOpenRef.current = open;
    if (!open && turnListRetryTimerRef.current !== null) {
      window.clearTimeout(turnListRetryTimerRef.current);
      turnListRetryTimerRef.current = null;
    }
    turnChipVisibilityRef.current?.setPinned(open);
    refreshTurnChipRef.current();
  }, []);

  return (
    <div
      style={{ position: "relative", width: "100%", height: "100%" }}
      data-turn-marks={turnChipDiag.marks}
      data-turn-buffer={turnChipDiag.buffer || undefined}
      data-turn-mode={turnChipDiag.mode || undefined}
      // Wheel-up is the look-back intent even when the app owns the mouse and
      // the viewport cannot move (Claude Code, codex); see TURN_CHIP_INTENT_HOLD_MS.
      onWheelCapture={(event) => {
        if (event.deltaY < 0) noteLookBackIntent();
      }}
    >
      {resumeRecovery && <AgentResumeRecoveryPanel
        model={resumeRecovery} confirmation={resumeConfirmation} busy={resumeBusy} error={resumeError}
        onOpenOwner={() => resumeActionsRef.current.openOwner()}
        onTakeover={() => resumeActionsRef.current.takeover()}
        onFresh={() => resumeActionsRef.current.fresh()}
        onOriginal={id => resumeActionsRef.current.original(id)}
        onSaved={() => resumeActionsRef.current.saved()}
        onCancel={() => resumeActionsRef.current.cancel()}
        onConfirm={yes => {
          const owner = containerRef.current?.parentElement ?? null;
          if (yes) {
            // Carry this confirmation's intent across owner lookup/stop/attach.
            // A later outside action must cancel it before restart even begins.
            resumeFocusReturnRef.current?.cancel();
            confirmedResumeFocusReturnRef.current?.restore.cancel();
            const active = owner?.ownerDocument.activeElement;
            const recovery = owner?.querySelector("[data-agent-resume-recovery]");
            confirmedResumeFocusReturnRef.current = {
              restore: capturePaneFocusReturn(owner,
                containerRef.current?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea") ?? null),
              // The confirmation's focused control disappears before attach.
              temporary: active instanceof HTMLElement && recovery?.contains(active) ? active : null,
            };
          } else resumeFocusReturnRef.current?.(owner?.querySelector("[data-agent-resume-recovery]") ?? null);
          resumeFocusReturnRef.current = null;
          resumeConfirmationRef.current?.(yes);
          resumeConfirmationRef.current = null;
          setResumeConfirmation(null);
        }}
      />}
      {turnChipMounted && turnChip && (
        <TerminalTurnChip
          key={sessionId}
          index={turnChip.index}
          total={turnChip.total}
          label={turnChip.label}
          canPrev={turnChip.canPrev}
          canNext={turnChip.canNext}
          rows={turnListRows}
          onPrev={() => jumpTurn(-1)}
          onNext={() => jumpTurn(1)}
          onJump={jumpTurnToMark}
          onJumpLabel={jumpTurnByLabel}
          onListOpen={openTurnList}
          onListVisibilityChange={setTurnListOpen}
          returnFocusToOwner
          onHover={noteLookBackIntent}
          leaving={turnChipLeaving}
          mode={turnChip.mode}
          onOpenPanel={turnChip.mode === "transcript" ? openTranscriptPanel : undefined}
        />
      )}
      {transcriptPanelOpen && (
        <TerminalTranscriptPanel
          focusRequest={transcriptPanelFocusRequest}
          visible={historyVisible}
          sessionId={sessionId}
          tabId={tabIdForSession(sessionId)}
          agentKind={agentKind ?? "none"}
          onClose={closeTranscriptPanel}
          onOpenDashboard={openTranscriptDashboard}
          archiveReader={archiveEntry.reader}
        />
      )}
      {conversationWanted && conversationTabId ? <AgentTabConversation sessionId={sessionId} tabId={conversationTabId}
        agentKind={conversationAgentKind} visible={historyVisible} active={isActivePane} inputRef={conversationInputRef}
        focusRequest={conversationSearchRequest} composerFocusRequest={composerFocusRequest.current.request} returned={visitReturned}
        onTerminal={showConversationTerminal} onEscape={stopConversationReply} onVisible={reportConversationVisible}
        onFallbackHeight={setMeasuredFallbackHeight} readScreen={() => getTerminalBufferLines(sessionId, 40, { excludeInitialReplay: true })} /> : null}
      {isSearchOpen && (
        <div data-terminal-search="true" style={{
          position: "absolute",
          top: 8 + conversationFallbackHeight,
          right: 16,
          zIndex: 50,
          background: "var(--cmux-surface, var(--cmux-bg, #1a1a1a))",
          border: "1px solid var(--cmux-border, #333)",
          borderRadius: 6,
          padding: "4px 8px",
          display: "flex",
          gap: 8,
          alignItems: "center",
          boxShadow: "0 4px 12px rgba(0,0,0,0.5)",
          color: "var(--cmux-text, #ededed)",
          fontFamily: "var(--cmux-font-ui)",
          fontSize: "var(--cmux-text-12)"
        }}>
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={handleSearchChange}
            onKeyDown={handleSearchKeyDown}
            placeholder={terminalPaneStrings.searchPlaceholder}
            style={{
              background: "transparent",
              border: "none",
              color: "inherit",
              outline: "none",
              fontFamily: "inherit",
              fontSize: "inherit",
              width: 150
            }}
          />
          <button onClick={() => moveSearch(true)} style={searchBtnStyle}>^</button>
          <button onClick={() => moveSearch(false)} style={searchBtnStyle}>v</button>
          <button onClick={closeSearch} style={searchBtnStyle}>x</button>
        </div>
      )}
      <div
        ref={containerRef}
        data-hanabi-terminal-surface="true"
        data-terminal-pane-hidden={historyVisible ? undefined : ""}
        inert={conversationCovered || undefined}
        aria-hidden={conversationCovered || undefined}
        style={{
          width: "100%",
          height: conversationFallbackHeight ? `calc(100% - ${conversationFallbackHeight}px)` : "100%",
          top: conversationFallbackHeight || undefined,
          overflow: "hidden",
          position: "relative",
          contain: "strict",
          background: "var(--cmux-terminal-bg, var(--cmux-bg, #0a0a0a))",
        }}
      >
      </div>
    </div>
  );
});

const searchBtnStyle = {
  background: "transparent",
  border: "none",
  color: "inherit",
  cursor: "pointer",
  padding: "0 4px",
  opacity: 0.7,
  fontFamily: "inherit"
};
