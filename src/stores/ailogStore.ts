import { transcriptFailure } from "../lib/ailogTranscript";
/**
 * State for the AI log dashboard: the selected range, the filters, and the
 * usage reports the panel draws from.
 *
 * Loading rules that matter:
 * - SQL reports are cached per resolved period and effective filters.
 * - A stale response (the user changed the range mid-flight) is dropped by its
 *   resource generation and cache-key guard rather than overwriting newer data.
 * - Errors are surfaced, never swallowed into an empty table.
 */

import { create } from "zustand";
import { quarantineTerminalPersistentStorageError } from "../lib/workspacePersistenceCoordinator";

import {
  ailogGetUsdJpyRate,
  currentAilogReportRequest,
  withAilogReportRequest,
  isAilogReportCancelled,
  type AilogReportRequest,
  ailogOverview,
  ailogModels,
  ailogModelHandoffs,
  ailogBreakdown,
  ailogPivot,
  ailogIndexCancel,
  ailogIndexStart,
  ailogIndexStatus,
  ailogSummarizeCancel,
  ailogSummarizeStart,
  ailogSummarizeStatus,
  ailogReworkRankings,
  ailogSeries,
  ailogSessionDetail,
  ailogSessions,
  ailogSessionSummarize,
  ailogSessionTranscript,
  ailogSetUsdJpyRate,
  ailogUsageRhythm,
  buildRange,
  configureUsdJpyRate,
  DEFAULT_USD_JPY_RATE,
  emptyFilters,
  errorMessage,
  type AilogRange,
  type AilogGranularity,
  type BreakdownReport,
  type IndexProgress,
  type IndexStatus,
  type SummarizeProgress,
  type SummarizeStatus,
  type ModelsReport,
  type HandoffsReport,
  type Overview,
  type SeriesReport,
  type SessionDetail,
  type TranscriptReport,
  type SessionsReport,
  type RangePreset,
  type RangeOut,
  type SeriesGroupBy,
  type SummaryRangePreset,
  type UsageBucket,
  type UsageRhythmReport,
  type PivotAxis,
  type PivotReport,
  type ReworkRankingsReport,
  type Totals,
  granularityFromSeriesAxis,
} from "../lib/ailog";
import type { UsageMetric, RhythmMetric } from "../components/ailog/usageModel";
import { nextPivotAxes } from "../components/ailog/crossTableModel";

export const SESSION_PAGE_SIZE = 100;

export type AilogSection = "breakdown" | "comparison" | "sessions" | "rework" | "handoffs" | "activity";

export type SessionSort = "cost" | "rework" | "recent" | "turns";
export type BreakdownDimension = "project" | "branch" | "effort" | "origin" | "title" | "agent";

export interface Async<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  loadedAt: number | null;
}

export interface JobState<S, P> {
  status: S | null;
  progress: P | null;
  statusError: string | null;
  actionError: string | null;
  dismissedError: string | null;
  eventsAvailable: boolean;
}

export function jobBackgroundError<S extends { running: boolean; lastError: string | null }>(job: JobState<S, unknown>): string | null {
  const { status, dismissedError } = job;
  return !status?.running && status?.lastError && status.lastError !== dismissedError ? status.lastError : null;
}

export function jobDisplayError<S extends { running: boolean; lastError: string | null }>(job: JobState<S, unknown>): string | null {
  return job.actionError ?? job.statusError ?? jobBackgroundError(job);
}

export interface AilogSelectionPart { key: string; label: string; }
export interface AilogSelection {
  model?: AilogSelectionPart;
  project?: AilogSelectionPart;
}

export interface ReportSnapshotStatus {
  savedAt: number;
  stale: boolean;
  refreshing: boolean;
}

type SnapshotReport<T> = T & { cache?: { savedAt: number; stale: boolean } };
type RefreshOptions = { force?: boolean; revalidate?: boolean };
type OverviewRefreshOptions = RefreshOptions & { comparePrevious?: boolean };

interface AilogState {
  breakdownAxis: "usage" | "work" | BreakdownDimension;
  setAilogBreakdownAxis: (axis: "usage" | "work" | BreakdownDimension) => void;
  activeSection: AilogSection;
  setActiveSection: (section: AilogSection) => void;
  // --- range / filters ---
  preset: RangePreset;
  customFrom: string;
  customTo: string;
  /** Stable instant used to turn a relative preset into a cacheable from/to pair. */
  rangeAnchor: number;
  summaryPreset: SummaryRangePreset;
  excludeSynthetic: boolean;
  includeSidechain: boolean;
  granularity: AilogGranularity;
  usageSeriesAxis: SeriesGroupBy;
  pivotRowBy: PivotAxis;
  pivotColBy: PivotAxis;
  sessionSort: SessionSort;
  sessionPage: number;
  sessionQuery: string;
  sessionAppliedQuery: string;
  sessionAppliedSort: SessionSort;
  sessionAppliedPage: number;
  selection: AilogSelection | null;
  breakdownDimension: BreakdownDimension;

  // --- data ---
  overview: Overview | null;
  reportSnapshots: Record<string, ReportSnapshotStatus>;
  /** Adjacent, equal-length prior period. Missing data is non-fatal. */
  previousTotals: Totals | null;
  previousTotalsStatus: "idle" | "loading" | "ready" | "error";
  series: SeriesReport | null;
  models: ModelsReport | null;
  modelsLoading: boolean;
  modelsError: string | null;
  projects: BreakdownReport | null;
  breakdown: BreakdownReport | null;
  /** Scoped to the breakdown section; see `refreshBreakdown`. */
  breakdownError: string | null;
  breakdownLoading: boolean;
  sessions: SessionsReport | null;
  sessionLoading: boolean;
  sessionError: string | null;
  detail: SessionDetail | null;
  detailKey: { kind: string; sessionId: string } | null;
  transcript: TranscriptReport | null;
  transcriptLoading: boolean;
  transcriptError: string | null;
  sessionSummarizing: boolean;
  sessionSummarizeError: string | null;

  // --- status ---
  loading: boolean;
  loadedAt: number | null;
  dashboardError: string | null;
  detailLoading: boolean;
  detailError: string | null;
  index: JobState<IndexStatus, IndexProgress>;
  summarize: JobState<SummarizeStatus, SummarizeProgress>;
  usageMetric: UsageMetric;
  usageStack: "absolute" | "share";
  usageBucket: UsageBucket;
  usageSeries: SeriesReport | null;
  usageRhythm: UsageRhythmReport | null;
  usageRhythmMetric: RhythmMetric;
  usageRhythmLoading: boolean;
  usageRhythmError: string | null;
  usageRhythmOpen: boolean;
  usageLoading: boolean;
  usageError: string | null;
  reworkRankings: ReworkRankingsReport | null;
  reworkRankingsRange: RangeOut | null;
  reworkRankingsLoading: boolean;
  reworkRankingsError: string | null;
  /** True only while the "つまずいた場所" block is mounted. */
  reworkRankingsOpen: boolean;
  handoffs: HandoffsReport | null;
  handoffsLoading: boolean;
  handoffsError: string | null;
  /** True only while the handoffs block is mounted. */
  handoffsOpen: boolean;
  pivot: PivotReport | null;
  pivotLoading: boolean;
  pivotError: string | null;
  /** Latest usage-surface load duration, measured in the renderer. */
  lastLoadMs: number | null;
  /** Yen per USD used by formatMoney. Backend costs stay in USD. */
  usdJpyRate: number;

