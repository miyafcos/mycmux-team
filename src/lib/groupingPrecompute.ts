import { invoke } from "@tauri-apps/api/core";
import { boundedGroupingWait } from "./groupingWaits";
import { beginGroupingTrace } from "./groupingDiagnostics";
export const GROUPING_FOREGROUND_TIMEOUT_MS = 60_000;
export const GROUPING_JEV_REPLY_TIMEOUT_MS = 30_000;
export const ATTRIBUTE_GROUPING_BACKGROUND_TIMEOUT_MS = 120_000;
import { DEFAULT_JEV_SETTINGS, abandonJevSettingsLoad, loadJevSettings, useJevSettingsStore } from "../stores/jevSettingsStore";
import { EVIDENCE_GROUPING_VERSION, runEvidenceGroupingAnalysis, readEvidenceScan } from "../components/layout/evidenceGrouping";
import {
  groupingPromptPayload,
  groupingStrategyInstructions,
  type GroupingAnalysisDependencies,
  type GroupingPresetStrategy,
  type GroupingAnalysisResult,
  type GroupingAnalysisStage,
  type GroupingScan,
} from "../components/layout/tabGrouping";
import { ATTRIBUTE_GROUPING_VERSION } from "../components/layout/attributeGrouping";
import { analyzeAttributeWithEvidence } from "../components/layout/attributeGroupingAnalysis";
import { readGroupingPreset } from "../components/layout/tabGrouping";
import { withRequestedGroupingPlan } from "../components/layout/groupingLocalPlan";
import { hashCanonical } from "./persistentLayoutProjection";
import { paneRegistry } from "./paneEvidence";
import { useLauncherDirsStore } from "../stores/launcherDirsStore";
import { aiFeatureSetFrom, aiSetKey } from "./aiFeature";
import { useAiSettingsStore } from "../stores/aiSettingsStore";
import { type PaneVolatileMetadata } from "../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";

export const GROUPING_STRUCTURE_DEBOUNCE_MS = 10_000;
export const GROUPING_PTY_QUIET_MS = 30_000;
export const GROUPING_STRUCTURE_MAX_WAIT_MS = 3 * 60_000;
export const GROUPING_SOFT_TTL_MS = 5 * 60_000;
export const GROUPING_INTEREST_LEASE_MS = 30 * 24 * 60 * 60_000;
export const GROUPING_BACKGROUND_DAILY_LIMIT = 6;
/** A scan reads pane metadata over IPC. If that never comes back the panel sits
 *  on "分析しています…" with nothing to show, so give up and say so instead. */
export const GROUPING_SCAN_TIMEOUT_MS = 20_000;
const GROUPING_STARTUP_DELAY_MS = 90_000;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const INTEREST_STORAGE_KEY = "mycmux.groupingPrecompute.interestUntil.v1";
const BUDGET_STORAGE_KEY = "mycmux.groupingPrecompute.dailyBudget.v1";

type TimerHandle = ReturnType<typeof setTimeout>;
type AiIdentity = {
  enabled: boolean;
  provider: string;
  model: string;
  promptVersion: string;
};

type GroupingFingerprints = {
  structural: string;
  exact: string;
};

type ReadyRecord = {
  analysis: GroupingAnalysisResult;
  ai: AiIdentity;
  layoutRevision: number;
  fingerprints: GroupingFingerprints;
  scannedAt: number;
  generatedAt: number;
  softDirty: boolean;
};

type PendingRecord = {
  generation: number;
  ai: AiIdentity;
  layoutRevision: number;
  mode: "background" | "foreground";
  exactFingerprint: string | null;
  activeRequestId: string | null;
  progressStage: GroupingAnalysisStage | null;
  progressListeners: Set<(stage: GroupingAnalysisStage) => void>;
  promise: Promise<GroupingProductionResult>;
  controller: AbortController;
};

export type GroupingPrecomputeMetrics = {
  dirtyEvents: number;
  debouncePasses: number;
  scans: number;
  actualGenerations: number;
  foregroundGenerations: number;
  budgetSkips: number;
};

export type GroupingPrecomputePeek =
  | { kind: "fresh"; analysis: GroupingAnalysisResult; generatedAt: number }
  | {
    kind: "soft-stale";
    /**
     * "output": pane output moved or the plan aged past its soft TTL. The
     * layout is unchanged, so a background refresh is enough.
     * "structure": the layout revision moved under the plan (tabs opened,
     * closed or moved). The plan is still shown, read-only, while a
     * foreground judge re-derives it. Until 2026-08-30 this case discarded
     * the plan as hard-stale, which in a workspace where agents keep opening
     * tabs meant the panel almost never opened with anything to show.
     */
    reason: "output" | "structure";
    analysis: GroupingAnalysisResult;
    generatedAt: number;
  }
  | { kind: "hard-stale"; previousGeneratedAt: number | null }
  | { kind: "pending" }
  | { kind: "miss" };

export type GroupingProductionResult =
  | { kind: "ready"; analysis: GroupingAnalysisResult; generatedAt: number }
  | { kind: "obsolete" };

type StoredBudget = { day: string; count: number };

export interface GroupingPrecomputeDependencies {
  now: () => number;
  setTimer: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer: (timer: TimerHandle) => void;
  shouldPrecompute?: () => boolean;
  prepareIdentity?: () => Promise<unknown> | undefined;
  getAiIdentity: () => AiIdentity;
  getLayoutRevision: () => number;
  getPtyQuietDelay: (now: number) => number;
  getVisibility: () => DocumentVisibilityState;
  subscribeLayout: (listener: () => void) => () => void;
  subscribePty: (listener: () => void) => () => void;
  subscribeAi: (listener: () => void) => () => void;
  subscribeVisibility: (listener: () => void) => () => void;
  scan: () => Promise<GroupingScan>;
  analyze: (
    scan: GroupingScan,
    judge: (prompt: string, requestId: string) => Promise<string>,
    requestId: () => string,
  ) => Promise<GroupingAnalysisResult>;
  analyzeCurrent: (
    judge: (prompt: string, requestId: string) => Promise<string>,
    requestId: () => string,
    onProgress?: (stage: GroupingAnalysisStage) => void,
  ) => Promise<GroupingAnalysisResult>;
  judge: (prompt: string, requestId: string, mode?: "background" | "foreground") => Promise<string>;
  abort: (requestId: string) => Promise<unknown>;
  readStorage: (key: string) => string | null;
  writeStorage: (key: string, value: string) => void;
}

export function groupingActivePtyQuietDelay(
  now: number,
  activeSessionId: string | null,
  volatileMetadata: Record<string, PaneVolatileMetadata>,
): number {
  if (!activeSessionId) return 0;
  const metadata = volatileMetadata[activeSessionId];
  if (!metadata) return 0;
  let delay = metadata.outputActive ? GROUPING_PTY_QUIET_MS : 0;
  if (typeof metadata.backendLastOutputAt === "number") {
    delay = Math.max(delay, metadata.backendLastOutputAt + GROUPING_PTY_QUIET_MS - now);
  }
  return Math.max(0, delay);
}

function sameAi(left: AiIdentity, right: AiIdentity): boolean {
  return left.enabled === right.enabled
    && left.provider === right.provider
    && left.model === right.model
    && left.promptVersion === right.promptVersion;
}

function sameCheapIdentity(
  ai: AiIdentity,
  layoutRevision: number,
  otherAi: AiIdentity,
  otherLayoutRevision: number,
): boolean {
  return layoutRevision === otherLayoutRevision && sameAi(ai, otherAi);
}

export function groupingFingerprints(scan: GroupingScan): GroupingFingerprints {
  // Keep project evidence in the local cache identity. It is not added to
  // the judge payload. A renamed case or a new pin can change the move set.
  const exact = {
    ...groupingPromptPayload(scan),
    projectEvidence: scan.tabs.map(t => [t.taskTitle ?? "", t.sessionTitle ?? "", t.displayName ?? ""]),
    workspaceEvidence: scan.workspaces.map(w => [w.nameSource ?? "", w.panes.map(p => p.pinnedTabId ?? "")]),
  };
  const structural = {
    ...exact,
    tabs: exact.tabs.map(({ tail: _tail, lastOutputAt: _lastOutputAt, attention: _attention, ...tab }) => tab),
  };
  return {
    structural: hashCanonical(structural),
    exact: hashCanonical(exact),
  };
}

function localDay(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function parsePositiveNumber(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Rejects rather than hanging when the scan's IPC never returns. */
async function withScanTimeout<T>(scan: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      scan,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error("grouping_scan_timeout"), {
            code: "timeout",
            detail: `grouping scan timed out after ${GROUPING_SCAN_TIMEOUT_MS}ms`,
          }));
        }, GROUPING_SCAN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Keep the existing Jev decision schema; strategy context travels in state. */
export function groupingEvidencePrompt(prompt: string, scan: GroupingScan, requestedStrategy: GroupingPresetStrategy): string {
  const payload = JSON.parse(prompt) as { requests: Array<{ state: Record<string, unknown>; questions: unknown }> };
  return JSON.stringify({
    ...payload,
    requested_strategy: requestedStrategy,
    requests: payload.requests.map(request => {
      const panes = request.state.panes as Record<string, Record<string, unknown>>;
      return { ...request, state: {
        ...request.state,
        requested_strategy: requestedStrategy,
        grouping_context: { scannedAt: scan.scannedAt, instructions: groupingStrategyInstructions(requestedStrategy) },
        panes: Object.fromEntries(Object.entries(panes).map(([key, pane]) => {
          const tab = scan.tabs[Number(key.slice("pane_".length))];
          return [key, { ...pane,
            attention: tab?.attention ?? { working: false, waiting: null, unreadCompletion: false },
            lastOutputAt: tab?.lastOutputAt ?? null,
            humanOrigin: tab?.origin?.kind === "human",
          }];
        })),
      } };
    }),
  });
}