  // --- actions ---
  setPreset: (preset: RangePreset) => void;
  setCustomRange: (from: string, to: string) => void;
  setUsageMetric: (metric: UsageMetric) => void;
  setUsageRhythmMetric: (metric: RhythmMetric) => void;
  setUsageStack: (stack: "absolute" | "share") => void;
  setUsageBucket: (bucket: UsageBucket) => void;
  setUsageSeriesAxis: (axis: SeriesGroupBy) => void;
  setPivotRowBy: (axis: PivotAxis) => void;
  setPivotColBy: (axis: PivotAxis) => void;
  refreshUsage: (options?: RefreshOptions) => Promise<void>;
  refreshUsageRhythm: (options?: RefreshOptions) => Promise<void>;
  setUsageRhythmOpen: (open: boolean) => void;
  refreshReworkRankings: (options?: RefreshOptions) => Promise<void>;
  setReworkRankingsOpen: (open: boolean) => void;
  refreshModelHandoffs: (options?: RefreshOptions) => Promise<void>;
  setHandoffsOpen: (open: boolean) => void;
  refreshPivot: (options?: RefreshOptions) => Promise<void>;
  /** Fetches the usage surface (series, dashboard, breakdown, pivot). Never starts LLM work. */
  loadUsage: (options?: RefreshOptions) => Promise<void>;
  setSummaryPreset: (preset: SummaryRangePreset) => void;
  setExcludeSynthetic: (value: boolean) => void;
  setIncludeSidechain: (value: boolean) => void;
  setGranularity: (value: AilogGranularity) => void;
  setSessionSort: (value: SessionSort) => void;
  setSessionPage: (value: number) => void;
  setSessionQuery: (value: string) => void;
  setSelection: (selection: AilogSelection | null) => void;
  setBreakdownDimension: (value: BreakdownDimension) => void;
  currentRange: () => AilogRange | null;
  refresh: (options?: RefreshOptions) => Promise<void>;
  refreshOverview: (options?: OverviewRefreshOptions) => Promise<void>;
  refreshModels: (options?: RefreshOptions) => Promise<void>;
  refreshBreakdown: (options?: RefreshOptions) => Promise<void>;
  refreshSessions: (options?: RefreshOptions) => Promise<void>;
  openDetail: (kind: string, sessionId: string) => Promise<void>;
  refreshDetail: () => Promise<void>;
  loadTranscript: (kind: string, sessionId: string) => Promise<void>;
  summarizeSession: (kind: string, sessionId: string) => Promise<void>;
  closeDetail: () => void;
  setUsdJpyRate: (rate: number) => void;
  loadUsdJpyRate: () => Promise<void>;
  dismissIndexError: () => void;
  dismissSummarizeError: () => void;
  setIndexEventsAvailable: (available: boolean) => void;
  setSummarizeEventsAvailable: (available: boolean) => void;
  refreshIndexStatus: () => Promise<void>;
  applyIndexProgress: (progress: IndexProgress) => void;
  startIndex: (full: boolean) => Promise<void>;
  cancelIndex: () => Promise<void>;
  refreshSummarizeStatus: () => Promise<void>;
  applySummarizeProgress: (progress: SummarizeProgress) => void;
  startSummarize: (force?: boolean) => Promise<void>;
  cancelSummarize: () => Promise<void>;
}

let refreshSeq = 0;
let modelsSeq = 0;
let detailSeq = 0;
let transcriptSeq = 0;
let breakdownSeq = 0;
let usageSeq = 0;
let reworkSeq = 0;
let handoffSeq = 0;
let pivotSeq = 0;
let sessionSeq = 0;
let rhythmSeq = 0;
let usageLoadSeq = 0;
let cacheEpoch = 0;
let reportValueVersion = 0;

interface ReportLease extends AilogReportRequest { shared: boolean }
const activeReportLeases = new Map<string, Set<ReportLease>>();
let reportRequestId = 0;
function newReportLease(channel: string): ReportLease {
  let pending = activeReportLeases.get(channel);
  if (!pending) { pending = new Set(); activeReportLeases.set(channel, pending); }
  const supersedes: number[] = [];
  for (const old of pending) {
    if (!old.shared && !old.cancelled) { old.cancelled = true; supersedes.push(old.id); }
  }
  const lease: ReportLease = { id: ++reportRequestId, supersedes, channel, shared: false };
  pending.add(lease);
  return lease;
}

interface CachedResource<T> {
  epoch: number;
  requestVersion: number;
  valueVersion: number;
  lease?: ReportLease;
  value?: T;
  pending?: Promise<T>;
  generation: number;
  snapshot?: T;
  listeners?: Set<(value: T) => void>;
}

interface PeriodCache {
  overview: CachedResource<Overview>;
  models: Map<AilogGranularity, CachedResource<ModelsReport>>;
  handoffs: Map<AilogGranularity, CachedResource<HandoffsReport>>;
  usage: Map<string, CachedResource<SeriesReport>>;
  rhythm: CachedResource<UsageRhythmReport>;
  sessions: Map<string, CachedResource<SessionsReport>>;
  breakdown: Map<BreakdownDimension, CachedResource<BreakdownReport>>;
  pivot: Map<string, CachedResource<PivotReport>>;
}

interface CacheContext {
  key: string;
  range: AilogRange;
  filters: ReturnType<typeof emptyFilters>;
  granularity: AilogGranularity;
}

export const AILOG_PERIOD_CACHE_LIMIT = 8;
export const AILOG_RESOURCE_CACHE_LIMIT = 24;

function touchBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}

const periodCache = new Map<string, PeriodCache>();
const previousTotalsCache = new Map<string, CachedResource<Totals>>();
const reworkRankingsCache = new Map<string, CachedResource<ReworkRankingsReport>>();

function resource<T>(): CachedResource<T> {
  return { epoch: cacheEpoch, requestVersion: 0, valueVersion: 0, generation: 0 };
}

function periodEntry(key: string): PeriodCache {
  let entry = periodCache.get(key);
  if (!entry) {
    entry = {
      overview: resource<Overview>(),
      models: new Map(),
      handoffs: new Map(),
      usage: new Map(),
      rhythm: resource<UsageRhythmReport>(),
      sessions: new Map(),
      breakdown: new Map(),
      pivot: new Map(),
    };
  }
  touchBounded(periodCache, key, entry, AILOG_PERIOD_CACHE_LIMIT);
  return entry;
}

function mapResource<K, T>(map: Map<K, CachedResource<T>>, key: K): CachedResource<T> {
  let entry = map.get(key);
  if (!entry) {
    entry = resource<T>();
  }
  touchBounded(map, key, entry, AILOG_RESOURCE_CACHE_LIMIT);
  return entry;
}

function previousTotalsResource(key: string): CachedResource<Totals> {
  let entry = previousTotalsCache.get(key);
  if (!entry) {
    entry = resource<Totals>();
  }
  touchBounded(previousTotalsCache, key, entry, AILOG_PERIOD_CACHE_LIMIT);
  return entry;
}

function reworkRankingsResource(key: string): CachedResource<ReworkRankingsReport> {
  let entry = reworkRankingsCache.get(key);
  if (!entry) {
    entry = resource<ReworkRankingsReport>();
  }
  touchBounded(reworkRankingsCache, key, entry, AILOG_PERIOD_CACHE_LIMIT);
  return entry;
}

/**
 * Requests one resource at most once per cache key. A forced refresh advances
 * the per-resource generation, so an older response cannot replace it.
 */
function fetchOnce<T>(
  entry: CachedResource<T>,
  channel: string,
  load: (publish: (value: T) => void) => Promise<T>,
  force = false,
  onSnapshot?: (value: T) => void,
): { promise: Promise<T>; pending: boolean } {
  if (!force && entry.pending && !entry.lease?.cancelled) {
    if (entry.lease) entry.lease.shared = true;
    if (onSnapshot) {
      entry.listeners?.add(onSnapshot);
      if (entry.snapshot !== undefined) onSnapshot(entry.snapshot);
    }
    return { promise: entry.pending, pending: true };
  }
  if (!force && entry.value !== undefined) return { promise: Promise.resolve(entry.value), pending: false };
  const lease = newReportLease(channel);
  entry.lease = lease;
  const generation = ++entry.generation;
  const requestVersion = ++reportValueVersion;
  entry.requestVersion = requestVersion;
  // Once revalidation starts, a failed request must not promote the earlier
  // memory value back to a current result on the next ordinary open/retry.
  entry.value = undefined;
  entry.snapshot = undefined;
  entry.listeners = new Set(onSnapshot ? [onSnapshot] : []);
  const publish = (value: T) => {
    if (entry.generation !== generation) return;
    entry.snapshot = value;
    entry.listeners?.forEach((listener) => listener(value));
  };
  const pending = withAilogReportRequest(lease, () => load(publish)).then((value) => {
    if (lease.cancelled) throw "AILOG_REPORT_CANCELLED";
    if (entry.generation === generation) {
      entry.value = value;
      entry.valueVersion = requestVersion;
      entry.snapshot = undefined;
    }
    return value;
  }).finally(() => {
    activeReportLeases.get(channel)?.delete(lease);
    if (entry.generation === generation) {
      entry.lease = undefined;
      entry.pending = undefined;
      entry.listeners = undefined;
    }
  });
  entry.pending = pending;
  return { promise: pending, pending: true };
}