async function analyzeEvidenceWithPreset(
  deps: GroupingAnalysisDependencies,
  useJev: boolean,
  requestedStrategy?: GroupingPresetStrategy,
  mode: "background" | "foreground" = "foreground",
): Promise<GroupingAnalysisResult> {
  if (requestedStrategy === "attribute") return analyzeAttributeWithEvidence(deps, useAiSettingsStore.getState().aiEnabled, useJev,
    requestId => invoke<boolean>("abort_tab_sweep_judge", { requestId }), mode);
  // Capture the same scan the decision requests reference; do not rescan at
  // judge time and risk attaching another pane's attention to a numbered ID.
  let scan: GroupingScan;
  const result = await runEvidenceGroupingAnalysis({
    ...deps,
    scan: async () => { scan = await deps.scan(); return scan; },
    judge: (prompt, requestId) => deps.judge(requestedStrategy
      ? groupingEvidencePrompt(prompt, scan, requestedStrategy) : prompt, requestId),
  }, useJev);
  return withRequestedGroupingPlan(result, requestedStrategy);
}

/** Only this dependency invokes the CLI for the attribute preset. */
export async function runAttributeGroupingJudge(prompt: string, requestId: string, mode?: "background" | "foreground"): Promise<string> {
  try {
    return await boundedGroupingWait(invoke<string>("run_tab_sweep_judge", { prompt, requestId, mode: "grouping" }),
      mode === "background" ? ATTRIBUTE_GROUPING_BACKGROUND_TIMEOUT_MS : 25_000);
  } catch (error) {
    void invoke<boolean>("abort_tab_sweep_judge", { requestId }).catch(() => {});
    throw error;
  }
}