/** Existing async commands carry this opt-in control inside their filters.
 * A matching revision and exact range are reusable; stale snapshots revalidate.
 * Older backends simply ignore the extra filter and return the fresh report.
 */
async function loadReport<T>(
  filters: ReturnType<typeof emptyFilters>,
  load: (filters: ReturnType<typeof emptyFilters>) => Promise<T>,
  publish: (value: T) => void,
  force = false,
): Promise<T> {
  const request = currentAilogReportRequest();
  const preferred = { ...filters, reportCache: force ? "refresh" : "prefer" };
  const first = await load(preferred) as SnapshotReport<T>;
  if (!first?.cache) return first;
  if (!first.cache.stale) {
    // The backend checked source revision, compiled rules and exact bounds.
    const { cache: _validated, ...current } = first;
    return current as T;
  }
  publish(first);
  const fresh = { ...filters, reportCache: "refresh" };
  return withAilogReportRequest(request, () => load(fresh));
}

function snapshotStatuses<T>(
  current: Record<string, ReportSnapshotStatus>,
  slot: string,
  report: T | null,
  refreshing = false,
): Record<string, ReportSnapshotStatus> {
  const next = { ...current };
  const info = (report as SnapshotReport<T> | null)?.cache;
  if (info) next[slot] = { ...info, refreshing };
  else if (refreshing && next[slot]) next[slot] = { ...next[slot], refreshing: true };
  else delete next[slot];
  return next;
}

function failedSnapshotStatus(current: Record<string, ReportSnapshotStatus>, slot: string): Record<string, ReportSnapshotStatus> {
  return current[slot] ? { ...current, [slot]: { ...current[slot], refreshing: false } } : current;
}

function resolvedRangeForKey(
  preset: RangePreset,
  customFrom: string,
  customTo: string,
  anchor: number,
): { from: number; to: number } | null {
  const custom = buildRange(preset, customFrom, customTo);
  if (!custom) return null;
  if (preset === "custom") return { from: custom.from!, to: custom.to! };
  const periodAnchor = anchor;
  const day = 86_400_000;
  const from = preset === "7d" ? periodAnchor - 7 * day
    : preset === "30d" ? periodAnchor - 30 * day
      : preset === "90d" ? periodAnchor - 90 * day
        : preset === "ytd" ? Date.UTC(new Date(periodAnchor).getUTCFullYear(), 0, 1)
          : Number.MIN_SAFE_INTEGER;
  return { from, to: periodAnchor };
}

function cacheContext(state: Pick<AilogState, "preset" | "customFrom" | "customTo" | "rangeAnchor" | "includeSidechain" | "selection" | "granularity" | "usageSeriesAxis">): CacheContext | null {
  const range = buildRange(state.preset, state.customFrom, state.customTo);
  const resolvedRange = resolvedRangeForKey(state.preset, state.customFrom, state.customTo, state.rangeAnchor);
  if (!range || !resolvedRange) return null;
  const filters = selectionFilters(
    { ...emptyFilters(), includeSidechain: true },
    state.selection,
  );
  const key = JSON.stringify({
    from: resolvedRange.from,
    to: resolvedRange.to,
    includeSidechain: true,
    // Chart axes are resource inputs, not inputs to the period's overview,
    // breakdowns, session pages or usage rhythm.
    filters: {
      kinds: [...filters.kinds].sort(),
      models: [...filters.models].sort(),
      projects: [...filters.projects].sort(),
      branches: [...filters.branches].sort(),
      efforts: [...filters.efforts].sort(),
      origins: [...filters.origins].sort(),
      minCost: filters.minCost ?? null,
      query: filters.query ?? null,
    },
  });
  // Send the anchor a relative preset is measured from, not the instants it
  // resolves to. Every report resolves the preset against its own clock, so two
  // calls a millisecond apart used to cover different windows — and the usage
  // panels, which compare their range against the overview's, could never agree
  // and showed "no records" over full data. Passing from/to instead would work
  // too, but an explicit bound outranks a preset by contract and would relabel
  // the named period as a custom one.
  const requestRange: AilogRange = state.preset === "custom"
    ? range
    : { preset: state.preset, anchor: resolvedRange.to };
  return { key, range: requestRange, filters, granularity: state.granularity };
}

/** Pending flags follow actual cache misses, including later prefetch phases. */
function plannedLoadingFlags(state: AilogState, options: RefreshOptions = {}): Partial<AilogState> {
  const context = cacheContext(state);
  const names = ["loading", "modelsLoading", "usageLoading", "breakdownLoading", "pivotLoading",
    "sessionLoading", "reworkRankingsLoading", "handoffsLoading", "usageRhythmLoading"] as const;
  if (!context) return { ...Object.fromEntries(names.map(name => [name, false])), previousTotalsStatus: "idle" };
  const entry = periodCache.get(context.key);
  const needs = (resource: { value?: unknown } | undefined) => Boolean(options.force || options.revalidate || resource?.value === undefined);
  const sessionKey = JSON.stringify({ context: context.key, query: state.sessionQuery.trim(),
    sort: state.sessionSort, page: state.sessionPage, includeSidechain: state.includeSidechain });
  const rework = reworkRankingsContext(state);
  return {
    loading: needs(entry?.overview), usageLoading: needs(entry?.usage.get(state.usageBucket + ":" + state.usageSeriesAxis)),
    modelsLoading: needs(entry?.models.get(context.granularity)), breakdownLoading: needs(entry?.breakdown.get(state.breakdownDimension)),
    pivotLoading: needs(entry?.pivot.get(state.pivotRowBy + ":" + state.pivotColBy)),
    sessionLoading: needs(entry?.sessions.get(sessionKey)), usageRhythmLoading: needs(entry?.rhythm),
    handoffsLoading: needs(entry?.handoffs.get(context.granularity)),
    reworkRankingsLoading: needs(rework ? reworkRankingsCache.get(rework.key) : undefined),
  };
}

function isCurrentContext(get: () => AilogState, key: string): boolean {
  return cacheContext(get())?.key === key;
}

function clearAilogCaches(): void {
  periodCache.clear();
  previousTotalsCache.clear();
  reworkRankingsCache.clear();
}

/**
 * Drop cached SQL reports and in-flight generations. A response that started
 * before this call must not land as the post-invalidation picture.
 */
function invalidateReportRequests(): void {
  refreshSeq += 1;
  modelsSeq += 1;
  breakdownSeq += 1;
  usageSeq += 1;
  reworkSeq += 1;
  handoffSeq += 1;
  pivotSeq += 1;
  sessionSeq += 1;
  rhythmSeq += 1;
  usageLoadSeq += 1;
}

export function invalidateAilogCaches(): void {
  cacheEpoch += 1;
  invalidateReportRequests();
  clearAilogCaches();
}

function handoffsResetIfContextChanged(
  current: AilogState,
  next: Pick<AilogState, "preset" | "customFrom" | "customTo" | "rangeAnchor" | "includeSidechain" | "selection" | "granularity" | "usageSeriesAxis">,
): Partial<AilogState> {
  const currentKey = cacheContext(current)?.key ?? null;
  const nextKey = cacheContext(next)?.key ?? null;
  if (nextKey === currentKey && next.granularity === current.granularity) return {};
  return {
    handoffsError: null,
    handoffsLoading: true,
  };
}

function reworkContextKey(
  state: Pick<AilogState, "preset" | "customFrom" | "customTo" | "rangeAnchor" | "includeSidechain" | "selection">,
): string | null {
  return reworkRankingsContext(state)?.key ?? null;
}