function productionDependencies(requestedStrategy?: GroupingPresetStrategy): GroupingPrecomputeDependencies {
  const strategy = () => requestedStrategy ?? (readGroupingPreset() === "attribute" ? "attribute" : undefined);
  const useJev = () => useJevSettingsStore.getState().enabled && useAiSettingsStore.getState().aiEnabled;
  return {
    // The coordinator calls these as `dependencies.setTimer(...)` / `dependencies.clearTimer(...)`.
    // A browser's timer functions throw "Illegal invocation" when `this` is not the window, so a
    // bare `clearTimer: clearTimeout` made the rearrangement button throw before its panel opened
    // (v0.80.1-v0.80.2).
    now: Date.now,
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: timer => clearTimeout(timer),
    // The kind preset has its own plan. Do not cache an unjudged recommendation for it.
    shouldPrecompute: () => readGroupingPreset() !== "kind",
    prepareIdentity: () => !useLauncherDirsStore.getState().view
      ? useLauncherDirsStore.getState().load() : undefined,
    getAiIdentity: () => {
      const jev = useJevSettingsStore.getState();
      const ai = useAiSettingsStore.getState();
      const set = aiFeatureSetFrom(ai, "tab_rearrange");
      if (strategy() === "attribute") return { enabled: true,
        provider: set?.provider ?? "local", model: set ? `${set.model}:${set.effort}` : "",
        promptVersion: `${ATTRIBUTE_GROUPING_VERSION}:${ai.aiEnabled}:${jev.enabled}:${jev.model}:${jev.revision}:${hashCanonical(paneRegistry())}` };
      return { enabled: true, provider: useJev() ? "jev-openrouter" : "local",
        model: useJev() ? jev.model : "", promptVersion: `${EVIDENCE_GROUPING_VERSION}:${jev.revision}:${hashCanonical(paneRegistry())}` };
    },
    getLayoutRevision: () => useWorkspaceListStore.getState().layoutRevision,
    getPtyQuietDelay: () => 0,
    getVisibility: () => typeof document === "undefined" ? "visible" : document.visibilityState,
    subscribeLayout: listener => useWorkspaceListStore.subscribe((state, previous) => {
      if (state.layoutRevision !== previous.layoutRevision) listener();
    }),
    subscribePty: () => () => {},
    subscribeAi: listener => {
      const rearrange = (state: ReturnType<typeof useAiSettingsStore.getState>) => aiSetKey(aiFeatureSetFrom(state, "tab_rearrange"));
      const cli = useAiSettingsStore.subscribe((s, p) => { if (s.aiEnabled !== p.aiEnabled || (strategy() === "attribute" && rearrange(s) !== rearrange(p))) listener(); });
      const jev = useJevSettingsStore.subscribe((s, p) => { if (s.enabled !== p.enabled || s.model !== p.model || s.revision !== p.revision) listener(); });
      const registry = useLauncherDirsStore.subscribe((s, p) => {
        if (s.view?.doc?.entries !== p.view?.doc?.entries) listener();
      });
      return () => { cli(); jev(); registry(); };
    },
    subscribeVisibility: listener => {
      if (typeof document === "undefined") return () => {};
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    scan: () => withScanTimeout(readEvidenceScan()),
    analyze: (scan, judge, requestId) => analyzeEvidenceWithPreset({ scan: async () => scan, judge, requestId },
      useJev(), strategy(), "background"),
    analyzeCurrent: (judge, requestId, onProgress) => analyzeEvidenceWithPreset({
      scan: () => withScanTimeout(readEvidenceScan()), judge, requestId, onProgress,
    }, useJev(), strategy()),
    judge: (prompt, requestId, mode) => strategy() === "attribute" && prompt.startsWith(ATTRIBUTE_GROUPING_VERSION + "\n")
      ? runAttributeGroupingJudge(prompt, requestId, mode)
      : invoke<string>("run_jev_grouping_judge", { prompt, requestId }),
    abort: requestId => invoke<boolean>("abort_tab_sweep_judge", { requestId }),
    readStorage: key => { try { return typeof localStorage === "undefined" ? null : localStorage.getItem(key); } catch { return null; } },
    writeStorage: (key, value) => { try { if (typeof localStorage !== "undefined") localStorage.setItem(key, value); } catch { /* Optional cache. */ } },
  };
}

/**
 * The precompute's listeners run inside someone else's work -- a store update,
 * a visibility change. A fault in here is logged and goes no further: in
 * v0.80.1-v0.80.2 it reached the layout change that woke it and stopped the
 * launcher and drag and drop half-way.
 */
function containedListener(name: string, listener: () => void): () => void {
  return () => {
    try {
      listener();
    } catch (error) {
      console.error(`[mycmux] grouping precompute ${name} listener threw; the change that woke it still went through`, error);
    }
  };
}

export function createGroupingPrecomputeCoordinator(
  dependencies: GroupingPrecomputeDependencies,
) {
  let timer: TimerHandle | null = null;
  let leaseTimer: TimerHandle | null = null;
  let started = false;
  let stopped = false;
  let generation = 0;
  let ready: ReadyRecord | null = null;
  let pending: PendingRecord | null = null;
  let previousGeneratedAt: number | null = null;
  let lastPtySignalAt = 0;
  let quietWaitStartedAt: number | null = null;
  let memoryBudget: StoredBudget = { day: "", count: 0 };
  const unsubscribers: Array<() => void> = [];
  const metrics: GroupingPrecomputeMetrics = {
    dirtyEvents: 0,
    debouncePasses: 0,
    scans: 0,
    actualGenerations: 0,
    foregroundGenerations: 0,
    budgetSkips: 0,
  };

  const clearScheduled = () => {
    if (timer === null) return;
    dependencies.clearTimer(timer);
    timer = null;
  };

  const interestUntil = () => parsePositiveNumber(dependencies.readStorage(INTEREST_STORAGE_KEY));
  const hasInterest = () => (interestUntil() ?? 0) > dependencies.now();

  const readBudget = (): StoredBudget => {
    const day = localDay(dependencies.now());
    if (memoryBudget.day !== day) memoryBudget = { day, count: 0 };
    try {
      const parsed = JSON.parse(dependencies.readStorage(BUDGET_STORAGE_KEY) ?? "null") as Partial<StoredBudget> | null;
      if (parsed?.day === day && Number.isInteger(parsed.count) && (parsed.count ?? -1) >= 0) {
        memoryBudget.count = Math.max(memoryBudget.count, parsed.count as number);
      }
    } catch {
      // Reset malformed records below.
    }
    return { ...memoryBudget };
  };

  const takeBackgroundBudget = (): boolean => {
    const budget = readBudget();
    if (budget.count >= GROUPING_BACKGROUND_DAILY_LIMIT) {
      metrics.budgetSkips += 1;
      return false;
    }
    memoryBudget = {
      day: budget.day,
      count: budget.count + 1,
    };
    dependencies.writeStorage(BUDGET_STORAGE_KEY, JSON.stringify(memoryBudget));
    metrics.actualGenerations += 1;
    return true;
  };

  const abortPending = () => {
    generation += 1;
    if (pending?.mode === "foreground") pending.controller.abort();
    const requestId = pending?.activeRequestId;
    if (requestId) void dependencies.abort(requestId).catch(() => {});
  };

  /**
   * Stop only what we started on our own. A foreground run is someone waiting
   * at an open panel, and terminals produce output constantly -- killing their
   * judge because a pane printed a line leaves them staring at "判定を中止しました".
   */
  const abortBackgroundOnly = () => {
    if (pending?.mode !== "background") return;
    abortPending();
  };

  const armQuietWait = (reset: boolean) => {
    if (reset || quietWaitStartedAt === null) quietWaitStartedAt = dependencies.now();
  };

  const quietDeadlineReached = (now: number) => quietWaitStartedAt !== null
    && now - quietWaitStartedAt >= GROUPING_STRUCTURE_MAX_WAIT_MS;

  const gatedQuietDelay = (now: number) => {
    if (quietDeadlineReached(now)) return 0;
    const quietDelay = Math.max(
      dependencies.getPtyQuietDelay(now),
      lastPtySignalAt + GROUPING_PTY_QUIET_MS - now,
      0,
    );
    if (quietWaitStartedAt === null) return quietDelay;
    return Math.min(
      quietDelay,
      Math.max(0, quietWaitStartedAt + GROUPING_STRUCTURE_MAX_WAIT_MS - now),
    );
  };

  const clearLeaseTimer = () => {
    if (leaseTimer === null) return;
    dependencies.clearTimer(leaseTimer);
    leaseTimer = null;
  };

  const deactivate = (permanent: boolean) => {
    if (permanent) stopped = true;
    clearScheduled();
    clearLeaseTimer();
    abortPending();
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
    started = false;
  };

  const scheduleLeaseExpiry = () => {
    clearLeaseTimer();
    const until = interestUntil();
    if (until === null || !started) return;
    const remaining = Math.max(0, until - dependencies.now());
    leaseTimer = dependencies.setTimer(() => {
      leaseTimer = null;
      if (!hasInterest()) deactivate(false);
      else scheduleLeaseExpiry();
    }, Math.min(remaining, MAX_TIMER_DELAY_MS));
  };

  // dropReady=false keeps the last plan for peek() to hand out as
  // structure-stale (shown read-only while a fresh judge runs); only an AI
  // identity change makes the old plan meaningless enough to discard.
  const invalidate = (dropReady: boolean) => {
    clearScheduled();
    // A foreground run already scanned the new layout -- let it finish rather
    // than cancelling the user; speculative background work is dropped.
    abortBackgroundOnly();
    if (ready) previousGeneratedAt = ready.generatedAt;
    if (dropReady) ready = null;
  };

  const currentIdentity = () => ({
    ai: dependencies.getAiIdentity(),
    layoutRevision: dependencies.getLayoutRevision(),
  });

  const publish = (
    analysis: GroupingAnalysisResult,
    ai: AiIdentity,
    layoutRevision: number,
    fingerprints: GroupingFingerprints,
    expectedGeneration: number,
    mode: "background" | "foreground" = "background",
  ): GroupingProductionResult => {
    const current = currentIdentity();
    // Same split as the judge gate: speculative work is dropped when the world
    // moved under it, but a result someone is waiting for is delivered. It is
    // still not cached as the ready plan when the layout has changed -- the
    // caller gets it, the next opener re-derives.
    const invalidated = mode === "background"
      ? expectedGeneration !== generation
        || !sameCheapIdentity(ai, layoutRevision, current.ai, current.layoutRevision)
      : !sameAi(ai, current.ai);
    if (invalidated) {
      return { kind: "obsolete" };
    }
    if (analysis.attributeRetryable) {
      if (ready) previousGeneratedAt = ready.generatedAt;
      ready = null;
      quietWaitStartedAt = null;
      clearScheduled();
      return { kind: "ready", analysis, generatedAt: dependencies.now() };
    }
    if (analysis.parsed.status === "invalid") {
      // Deliver diagnostics, but never replace a usable cached plan with a failure.
      quietWaitStartedAt = null;
      clearScheduled();
      return { kind: "ready", analysis, generatedAt: dependencies.now() };
    }
    if (mode === "foreground" && layoutRevision !== current.layoutRevision) {
      return { kind: "ready", analysis, generatedAt: dependencies.now() };
    }
    const generatedAt = dependencies.now();
    ready = {
      analysis,
      ai,
      layoutRevision,
      fingerprints,
      scannedAt: analysis.scan.scannedAt,
      generatedAt,
      softDirty: false,
    };
    quietWaitStartedAt = null;
    previousGeneratedAt = generatedAt;
    clearScheduled();
    return { kind: "ready", analysis, generatedAt };
  };

  const produce = async (
    mode: "background" | "foreground",
    force: boolean,
    onProgress?: (stage: GroupingAnalysisStage) => void,
    signal?: AbortSignal,
  ): Promise<GroupingProductionResult> => {
    if (mode === "foreground") clearScheduled();
    // Initial registry hydration defines the scan contract; later edits still invalidate it.
    const preparation = dependencies.prepareIdentity?.();
    if (preparation) {
      await boundedGroupingWait(preparation, GROUPING_SCAN_TIMEOUT_MS, signal);
      if (stopped) return { kind: "obsolete" };
    }
    const identity = currentIdentity();
    if (mode === "foreground" && !force && ready
      && sameCheapIdentity(ready.ai, ready.layoutRevision, identity.ai, identity.layoutRevision)
      && !ready.softDirty
      && dependencies.now() - ready.generatedAt <= GROUPING_SOFT_TTL_MS) {
      return { kind: "ready", analysis: ready.analysis, generatedAt: ready.generatedAt };
    }
    if (pending) {
      // Speculative work never interrupts a foreground run. It can reuse that
      // result even if the cheap identity moved; publish() keeps such a result
      // out of the ready cache while still delivering it to the waiting panel.
      if (mode === "background" && pending.mode === "foreground") {
        return pending.promise;
      }
      // Only ever wait on work of the same standing. A foreground caller has
      // someone watching a panel, and joining a speculative background job
      // means inheriting whatever it is stuck on -- a scan that never returns
      // leaves the panel saying "分析しています…" forever, with no judge process
      // to show for it. Drop the speculation and run our own.
      const joinable = !force
        && pending.mode === mode
        && sameCheapIdentity(
          pending.ai,
          pending.layoutRevision,
          identity.ai,
          identity.layoutRevision,
        );
      if (joinable) {
        if (mode === "foreground" && onProgress) {
          pending.progressListeners.add(onProgress);
          if (pending.progressStage) onProgress(pending.progressStage);
        }
        return pending.promise;
      }
      const abandoned = pending;
      abortPending();
      pending = null;
      if (mode === "background") await abandoned.promise.catch(() => {});
    }

    const expectedGeneration = ++generation;
    metrics.scans += 1;
    let scan: GroupingScan | null = null;
    let fingerprints: GroupingFingerprints | null = null;
    if (mode === "background") {
      scan = await dependencies.scan();
      const afterScan = currentIdentity();
      if (expectedGeneration !== generation || dependencies.shouldPrecompute?.() === false
        || !sameCheapIdentity(identity.ai, identity.layoutRevision, afterScan.ai, afterScan.layoutRevision)) {
        return { kind: "obsolete" };
      }
      fingerprints = groupingFingerprints(scan);
      if (ready && sameCheapIdentity(
        ready.ai,
        ready.layoutRevision,
        identity.ai,
        identity.layoutRevision,
      )) {
        if (ready.fingerprints.structural !== fingerprints.structural) {
          previousGeneratedAt = ready.generatedAt;
          ready = null;
        } else if (ready.fingerprints.exact !== fingerprints.exact) {
          ready.softDirty = true;
        }
      }
      if (!force && ready
        && sameCheapIdentity(ready.ai, ready.layoutRevision, identity.ai, identity.layoutRevision)
        && ready.fingerprints.exact === fingerprints.exact
        && dependencies.now() - ready.generatedAt <= GROUPING_SOFT_TTL_MS) {
        ready.softDirty = false;
        quietWaitStartedAt = null;
        return { kind: "ready", analysis: ready.analysis, generatedAt: ready.generatedAt };
      }
    }

    let resolvePending!: (result: GroupingProductionResult) => void;
    let rejectPending!: (error: unknown) => void;
    const promise = new Promise<GroupingProductionResult>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const record: PendingRecord = {
      generation: expectedGeneration,
      ai: identity.ai,
      layoutRevision: identity.layoutRevision,
      mode,
      exactFingerprint: fingerprints?.exact ?? null,
      activeRequestId: null,
      progressStage: null,
      progressListeners: new Set(onProgress ? [onProgress] : []),
      promise,
      controller: new AbortController(),
    };
    pending = record;
    // The caller deadline also covers registry loading before this analysis.
    const cancelFromCaller = () => record.controller.abort();
    signal?.addEventListener("abort", cancelFromCaller, { once: true });
    if (signal?.aborted) cancelFromCaller();

    void (async () => {
      try {
        const judge = async (prompt: string, requestId: string) => {
            if (mode === "foreground" && record.controller.signal.aborted) throw new Error("cancelled");
            const latest = currentIdentity();
            // A background run is speculative: if anything moved under it, the
            // work is wasted and it should stop. A foreground run is a person
            // waiting at an open panel -- it scanned the layout it is about to
            // judge, and a tab moving mid-flight is not a reason to hand them
            // "判定を中止しました". Only an AI provider/model change invalidates
            // it, because that is a different generation contract entirely.
            const invalidated = mode === "background"
              ? record.generation !== generation
                || !sameCheapIdentity(record.ai, record.layoutRevision, latest.ai, latest.layoutRevision)
              : !sameAi(record.ai, latest.ai);
            if (invalidated) {
              throw new Error("grouping_precompute_obsolete");
            }
            if (mode === "background") {
              if (!hasInterest()
                || dependencies.shouldPrecompute?.() === false
                || !latest.ai.enabled
                || dependencies.getVisibility() !== "visible"
                || gatedQuietDelay(dependencies.now()) > 0
                || !takeBackgroundBudget()) {
                throw new Error("grouping_precompute_background_gate");
              }
            } else {
              metrics.foregroundGenerations += 1;
            }
            record.activeRequestId = requestId;
            const attributePrompt = prompt.startsWith(ATTRIBUTE_GROUPING_VERSION + "\n");
            const timeout = mode === "background" && attributePrompt
              ? ATTRIBUTE_GROUPING_BACKGROUND_TIMEOUT_MS : GROUPING_JEV_REPLY_TIMEOUT_MS;
            const reply = attributePrompt ? dependencies.judge(prompt, requestId, mode) : dependencies.judge(prompt, requestId);
            return boundedGroupingWait(reply, timeout,
              mode === "foreground" ? record.controller.signal : undefined);
        };
        const nextRequestId = () => `grouping-${dependencies.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const reportProgress = (stage: GroupingAnalysisStage) => {
          record.progressStage = stage;
          for (const listener of record.progressListeners) listener(stage);
        };
        const result = mode === "background"
          ? await dependencies.analyze(scan as GroupingScan, judge, nextRequestId)
          : await boundedGroupingWait(dependencies.analyzeCurrent(judge, nextRequestId, reportProgress),
            GROUPING_FOREGROUND_TIMEOUT_MS, record.controller.signal);
        if (mode === "background" && dependencies.shouldPrecompute?.() === false) {
          resolvePending({ kind: "obsolete" });
          return;
        }
        const resultFingerprints = fingerprints ?? groupingFingerprints(result.scan);
        resolvePending(publish(
          result,
          record.ai,
          record.layoutRevision,
          resultFingerprints,
          record.generation,
          mode,
        ));
      } catch (error) {
        if (record.activeRequestId) void dependencies.abort(record.activeRequestId).catch(() => {});
        rejectPending(error);
      } finally {
        signal?.removeEventListener("abort", cancelFromCaller);
        record.activeRequestId = null;
        if (pending === record) {
          pending = null;
        }
      }
    })();
    return promise;
  };

  const runScheduled = async () => {
    timer = null;
    metrics.debouncePasses += 1;
    if (!started || stopped) return;
    if (!hasInterest()) {
      deactivate(false);
      return;
    }
    const identity = currentIdentity();
    if (!identity.ai.enabled || dependencies.getVisibility() !== "visible"
      || dependencies.shouldPrecompute?.() === false) return;
    const quietDelay = gatedQuietDelay(dependencies.now());
    if (quietDelay > 0) {
      schedule(quietDelay);
      return;
    }
    if (readBudget().count >= GROUPING_BACKGROUND_DAILY_LIMIT) {
      metrics.budgetSkips += 1;
      return;
    }
    try {
      await produce("background", false);
    } catch {
      // Background failures stay silent. Foreground keeps the existing fallback.
    }
  };

  function schedule(delayMs: number) {
    if (!started || stopped) return;
    clearScheduled();
    timer = dependencies.setTimer(() => void runScheduled(), Math.max(0, delayMs));
  }

  const start = (startupDelayMs = GROUPING_STARTUP_DELAY_MS): boolean => {
    if (started || stopped) return started;
    if (!hasInterest()) return false;
    started = true;
    armQuietWait(true);
    let previousAi = dependencies.getAiIdentity();
    unsubscribers.push(
      dependencies.subscribeLayout(containedListener("layout", () => {
        metrics.dirtyEvents += 1;
        armQuietWait(true);
        invalidate(false);
        schedule(GROUPING_STRUCTURE_DEBOUNCE_MS);
      })),
      dependencies.subscribePty(containedListener("pty", () => {
        metrics.dirtyEvents += 1;
        lastPtySignalAt = dependencies.now();
        armQuietWait(false);
        const quietDelay = gatedQuietDelay(dependencies.now());
        if (quietDelay > 0) abortBackgroundOnly();
        if (ready) ready.softDirty = true;
        if (quietDelay > 0) schedule(quietDelay);
        else if (pending?.mode !== "background" && timer === null) schedule(0);
      })),
      dependencies.subscribeAi(containedListener("ai", () => {
        const nextAi = dependencies.getAiIdentity();
        if (sameAi(previousAi, nextAi)) return;
        previousAi = nextAi;
        armQuietWait(true);
        invalidate(true);
        if (nextAi.enabled) schedule(GROUPING_STRUCTURE_DEBOUNCE_MS);
      })),
      dependencies.subscribeVisibility(containedListener("visibility", () => {
        if (dependencies.getVisibility() === "visible") {
          armQuietWait(false);
          schedule(GROUPING_STRUCTURE_DEBOUNCE_MS);
        }
        else {
          clearScheduled();
          if (pending?.mode === "background") abortPending();
        }
      })),
    );
    scheduleLeaseExpiry();
    schedule(startupDelayMs);
    return true;
  };

  return {
    startIfInterested: () => start(),
    markInterest: () => {
      dependencies.writeStorage(
        INTEREST_STORAGE_KEY,
        String(dependencies.now() + GROUPING_INTEREST_LEASE_MS),
      );
      const active = start(GROUPING_STRUCTURE_DEBOUNCE_MS);
      armQuietWait(false);
      scheduleLeaseExpiry();
      return active;
    },
    requestBackgroundRefresh: () => {
      armQuietWait(false);
      schedule(GROUPING_STRUCTURE_DEBOUNCE_MS);
    },
    peek: (): GroupingPrecomputePeek => {
      if (!ready) return previousGeneratedAt === null
        ? (pending ? { kind: "pending" } : { kind: "miss" })
        : { kind: "hard-stale", previousGeneratedAt };
      const identity = currentIdentity();
      if (!sameAi(ready.ai, identity.ai)) {
        previousGeneratedAt = ready.generatedAt;
        ready = null;
        return { kind: "hard-stale", previousGeneratedAt };
      }
      if (ready.layoutRevision !== identity.layoutRevision) {
        previousGeneratedAt = ready.generatedAt;
        return {
          kind: "soft-stale",
          reason: "structure",
          analysis: ready.analysis,
          generatedAt: ready.generatedAt,
        };
      }
      if (ready.softDirty || dependencies.now() - ready.generatedAt > GROUPING_SOFT_TTL_MS) {
        return { kind: "soft-stale", reason: "output", analysis: ready.analysis, generatedAt: ready.generatedAt };
      }
      return { kind: "fresh", analysis: ready.analysis, generatedAt: ready.generatedAt };
    },
    generateForeground: (
      force = false,
      onProgress?: (stage: GroupingAnalysisStage) => void,
      signal?: AbortSignal,
    ) => produce("foreground", force, onProgress, signal),
    remember: (
      analysis: GroupingAnalysisResult,
      generatedAt = dependencies.now(),
    ) => {
      if (analysis.attributeRetryable) { ready = null; return; }
      const identity = currentIdentity();
      const fingerprints = groupingFingerprints(analysis.scan);
      ready = {
        analysis,
        ai: identity.ai,
        layoutRevision: identity.layoutRevision,
        fingerprints,
        scannedAt: analysis.scan.scannedAt,
        generatedAt,
        softDirty: false,
      };
      previousGeneratedAt = generatedAt;
      quietWaitStartedAt = null;
      clearScheduled();
    },
    cancelForeground: () => {
      if (pending?.mode !== "foreground") return;
      abortPending();
      pending = null;
    },
    getMetrics: (): GroupingPrecomputeMetrics => ({ ...metrics }),
    stop: () => {
      deactivate(true);
    },
  };
}

let groupingPrecompute = createGroupingPrecomputeCoordinator(productionDependencies());

/**
 * The dashboard's rearrangement button and its panel call these on their way to
 * opening. A precompute fault is logged and answers "not running", so the panel
 * still opens, just without a plan waiting in it.
 */
function containedEntry(name: string, run: () => boolean): boolean {
  try {
    return run();
  } catch (error) {
    console.error(`[mycmux] grouping precompute ${name} threw; the panel carries on without precomputed plans`, error);
    return false;
  }
}

export function startGroupingPrecomputeIfInterested(): boolean {
  return containedEntry("start", () => {
    if (!useJevSettingsStore.getState().loaded) {
      // The start that waits for the settings is the same call a moment later, so it is
      // contained the same way; a settings read that fails is said, not dropped.
      void loadJevSettings().then(
        () => containedEntry("start", () => groupingPrecompute.startIfInterested()),
        (error: unknown) => {
          console.error("[mycmux] grouping precompute could not load the Jev settings; the panel carries on without precomputed plans", error);
        },
      );
      return false;
    }
    return groupingPrecompute.startIfInterested();
  });
}

export function markGroupingInterest(): boolean {
  return containedEntry("markInterest", () => groupingPrecompute.markInterest());
}

export function peekGroupingPrecompute(): GroupingPrecomputePeek {
  return groupingPrecompute.peek();
}

let foregroundWait: AbortController | null = null;
let foregroundCoordinator: ReturnType<typeof createGroupingPrecomputeCoordinator> | null = null;
export function cancelForegroundGroupingAnalysis(): void {
  foregroundWait?.abort();
  foregroundWait = null;
  abandonJevSettingsLoad();
  foregroundCoordinator?.cancelForeground();
  foregroundCoordinator = null;
  groupingPrecompute.cancelForeground();
}

export async function generateForegroundGroupingAnalysis(
  force = false,
  onProgress?: (stage: GroupingAnalysisStage) => void,
  requestedStrategy?: GroupingPresetStrategy,
): Promise<GroupingProductionResult> {
  const controller = new AbortController();
  const trace = beginGroupingTrace();
  foregroundWait = controller;
  // Preset snapshots depend on transient attention. Use the same coordinator
  // for this request, without reading or overwriting the recommended cache.
  const isolated = requestedStrategy && (requestedStrategy !== "attribute" || readGroupingPreset() !== "attribute");
  const coordinator = isolated
    ? createGroupingPrecomputeCoordinator(productionDependencies(requestedStrategy)) : groupingPrecompute;
  foregroundCoordinator = coordinator;
  try {
    trace.mark("settings");
    await boundedGroupingWait(loadJevSettings(), 5_000, controller.signal);
    if (controller.signal.aborted) throw new Error("cancelled");
    const result = await boundedGroupingWait(coordinator.generateForeground(force, stage => {
      trace.mark(stage === "judging" ? "jev" : stage === "scanning" ? "scan" : "prepare");
      onProgress?.(stage);
    }, controller.signal), GROUPING_FOREGROUND_TIMEOUT_MS, controller.signal);
    trace.finish("shown");
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "timeout") controller.abort();
    trace.finish(reason === "timeout" ? "timeout" : reason === "cancelled" ? "cancelled" : "error");
    throw error;
  } finally {
    if (foregroundWait === controller) foregroundWait = null;
    if (foregroundCoordinator === coordinator) foregroundCoordinator = null;
    if (isolated) coordinator.stop();
  }
}

export function requestGroupingPrecomputeRefresh(): void {
  groupingPrecompute.requestBackgroundRefresh();
}

export function rememberGroupingAnalysis(
  analysis: GroupingAnalysisResult,
  generatedAt?: number,
): void {
  groupingPrecompute.remember(analysis, generatedAt);
}

export function __resetGroupingPrecomputeForTests(): void {
  groupingPrecompute.stop();
  useJevSettingsStore.setState({ ...DEFAULT_JEV_SETTINGS, loaded: true, error: null });
  groupingPrecompute = createGroupingPrecomputeCoordinator(productionDependencies());
}