/** Keep the on-screen ranking until the resolved period/filters actually change. */
function reworkResetIfContextChanged(
  current: AilogState,
  next: Pick<AilogState, "preset" | "customFrom" | "customTo" | "rangeAnchor" | "includeSidechain" | "selection">,
): Partial<AilogState> {
  const currentKey = reworkContextKey(current);
  const nextKey = reworkContextKey(next);
  if (nextKey === currentKey) return {};
  return {
    reworkRankingsError: null,
    reworkRankingsLoading: true,
    previousTotals: null,
    previousTotalsStatus: "loading",
  };
}

function previousRange(range: { from: number; to: number }): AilogRange {
  const length = range.to - range.from + 1;
  return { from: range.from - length, to: range.from - 1 };
}

function previousTotalsKey(range: AilogRange, filters: ReturnType<typeof emptyFilters>): string {
  return JSON.stringify({
    range,
    filters: {
      kinds: [...filters.kinds].sort(),
      models: [...filters.models].sort(),
      projects: [...filters.projects].sort(),
      branches: [...filters.branches].sort(),
      efforts: [...filters.efforts].sort(),
      origins: [...filters.origins].sort(),
      includeSidechain: filters.includeSidechain,
      minCost: filters.minCost ?? null,
      query: filters.query ?? null,
    },
  });
}

/**
 * Rankings do not depend on series axis / granularity, so they live on a
 * narrower key than the dashboard cache. Changing the chart grouping must
 * not refetch this report.
 */
function reworkRankingsContext(
  state: Pick<AilogState, "preset" | "customFrom" | "customTo" | "rangeAnchor" | "includeSidechain" | "selection">,
): { key: string; range: AilogRange; displayRange: RangeOut; filters: ReturnType<typeof emptyFilters> } | null {
  const range = buildRange(state.preset, state.customFrom, state.customTo);
  const resolvedRange = resolvedRangeForKey(state.preset, state.customFrom, state.customTo, state.rangeAnchor);
  if (!range || !resolvedRange) return null;
  const filters = selectionFilters(
    { ...emptyFilters(), includeSidechain: true },
    state.selection,
  );
  return {
    key: JSON.stringify({
      from: resolvedRange.from,
      to: resolvedRange.to,
      includeSidechain: true,
      filters: {
        kinds: [...filters.kinds].sort(),
        models: [...filters.models].sort(),
        projects: [...filters.projects].sort(),
        branches: [...filters.branches].sort(),
        efforts: [...filters.efforts].sort(),
        origins: [...filters.origins].sort(),
        minCost: filters.minCost ?? null,
        query: filters.query ?? null,
      },
    }),
    range: state.preset === "custom" ? range : { preset: state.preset, anchor: resolvedRange.to },
    displayRange: { ...resolvedRange, label: state.preset },
    filters,
  };
}

/**
 * A selection the backend can honour: model families and project labels are
 * both real filter inputs on every `ailog_*` query. Work tags are not, so a tag
 * selection never claims to have narrowed the aggregates.
 */
export function isServerFilterable(
  selection: AilogSelection | null,
): boolean {
  return Boolean(selection?.model || selection?.project);
}

export function selectionFilters<T extends { models: string[]; projects: string[] }>(
  filters: T,
  selection: AilogSelection | null,
): T {
  if (!isServerFilterable(selection) || !selection) return filters;
  let out = filters;
  if (selection.model) out = { ...out, models: [selection.model.key] };
  if (selection.project) out = { ...out, projects: [selection.project.key] };
  return out;
}

const initialState = {
  breakdownAxis: "usage" as "usage" | "work" | BreakdownDimension,
  activeSection: "breakdown" as AilogSection,
  preset: "30d" as RangePreset,
  customFrom: "",
  customTo: "",
  rangeAnchor: Date.now(),
  summaryPreset: "7d" as SummaryRangePreset,
  excludeSynthetic: true,
  includeSidechain: false,
  granularity: "raw" as const,
  usageSeriesAxis: "model_raw" as SeriesGroupBy,
  pivotRowBy: "project" as PivotAxis,
  pivotColBy: "model_raw" as PivotAxis,
  sessionSort: "rework" as SessionSort,
  sessionPage: 0,
  sessionQuery: "",
  sessionAppliedQuery: "",
  sessionAppliedSort: "rework" as SessionSort,
  sessionAppliedPage: 0,
  selection: null,
  breakdownDimension: "project" as BreakdownDimension,
  overview: null,
  reportSnapshots: {},
  previousTotals: null,
  previousTotalsStatus: "idle" as const,
  series: null,
  models: null,
  modelsLoading: false,
  modelsError: null,
  projects: null,
  breakdown: null,
  breakdownError: null,
  breakdownLoading: false,
  sessions: null,
  sessionLoading: false,
  sessionError: null,
  detail: null,
  detailKey: null,
  transcript: null,
  transcriptLoading: false,
  transcriptError: null,
  sessionSummarizing: false,
  sessionSummarizeError: null,
  loading: false,
  loadedAt: null,
  dashboardError: null,
  detailLoading: false,
  detailError: null,
  index: { status: null, progress: null, statusError: null, actionError: null, dismissedError: null, eventsAvailable: true },
  summarize: { status: null, progress: null, statusError: null, actionError: null, dismissedError: null, eventsAvailable: true },
  // Fresh input/output is the default: measured in total tokens the picture is
  // 95% cache reads, which answers a different question than "how much did I
  // actually put through a model".
  usageMetric: "ioTokens" as UsageMetric,
  usageStack: "absolute" as "absolute" | "share",
  usageBucket: "day" as UsageBucket,
  usageSeries: null,
  usageRhythm: null,
  usageRhythmMetric: "ioTokens" as RhythmMetric,
  usageRhythmLoading: false,
  usageRhythmError: null,
  usageRhythmOpen: false,
  usageLoading: false,
  usageError: null,
  reworkRankings: null,
  reworkRankingsRange: null,
  reworkRankingsLoading: false,
  reworkRankingsError: null,
  reworkRankingsOpen: false,
  handoffs: null,
  handoffsLoading: false,
  handoffsError: null,
  handoffsOpen: false,
  pivot: null,
  pivotLoading: false,
  pivotError: null,
  lastLoadMs: null,
  usdJpyRate: DEFAULT_USD_JPY_RATE,
};

/** Seed only a complete, current raw-model day; partial edges need a new read. */
function seedDayUsage(current: AilogState, next: AilogState): void {
  const report = current.usageSeries;
  const before = resolvedRangeForKey(current.preset, current.customFrom, current.customTo, current.rangeAnchor);
  const after = resolvedRangeForKey(next.preset, next.customFrom, next.customTo, next.rangeAnchor);
  const context = cacheContext(next);
  const originalContext = cacheContext(current);
  const original = originalContext && periodCache.get(originalContext.key)?.usage.get("day:model_raw");
  // Displayed data survives invalidation; only a still-current resource may seed.
  if (!original || original.epoch !== cacheEpoch || original.pending || original.value !== report) return;
  if (!report || !before || !after || !context || current.usageLoading || current.usageError
    || (report as SnapshotReport<SeriesReport>).cache || report.bucket !== "day" || report.groupBy !== "model_raw"
    || (report.range.from !== before.from && !(current.preset === "all" && report.range.from === -(2 ** 61))) || report.range.to !== before.to
    || after.to - after.from + 1 !== 86_400_000 || after.from < report.range.from || after.to > report.range.to) return;
  const buckets = report.buckets.filter(bucket => bucket.bucket === after.from);
  const classes = ["priced", "local", "internal", "flat", "reported", "unknown"] as const;
  const priceCoverage = Object.fromEntries(classes.map(key => [key, { models: [] as string[], tokens: 0 }])) as Pick<SeriesReport["priceCoverage"], typeof classes[number]>;
  for (const group of buckets.flatMap(bucket => bucket.groups)) {
    // The unknown sentinel combines absent and literally named models.
    if (group.group === "(unknown)") return;
    const found = classes.filter(key => report.priceCoverage[key].models.includes(group.group));
    if (found.length !== 1) return;
    const item = priceCoverage[found[0]];
    item.models.push(group.group);
    item.tokens += group.input + group.output + group.cacheRead + group.cacheWrite;
  }
  for (const key of classes) priceCoverage[key].models.sort();
  const total = classes.filter(key => key !== "internal").reduce((sum,key) => sum + priceCoverage[key].tokens,0);
  const day: SeriesReport = { ...report, range: { ...after, label: "custom" }, buckets,
    priceCoverage: { ...priceCoverage, coveredTokenRatio: total > 0 ? (total - priceCoverage.unknown.tokens) / total : 1 } };
  const destination = mapResource(periodEntry(context.key).usage, "day:model_raw");
  // A previously requested day (including a failed refresh) outranks its parent.
  if (destination.pending || destination.requestVersion > original.valueVersion || destination.valueVersion > original.valueVersion) return;
  destination.value = day;
  destination.valueVersion = original.valueVersion;
}

export const useAilogStore = create<AilogState>((set, get) => ({
  ...initialState,

  setUsdJpyRate: (rate) => {
    const next = configureUsdJpyRate(rate);
    set({ usdJpyRate: next });
    void ailogSetUsdJpyRate(next).catch((error) => {
      quarantineTerminalPersistentStorageError(error);
    });
  },
  loadUsdJpyRate: async () => {
    try {
      const rate = configureUsdJpyRate(await ailogGetUsdJpyRate());
      set({ usdJpyRate: rate });
    } catch {
      set({ usdJpyRate: configureUsdJpyRate(DEFAULT_USD_JPY_RATE) });
    }
  },

  setUsageRhythmMetric: (usageRhythmMetric) => set({ usageRhythmMetric }),
  setActiveSection: (activeSection) => set({ activeSection }),
  setAilogBreakdownAxis: (breakdownAxis) => set({ breakdownAxis }),

  setPreset: (preset) => {
    const current = get();
    if (current.preset === preset) return;
    const next = { ...current, preset, selection: null };
    invalidateReportRequests();
    set({
      preset,
      loading: true, dashboardError: null, modelsLoading: true, modelsError: null,
      usageLoading: true, usageError: null, breakdownLoading: true, breakdownError: null,
      pivotLoading: true, pivotError: null, sessionLoading: true, sessionError: null,
      reportSnapshots: {},
      usageRhythmLoading: true,
      usageRhythmError: null,
      sessionPage: 0,
      selection: null,
      previousTotals: null,
      previousTotalsStatus: "idle",
      ...reworkResetIfContextChanged(current, next),
      ...handoffsResetIfContextChanged(current, next),
      ...plannedLoadingFlags(next),
    });
  },

  setCustomRange: (customFrom, customTo) => {
    const current = get();
    if (current.preset === "custom" && current.customFrom === customFrom && current.customTo === customTo) return;
    const next = { ...current, customFrom, customTo, preset: "custom" as const };
    seedDayUsage(current, next);
    invalidateReportRequests();
    set({
      customFrom,
      customTo,
      preset: "custom",
      reportSnapshots: {},
      loading: true, dashboardError: null, modelsLoading: true, modelsError: null,
      usageLoading: true, usageError: null, breakdownLoading: true, breakdownError: null,
      pivotLoading: true, pivotError: null, sessionLoading: true, sessionError: null,
      usageRhythmLoading: true,
      usageRhythmError: null,
      sessionPage: 0,
      previousTotals: null,
      previousTotalsStatus: "idle",
      ...reworkResetIfContextChanged(current, next),
      ...handoffsResetIfContextChanged(current, next),
      ...plannedLoadingFlags(next),
    });
  },

  setSummaryPreset: (summaryPreset) => {
    set({ summaryPreset });
    void get().refreshSummarizeStatus();
  },

  setExcludeSynthetic: (excludeSynthetic) => set({ excludeSynthetic }),
  setIncludeSidechain: (includeSidechain) => {
    const current = get();
    if (current.includeSidechain === includeSidechain) return;
    sessionSeq += 1;
    set({ includeSidechain, sessions: null, sessionLoading: false, sessionError: null });
    void get().refreshSessions();
  },
  setGranularity: (granularity) => {
    const current = get();
    if (current.granularity === granularity) return;
    modelsSeq += 1;
    handoffSeq += 1;
    set({
      granularity,
      models: null, modelsLoading: false, modelsError: null,
      ...handoffsResetIfContextChanged(current, { ...current, granularity }),
    });
  },
  setUsageSeriesAxis: (usageSeriesAxis) => {
    const current = get();
    if (current.usageSeriesAxis === usageSeriesAxis) return;
    const granularity = granularityFromSeriesAxis(usageSeriesAxis);
    if (current.usageSeriesAxis !== usageSeriesAxis) usageSeq += 1;
    if (current.granularity !== granularity) { modelsSeq += 1; handoffSeq += 1; }
    set({
      usageSeriesAxis,
      granularity,
      ...(current.granularity !== granularity ? { models: null, modelsLoading: false, modelsError: null } : {}),
      ...(current.usageSeriesAxis !== usageSeriesAxis ? { usageSeries: null, usageLoading: false, usageError: null, reportSnapshots: snapshotStatuses(current.reportSnapshots, "usage", null) } : {}),
      ...handoffsResetIfContextChanged(current, { ...current, usageSeriesAxis, granularity }),
      ...plannedLoadingFlags({ ...current, usageSeriesAxis, granularity }),
    });
  },
  setPivotRowBy: (rowBy) => {
    const next = nextPivotAxes({ rowBy: get().pivotRowBy, colBy: get().pivotColBy }, { rowBy });
    set({ pivotRowBy: next.rowBy, pivotColBy: next.colBy, pivot: null, pivotError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "pivot", null) });
    void get().refreshPivot();
  },
  setPivotColBy: (colBy) => {
    const next = nextPivotAxes({ rowBy: get().pivotRowBy, colBy: get().pivotColBy }, { colBy });
    set({ pivotRowBy: next.rowBy, pivotColBy: next.colBy, pivot: null, pivotError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "pivot", null) });
    void get().refreshPivot();
  },
  setSessionSort: (sessionSort) => {
    set({ sessionSort, sessionPage: 0 });
    void get().refreshSessions();
  },
  setSessionPage: (sessionPage) => {
    set({ sessionPage: Math.max(0, sessionPage) });
    void get().refreshSessions();
  },
  setSessionQuery: (sessionQuery) => set({ sessionQuery, sessionPage: 0 }),
  setSelection: (selection) => {
    const current = get();
    const nextSelection = selection && (selection.model || selection.project) ? selection : null;
    invalidateReportRequests();
    set({
      selection: nextSelection,
      reportSnapshots: {},
      sessionPage: 0,
      previousTotals: null,
      previousTotalsStatus: "idle",
      modelsLoading: true,
      modelsError: null,
      dashboardError: null,
      usageLoading: true, usageError: null,
      breakdownLoading: true, breakdownError: null,
      pivotLoading: true, pivotError: null,
      sessionLoading: true, sessionError: null,
      usageRhythmLoading: true,
      usageRhythmError: null,
      loading: true,
      ...reworkResetIfContextChanged(current, { ...current, selection: nextSelection }),
      ...handoffsResetIfContextChanged(current, { ...current, selection: nextSelection }),
    });
  },
  setBreakdownDimension: (breakdownDimension) => {
    if (get().breakdownDimension === breakdownDimension) return;
    breakdownSeq += 1;
    set({ breakdownDimension, breakdown: null, breakdownLoading: false, breakdownError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "breakdown", null), ...plannedLoadingFlags({ ...get(), breakdownDimension }) });
  },

  currentRange: () => {
    const { preset, customFrom, customTo } = get();
    return buildRange(preset, customFrom, customTo);
  },

  refresh: async (options = {}) => {
    const overview = get().refreshOverview({ ...options, comparePrevious: true });
    void get().refreshModels(options);
    void get().refreshSessions(options);
    await overview;
  },

  refreshModels: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const mySeq = ++modelsSeq;
    const cached = fetchOnce(
      mapResource(periodEntry(context.key).models, context.granularity),
      "models",
      () => ailogModels(context.range, context.filters, { granularity: context.granularity, bucket: "day" }),
      options.force || options.revalidate,
    );
    if (cached.pending) set({ modelsLoading: true, modelsError: null });
    try {
      const models = await cached.promise;
      if (mySeq !== modelsSeq || get().granularity !== context.granularity || !isCurrentContext(get, context.key)) return;
      set({ models, modelsLoading: false, modelsError: null });
    } catch (error) {
      if (mySeq !== modelsSeq || get().granularity !== context.granularity || !isCurrentContext(get, context.key)) return;
      set({ modelsLoading: false, modelsError: isAilogReportCancelled(error) ? null : errorMessage(error) });
    }
  },

  refreshOverview: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const mySeq = ++refreshSeq;
    const entry = periodEntry(context.key);
    const cached = fetchOnce(
      entry.overview,
      "overview",
      (publish) => loadReport(context.filters, (filters) => ailogOverview(context.range, filters), publish, options.force),
      options.force || options.revalidate,
      (overview) => {
        if (!(mySeq === refreshSeq && isCurrentContext(get, context.key))) return;
        set({ overview, loading: true, dashboardError: null, previousTotals: null, previousTotalsStatus: "idle",
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "overview", overview, true) });
      },
    );
    if (cached.pending) set({ loading: true, dashboardError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "overview", null, true) });
    try {
      const overview = await cached.promise;
      if (mySeq !== refreshSeq || !isCurrentContext(get, context.key)) return;
      set({
        overview,
        reportSnapshots: snapshotStatuses(get().reportSnapshots, "overview", overview),
        previousTotalsStatus: options.comparePrevious && get().preset !== "all" ? "loading" : "idle",
        ...(options.comparePrevious ? {} : { previousTotals: null }),
        loading: false,
        loadedAt: Date.now(),
        dashboardError: null,
      });

      if (!options.comparePrevious) return;

      if (get().preset === "all") {
        set({ previousTotals: null, previousTotalsStatus: "idle" });
        return;
      }

      if (overview.previousTotals) {
        set({ previousTotals: overview.previousTotals, previousTotalsStatus: "ready" });
        return;
      }
      // Older backends do not return the totals they already built.
      const priorRange = previousRange(overview.range);
      const previous = fetchOnce(
        previousTotalsResource(previousTotalsKey(priorRange, context.filters)),
        "overview_previous",
        async () => (await ailogOverview(priorRange, context.filters)).totals,
        options.force || options.revalidate,
      );
      void previous.promise.then((previousTotals) => {
        if (mySeq !== refreshSeq || !isCurrentContext(get, context.key)) return;
        set({ previousTotals, previousTotalsStatus: "ready" });
      }).catch(() => {
        if (mySeq !== refreshSeq || !isCurrentContext(get, context.key)) return;
        // Prior-period context adds interpretation, never a fatal dependency.
        set({ previousTotals: null, previousTotalsStatus: "error" });
      });
    } catch (error) {
      if (mySeq !== refreshSeq || !isCurrentContext(get, context.key)) return;
      // Keep the last successful picture visible while naming the failed
      // refresh. A transient section failure must not blank unrelated evidence.
      const state = get();
      const requested = resolvedRangeForKey(state.preset, state.customFrom, state.customTo, state.rangeAnchor);
      const periodChanged = requested && state.overview && state.overview.range.to !== requested.to;
      set({
        loading: false,
        dashboardError: isAilogReportCancelled(error) ? null : errorMessage(error),
        reportSnapshots: failedSnapshotStatus(state.reportSnapshots, "overview"),
        // Keep comparison values while refreshing. A failed new period cannot
        // present the earlier period's comparison as its own.
        ...(!isAilogReportCancelled(error) && periodChanged ? { previousTotals: null, previousTotalsStatus: "error" as const } : {}),
      });
    }
  },

  refreshBreakdown: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const dimension = get().breakdownDimension;
    const mySeq = ++breakdownSeq;
    const cached = fetchOnce(
      mapResource(periodEntry(context.key).breakdown, dimension),
      "breakdown",
      (publish) => loadReport(context.filters, (filters) => ailogBreakdown(context.range, filters, dimension), publish, options.force),
      options.force || options.revalidate,
      (breakdown) => {
        if (!(mySeq === breakdownSeq && get().breakdownDimension === dimension && isCurrentContext(get, context.key))) return;
        set({ breakdown, breakdownLoading: true, breakdownError: null,
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "breakdown", breakdown, true) });
      },
    );
    if (cached.pending) set({ breakdownLoading: true, breakdownError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "breakdown", null, true) });
    try {
      const breakdown = await cached.promise;
      if (mySeq !== breakdownSeq || get().breakdownDimension !== dimension || !isCurrentContext(get, context.key)) return;
      set({ breakdown, breakdownLoading: false, breakdownError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "breakdown", breakdown) });
    } catch (error) {
      if (mySeq !== breakdownSeq || get().breakdownDimension !== dimension || !isCurrentContext(get, context.key)) return;
      // Scoped to the breakdown section. The global `error` is reserved for
      // `refresh()`, which fetches every report at once: setting it here
      // replaced the whole dashboard with a failure screen even though the
      // overview, series and model tables had all loaded fine.
      set({ breakdownLoading: false, breakdownError: isAilogReportCancelled(error) ? null : errorMessage(error), reportSnapshots: failedSnapshotStatus(get().reportSnapshots, "breakdown") });
    }
  },

  refreshSessions: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const { sessionQuery, sessionSort, sessionPage, includeSidechain } = get();
    const query = sessionQuery.trim();
    const requestKey = JSON.stringify({
      context: context.key,
      query,
      sort: sessionSort,
      page: sessionPage,
      includeSidechain,
    });
    const isCurrentRequest = () => {
      const state = get();
      return requestKey === JSON.stringify({
        context: cacheContext(state)?.key ?? null,
        query: state.sessionQuery.trim(),
        sort: state.sessionSort,
        page: state.sessionPage,
        includeSidechain: state.includeSidechain,
      });
    };
    const mySeq = ++sessionSeq;
    const cached = fetchOnce(
      mapResource(periodEntry(context.key).sessions, requestKey),
      "sessions",
      () => ailogSessions(
        context.range,
        { ...context.filters, includeSidechain, query: query || null },
        { sort: sessionSort, limit: SESSION_PAGE_SIZE, offset: sessionPage * SESSION_PAGE_SIZE },
      ),
      options.force,
    );
    if (cached.pending) set({ sessionLoading: true, sessionError: null });
    try {
      const sessions = await cached.promise;
      if (mySeq !== sessionSeq || !isCurrentRequest()) return;
      set({ sessions, sessionAppliedQuery: query, sessionAppliedSort: sessionSort, sessionAppliedPage: sessionPage, sessionLoading: false, sessionError: null });
    } catch (error) {
      if (mySeq !== sessionSeq || !isCurrentRequest()) return;
      set({
        sessionLoading: false,
        sessionError: isAilogReportCancelled(error) ? null : errorMessage(error),
      });
    }
  },

  loadUsage: async (options = {}) => {
    const current = get();
    const now = Date.now();
    // Reopening/updating must include records up to the current instant. Keep
    // one exact anchor for all reports; normal axis switches reuse it for up
    // to five minutes, but never round a fresh update back into the past.
    if (current.preset !== "custom" && now !== current.rangeAnchor
      && (options.force || options.revalidate || Math.abs(now - current.rangeAnchor) >= 300_000)) {
      invalidateReportRequests();
      clearAilogCaches();
      set({ rangeAnchor: now,
        reportSnapshots: Object.fromEntries(Object.entries(current.reportSnapshots).map(([slot, snapshot]) => [slot, { ...snapshot, refreshing: false }])),
        loading: false, dashboardError: null, usageLoading: false, usageError: null,
        modelsLoading: false, modelsError: null, breakdownLoading: false, breakdownError: null,
        pivotLoading: false, pivotError: null, sessionLoading: false, sessionError: null,
        usageRhythmLoading: false, usageRhythmError: null, reworkRankingsLoading: false, reworkRankingsError: null,
        handoffsLoading: false, handoffsError: null });
    }
    const startedAt = performance.now();
    const myLoad = ++usageLoadSeq;
    try {
      if (!cacheContext(get())) { set(plannedLoadingFlags(get())); return; }
      set(plannedLoadingFlags(get(), options));
      // One period, three phases. Tabs only select already requested reports.
      await Promise.all([
        get().refreshOverview({ ...options, comparePrevious: true }),
        get().refreshUsage(options),
      ]);
      if (myLoad !== usageLoadSeq) return;
      await Promise.all([
        get().refreshModels(options), get().refreshSessions(options),
        get().refreshBreakdown(options), get().refreshPivot(options),
      ]);
      if (myLoad !== usageLoadSeq) return;
      await Promise.all([
        get().refreshReworkRankings(options), get().refreshModelHandoffs(options),
        get().refreshUsageRhythm(options),
      ]);
    } finally {
      if (myLoad === usageLoadSeq) set({ lastLoadMs: performance.now() - startedAt });
    }
  },

  openDetail: async (kind, sessionId) => {
    transcriptSeq += 1;
    set({ detailLoading: true, detailError: null, detailKey: { kind, sessionId }, detail: null, transcript: null, transcriptLoading: false, transcriptError: null, sessionSummarizeError: null });
    await get().refreshDetail();
  },

  refreshDetail: async () => {
    const key = get().detailKey;
    if (!key) return;
    const mySeq = ++detailSeq;
    try {
      const detail = await ailogSessionDetail(key.kind, key.sessionId);
      if (mySeq !== detailSeq) return;
      set({ detail, detailLoading: false, detailError: null });
    } catch (error) {
      if (mySeq !== detailSeq || get().detail) return;
      set({ detailLoading: false, detailError: errorMessage(error) });
    }
  },

  loadTranscript: async (kind, sessionId) => {
    const mySeq = ++transcriptSeq;
    set({ transcriptLoading: true, transcriptError: null });
    try {
      const transcript = await ailogSessionTranscript(kind, sessionId);
      if (mySeq !== transcriptSeq) return;
      set({ transcript, transcriptLoading: false });
    } catch (error) {
      if (mySeq !== transcriptSeq) return;
      set({ transcriptLoading: false, transcriptError: JSON.stringify(transcriptFailure(error)) });
    }
  },

  summarizeSession: async (kind, sessionId) => {
    if (get().sessionSummarizing) return;
    const startedWithoutDetail = get().detailKey === null;
    const isCurrentDetail = () => {
      const detailKey = get().detailKey;
      return detailKey?.kind === kind && detailKey.sessionId === sessionId;
    };
    set({ sessionSummarizing: true, sessionSummarizeError: null });
    try {
      await ailogSessionSummarize(kind, sessionId);
      await Promise.all([
        isCurrentDetail() ? get().refreshDetail() : Promise.resolve(),
        get().refreshSummarizeStatus(),
      ]);
      if (startedWithoutDetail || isCurrentDetail()) set({ sessionSummarizing: false });
    } catch (error) {
      if (startedWithoutDetail || isCurrentDetail()) set({ sessionSummarizing: false, sessionSummarizeError: errorMessage(error) });
    }
  },

  closeDetail: () => {
    detailSeq += 1;
    transcriptSeq += 1;
    set({ detail: null, detailKey: null, detailError: null, detailLoading: false, transcript: null, transcriptLoading: false, transcriptError: null, sessionSummarizing: false, sessionSummarizeError: null });
  },

  dismissIndexError: () => set((state) => ({ index: { ...state.index, dismissedError: state.index.status?.lastError ?? null, actionError: null, statusError: null } })),
  dismissSummarizeError: () => set((state) => ({ summarize: { ...state.summarize, dismissedError: state.summarize.status?.lastError ?? null, actionError: null, statusError: null } })),
  setIndexEventsAvailable: (eventsAvailable) => set((state) => ({ index: { ...state.index, eventsAvailable } })),
  setSummarizeEventsAvailable: (eventsAvailable) => set((state) => ({ summarize: { ...state.summarize, eventsAvailable } })),

  refreshIndexStatus: async () => {
    try {
      const indexStatus = await ailogIndexStatus();
      set((state) => ({ index: { ...state.index, status: indexStatus, statusError: null } }));
    } catch (error) {
      set((state) => ({ index: { ...state.index, statusError: errorMessage(error) } }));
    }
  },

  applyIndexProgress: (indexProgress) => {
    set((state) => ({ index: { ...state.index, progress: indexProgress } }));
    if (indexProgress.phase === "done") {
      invalidateAilogCaches();
      void get().refreshIndexStatus();
    }
  },

  startIndex: async (full) => {
    set((state) => ({ index: { ...state.index, actionError: null, dismissedError: null, progress: null } }));
    try {
      const result = await ailogIndexStart(full);
      if (result.alreadyRunning) {
        set((state) => ({ index: { ...state.index, actionError: "インデックス処理はすでに実行中です" } }));
      }
      await get().refreshIndexStatus();
    } catch (error) {
      set((state) => ({ index: { ...state.index, actionError: errorMessage(error) } }));
    }
  },

  cancelIndex: async () => {
    try {
      await ailogIndexCancel();
      await get().refreshIndexStatus();
    } catch (error) {
      set((state) => ({ index: { ...state.index, actionError: errorMessage(error) } }));
    }
  },

  refreshSummarizeStatus: async () => {
    try {
      const summarizeStatus = await ailogSummarizeStatus({ preset: get().summaryPreset });
      set((state) => ({ summarize: { ...state.summarize, status: summarizeStatus, statusError: null } }));
    } catch (error) {
      set((state) => ({ summarize: { ...state.summarize, statusError: errorMessage(error) } }));
    }
  },

  applySummarizeProgress: (summarizeProgress) => {
    set((state) => ({ summarize: { ...state.summarize, progress: summarizeProgress } }));
    if (summarizeProgress.phase === "done") {
      invalidateAilogCaches();
      void get().refreshSummarizeStatus();
    }
  },

  startSummarize: async (force = false) => {
    set((state) => ({ summarize: { ...state.summarize, actionError: null, dismissedError: null, progress: null } }));
    try {
      const result = await ailogSummarizeStart(undefined, force, { preset: get().summaryPreset });
      if (result.alreadyRunning) set((state) => ({ summarize: { ...state.summarize, actionError: "インデックスまたは要約処理がすでに実行中です" } }));
      await get().refreshSummarizeStatus();
    } catch (error) {
      set((state) => ({ summarize: { ...state.summarize, actionError: errorMessage(error) } }));
    }
  },

  cancelSummarize: async () => {
    try {
      await ailogSummarizeCancel();
      await get().refreshSummarizeStatus();
    } catch (error) {
      set((state) => ({ summarize: { ...state.summarize, actionError: errorMessage(error) } }));
    }
  },

  setUsageMetric: (usageMetric) => set({ usageMetric }),
  setUsageStack: (usageStack) => set({ usageStack }),
  setUsageBucket: (usageBucket) => {
    if (get().usageBucket === usageBucket) return;
    usageSeq += 1;
    set({ usageBucket, usageSeries: null, usageLoading: false, usageError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "usage", null) });
  },

  refreshPivot: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const mySeq = ++pivotSeq;
    const rowBy = get().pivotRowBy;
    const colBy = get().pivotColBy;
    const cached = fetchOnce(
      mapResource(periodEntry(context.key).pivot, `${rowBy}:${colBy}`),
      "pivot",
      (publish) => loadReport(context.filters, (filters) => ailogPivot(context.range, filters, { rowBy, colBy }), publish, options.force),
      options.force || options.revalidate,
      (pivot) => {
        if (!(mySeq === pivotSeq && get().pivotRowBy === rowBy && get().pivotColBy === colBy && isCurrentContext(get, context.key))) return;
        set({ pivot, pivotLoading: true, pivotError: null,
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "pivot", pivot, true) });
      },
    );
    if (cached.pending) set({ pivotLoading: true, pivotError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "pivot", null, true) });
    try {
      const pivot = await cached.promise;
      if (mySeq !== pivotSeq || get().pivotRowBy !== rowBy || get().pivotColBy !== colBy || !isCurrentContext(get, context.key)) return;
      set({ pivot, pivotLoading: false, pivotError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "pivot", pivot) });
    } catch (error) {
      if (mySeq !== pivotSeq || get().pivotRowBy !== rowBy || get().pivotColBy !== colBy || !isCurrentContext(get, context.key)) return;
      set({ pivotLoading: false, pivotError: isAilogReportCancelled(error) ? null : errorMessage(error), reportSnapshots: failedSnapshotStatus(get().reportSnapshots, "pivot") });
    }
  },

  /**
   * Loaded only when the "つまずいた場所" block mounts. Failures stay in
   * `reworkRankingsError` so the rest of the usage surface keeps rendering.
   */
  setReworkRankingsOpen: (reworkRankingsOpen) => set({ reworkRankingsOpen }),
  setHandoffsOpen: (handoffsOpen) => set({ handoffsOpen }),

  refreshReworkRankings: async (options = {}) => {
    const context = reworkRankingsContext(get());
    if (!context) return;
    const epoch = cacheEpoch;
    const mySeq = ++reworkSeq;
    const cached = fetchOnce(
      reworkRankingsResource(context.key),
      "rework_rankings",
      (publish) => loadReport(context.filters, (filters) => ailogReworkRankings(context.range, filters), publish, options.force),
      options.force || options.revalidate,
      (reworkRankings) => {
        if (epoch !== cacheEpoch || mySeq !== reworkSeq || reworkRankingsContext(get())?.key !== context.key) return;
        set({ reworkRankings, reworkRankingsRange: reworkRankings.range ?? context.displayRange, reworkRankingsLoading: true, reworkRankingsError: null,
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "rework", reworkRankings, true) });
      },
    );
    if (cached.pending) set({ reworkRankingsLoading: true, reworkRankingsError: null });
    try {
      const reworkRankings = await cached.promise;
      if (epoch !== cacheEpoch || mySeq !== reworkSeq || reworkRankingsContext(get())?.key !== context.key) return;
      set({ reworkRankings, reworkRankingsRange: reworkRankings.range ?? context.displayRange, reworkRankingsLoading: false, reworkRankingsError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "rework", reworkRankings) });
    } catch (error) {
      if (epoch !== cacheEpoch || mySeq !== reworkSeq || reworkRankingsContext(get())?.key !== context.key) return;
      set({ reworkRankingsLoading: false, reworkRankingsError: isAilogReportCancelled(error) ? null : errorMessage(error), reportSnapshots: failedSnapshotStatus(get().reportSnapshots, "rework") });
    }
  },

  /**
   * Loaded only when the handoffs block mounts. Failures stay in
   * `handoffsError` so the rest of the usage surface keeps rendering.
   */
  refreshModelHandoffs: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const epoch = cacheEpoch;
    const mySeq = ++handoffSeq;
    const cached = fetchOnce(
      mapResource(periodEntry(context.key).handoffs, context.granularity),
      "model_handoffs",
      (publish) => loadReport(context.filters, (filters) => ailogModelHandoffs(context.range, filters, {
        granularity: context.granularity,
        bucket: "day",
      }), publish, options.force),
      options.force || options.revalidate,
      (handoffs) => {
        if (epoch !== cacheEpoch || mySeq !== handoffSeq || get().granularity !== context.granularity || !isCurrentContext(get, context.key)) return;
        set({ handoffs, handoffsLoading: true, handoffsError: null,
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "handoffs", handoffs, true) });
      },
    );
    if (cached.pending) set({ handoffsLoading: true, handoffsError: null });
    try {
      const handoffs = await cached.promise;
      if (epoch !== cacheEpoch || mySeq !== handoffSeq || get().granularity !== context.granularity || !isCurrentContext(get, context.key)) return;
      set({ handoffs, handoffsLoading: false, handoffsError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "handoffs", handoffs) });
    } catch (error) {
      if (epoch !== cacheEpoch || mySeq !== handoffSeq || get().granularity !== context.granularity || !isCurrentContext(get, context.key)) return;
      set({ handoffsLoading: false, handoffsError: isAilogReportCancelled(error) ? null : errorMessage(error), reportSnapshots: failedSnapshotStatus(get().reportSnapshots, "handoffs") });
    }
  },

  /**
   * The usage tab is deliberately independent of `refresh()`: it must render
   * from SQL aggregates alone, so a failure in any other report cannot blank
   * it, and its own failure is scoped to `usageError`.
   */
  refreshUsage: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const mySeq = ++usageSeq;
    const bucket = get().usageBucket;
    const groupBy = get().usageSeriesAxis;
    const cached = fetchOnce(
      mapResource(periodEntry(context.key).usage, `${bucket}:${groupBy}`),
      "series",
      (publish) => loadReport(context.filters, (filters) => ailogSeries(context.range, filters, { bucket, groupBy }), publish, options.force),
      options.force || options.revalidate,
      (usageSeries) => {
        if (!(mySeq === usageSeq && get().usageBucket === bucket && get().usageSeriesAxis === groupBy && isCurrentContext(get, context.key))) return;
        set({ usageSeries, usageLoading: true, usageError: null,
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "usage", usageSeries, true) });
      },
    );
    if (cached.pending) set({ usageLoading: true, usageError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "usage", null, true) });
    try {
      const usageSeries = await cached.promise;
      if (mySeq !== usageSeq || get().usageBucket !== bucket || get().usageSeriesAxis !== groupBy || !isCurrentContext(get, context.key)) return;
      set({ usageSeries, usageLoading: false, usageError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "usage", usageSeries) });
    } catch (error) {
      if (mySeq !== usageSeq || get().usageBucket !== bucket || get().usageSeriesAxis !== groupBy || !isCurrentContext(get, context.key)) return;
      set({ usageLoading: false, usageError: isAilogReportCancelled(error) ? null : errorMessage(error), reportSnapshots: failedSnapshotStatus(get().reportSnapshots, "usage") });
    }
  },

  setUsageRhythmOpen: (usageRhythmOpen) => set({ usageRhythmOpen }),
  refreshUsageRhythm: async (options = {}) => {
    const context = cacheContext(get());
    if (!context) return;
    const mySeq = ++rhythmSeq;
    const cached = fetchOnce(
      periodEntry(context.key).rhythm,
      "usage_rhythm",
      (publish) => loadReport(context.filters, (filters) => ailogUsageRhythm(context.range, filters), publish, options.force),
      options.force || options.revalidate,
      (usageRhythm) => {
        if (!(mySeq === rhythmSeq && isCurrentContext(get, context.key))) return;
        set({ usageRhythm, usageRhythmLoading: true, usageRhythmError: null,
          reportSnapshots: snapshotStatuses(get().reportSnapshots, "rhythm", usageRhythm, true) });
      },
    );
    if (cached.pending) set({ usageRhythmLoading: true, usageRhythmError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "rhythm", null, true) });
    try {
      const usageRhythm = await cached.promise;
      if (mySeq !== rhythmSeq || !isCurrentContext(get, context.key)) return;
      set({ usageRhythm, usageRhythmLoading: false, usageRhythmError: null, reportSnapshots: snapshotStatuses(get().reportSnapshots, "rhythm", usageRhythm) });
    } catch (error) {
      if (mySeq !== rhythmSeq || !isCurrentContext(get, context.key)) return;
      set({ usageRhythmLoading: false, usageRhythmError: isAilogReportCancelled(error) ? null : errorMessage(error), reportSnapshots: failedSnapshotStatus(get().reportSnapshots, "rhythm") });
    }
  },
}));

export function __resetAilogStoreForTests(): void {
  activeReportLeases.clear();
  reportRequestId = 0;
  reportValueVersion = 0;
  configureUsdJpyRate(DEFAULT_USD_JPY_RATE);
  clearAilogCaches();
  cacheEpoch = 0;
  refreshSeq = 0;
  modelsSeq = 0;
  detailSeq = 0;
  transcriptSeq = 0;
  breakdownSeq = 0;
  usageSeq = 0;
  reworkSeq = 0;
  handoffSeq = 0;
  pivotSeq = 0;
  sessionSeq = 0;
  rhythmSeq = 0;
  usageLoadSeq = 0;
  useAilogStore.setState({ ...initialState });
}
