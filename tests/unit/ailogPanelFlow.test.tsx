import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Effect = () => void | (() => void);

class Harness {
  private state: unknown[] = [];
  private effects: Array<{ deps: unknown[]; cleanup?: () => void; pending?: Effect }> = [];
  private refs: Array<{ current: unknown }> = [];
  private callbacks: Array<{ deps: unknown[]; callback: unknown }> = [];
  private stateIndex = 0;
  private effectIndex = 0;
  private refIndex = 0;
  private callbackIndex = 0;

  useState<T>(initial: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] {
    const index = this.stateIndex++;
    if (!(index in this.state)) this.state[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [this.state[index] as T, (next) => { this.state[index] = typeof next === "function" ? (next as (current: T) => T)(this.state[index] as T) : next; }];
  }

  useEffect(effect: Effect, deps: unknown[]) {
    const index = this.effectIndex++;
    const previous = this.effects[index];
    const unchanged = previous && previous.deps.length === deps.length && deps.every((value, depIndex) => Object.is(value, previous.deps[depIndex]));
    if (!unchanged) this.effects[index] = { deps, cleanup: previous?.cleanup, pending: effect };
  }

  useRef<T>(initial: T): { current: T } {
    const index = this.refIndex++;
    if (!this.refs[index]) this.refs[index] = { current: initial };
    return this.refs[index] as { current: T };
  }

  useCallback<T>(callback: T, deps: unknown[]): T {
    const index = this.callbackIndex++;
    const previous = this.callbacks[index];
    if (previous && previous.deps.length === deps.length && deps.every((value, depIndex) => Object.is(value, previous.deps[depIndex]))) return previous.callback as T;
    this.callbacks[index] = { deps, callback };
    return callback;
  }

  render() {
    this.stateIndex = 0;
    this.effectIndex = 0;
    this.refIndex = 0;
    this.callbackIndex = 0;
    return renderPanel({ open: panelOpen, visible: true, onClose: onPanelClose });
  }

  flushEffects() {
    this.effects.forEach((entry) => {
      if (!entry.pending) return;
      entry.cleanup?.();
      const cleanup = entry.pending();
      entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      entry.pending = undefined;
    });
  }

  unmount() {
    this.effects.forEach((entry) => entry.cleanup?.());
    this.effects = [];
    this.refs = [];
    this.callbacks = [];
    this.state = [];
  }
}

const runtime = vi.hoisted(() => ({ harness: null as Harness | null }));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: <T,>(initial: T | (() => T)) => runtime.harness!.useState(initial),
  useEffect: (effect: Effect, deps: unknown[]) => runtime.harness!.useEffect(effect, deps),
  useLayoutEffect: (effect: Effect, deps: unknown[]) => runtime.harness!.useEffect(effect, deps),
  useRef: <T,>(initial: T) => runtime.harness!.useRef(initial),
  useCallback: <T,>(callback: T, deps: unknown[]) => runtime.harness!.useCallback(callback, deps),
  memo: <T,>(component: T) => component,
}));

vi.mock("../../src/stores/ailogStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/stores/ailogStore")>();
  const hook = Object.assign(<T,>(selector?: (state: ReturnType<typeof actual.useAilogStore.getState>) => T) => {
    const state = actual.useAilogStore.getState();
    return selector ? selector(state) : state;
  }, actual.useAilogStore);
  return { ...actual, useAilogStore: hook };
});

vi.mock("zustand/react/shallow", () => ({ useShallow: <T,>(selector: T) => selector }));

vi.mock("../../src/stores/aiSettingsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/stores/aiSettingsStore")>();
  const hook = Object.assign(<T,>(selector: (state: ReturnType<typeof actual.useAiSettingsStore.getState>) => T) => selector(actual.useAiSettingsStore.getState()), actual.useAiSettingsStore);
  return { ...actual, useAiSettingsStore: hook };
});

vi.mock("../../src/stores/useAilogJobStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/stores/useAilogJobStore")>();
  const hook = Object.assign(<T,>(selector?: (state: ReturnType<typeof actual.useAilogJobStore.getState>) => T) => {
    const state = actual.useAilogJobStore.getState();
    return selector ? selector(state) : state;
  }, actual.useAilogJobStore);
  return { ...actual, useAilogJobStore: hook };
});

vi.mock("../../src/lib/ailog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/ailog")>()),
  ailogIndexStart: vi.fn(), ailogIndexStatus: vi.fn(), ailogSummarizeStatus: vi.fn(), ailogSeries: vi.fn(), ailogUsageRhythm: vi.fn(),
  ailogOverview: vi.fn(), ailogModels: vi.fn(), ailogBreakdown: vi.fn(), ailogPivot: vi.fn(), ailogReworkRankings: vi.fn(),
  ailogDigestGenerate: vi.fn(), ailogSummarizeStart: vi.fn(), ailogSummarizeCancel: vi.fn(), ailogSessionSummarize: vi.fn(),
  ailogSessionDetail: vi.fn(), ailogSessionTranscript: vi.fn(), ailogSessions: vi.fn(),
  listenIndexProgress: vi.fn(), listenSummarizeProgress: vi.fn(),
}));

vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn() }));
import { confirm } from "../../src/lib/appConfirmation";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AiLogPanel as renderPanel, bucketInputRange } from "../../src/components/ailog/AiLogPanel";
import { UsageView } from "../../src/components/ailog/UsageView";
import { WorkTagTable } from "../../src/components/ailog/WorkTagTable";
import type { ModelsReport } from "../../src/lib/ailog";
import {
  ailogBreakdown, ailogOverview, ailogModels, ailogDigestGenerate, ailogPivot, ailogReworkRankings,
  ailogIndexStart, ailogIndexStatus, ailogSeries, ailogSessionSummarize,
  ailogSessionDetail, ailogSessionTranscript, ailogSessions, ailogSummarizeStart, ailogSummarizeCancel, ailogSummarizeStatus, ailogUsageRhythm, listenIndexProgress, listenSummarizeProgress,
  type IndexProgress,
} from "../../src/lib/ailog";
import { __resetAilogStoreForTests, useAilogStore } from "../../src/stores/ailogStore";
import { __resetAilogJobStoreForTests, useAilogJobStore } from "../../src/stores/useAilogJobStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";

type Element = { props?: Record<string, unknown>; type?: unknown };

function collect(value: unknown, into: Element[] = []): Element[] {
  if (Array.isArray(value)) value.forEach((child) => collect(child, into));
  else if (value && typeof value === "object" && "props" in value) {
    const element = value as Element;
    into.push(element);
    collect(element.props?.children, into);
  }
  return into;
}

function childByName(tree: unknown, name: string): Element {
  const found = collect(tree).find((element) => componentName(element.type)?.replace(/\d+$/, "") === name);
  if (!found) throw new Error(`component not found: ${name}`);
  return found;
}

function componentName(type: unknown): string | undefined {
  if (typeof type === "function") return (type as { name?: string }).name;
  if (type && typeof type === "object") {
    const memo = type as { displayName?: string; type?: { name?: string; displayName?: string; render?: { name?: string } } };
    return memo.displayName ?? memo.type?.displayName ?? memo.type?.name ?? memo.type?.render?.name;
  }
  return undefined;
}

function overlay(tree: unknown, label: string): Element {
  const found = collect(tree).find((element) => typeof element.type === "function" && (element.type as { name?: string }).name === "OverlayShell" && element.props?.ariaLabel === label);
  if (!found) throw new Error(`overlay not found: ${label}`);
  return found;
}

function headerStatus(tree: unknown): string {
  const found = collect(tree).find((element) => element.type === "div" && element.props?.role === "status" && element.props?.["aria-live"] === "polite");
  if (!found) throw new Error("header status not found");
  const children = found.props?.children;
  return Array.isArray(children) ? children.join("") : String(children ?? "");
}

const idleIndex = { running: false, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: 1, lastError: null };
const idleSummary = { running: false, sessionsDone: 0, sessionsTotal: 0, sessionsRemaining: 0, lastFinishedAt: 1, lastError: null, elapsedMs: 0, estimatedInputChars: 0, inputTokens: 0, outputTokens: 0 };
const doneProgress: IndexProgress = { phase: "done", filesDone: 12, filesTotal: 340, sessions: 4, bytesDone: 0, bytesTotal: 0, elapsedMs: 10 };
const emptyOverview = {
  range: { from: 0, to: 1, label: "test" },
  totals: { sessions: 0, turns: 0, userMessages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, wallMs: 0, activeMs: 0, projects: 0, models: 0 },
  comparePrevious: { sessionsPct: null, costPct: null, tokensPct: null, reworkPct: null },
  topModels: [], mixedModelSessions: 0, topProjects: [], topTitles: [],
  rework: { avgScore: 0, toolErrorRate: 0, correctionHits: 0, churnFiles: 0, abandonedSessions: 0 },
  excludedInternal: { sessions: 0, costUsd: 0 }, cacheHitRate: 0, priceSource: "test",
  priceCoverage: { priced: { models: [], tokens: 0 }, local: { models: [], tokens: 0 }, internal: { models: [], tokens: 0 }, flat: { models: [], tokens: 0 }, reported: { models: [], tokens: 0 }, unknown: { models: [], tokens: 0 }, coveredTokenRatio: 1 },
  indexFreshness: { lastIndexedAt: 1, staleFiles: 0 }, timings: { sqlMs: 0, rowsScanned: 0, buildMs: 0, path: "rollup" }, costNote: "",
};

let harness: Harness;
let latest: unknown;
let panelOpen = true;
let onPanelClose: ReturnType<typeof vi.fn>;
let indexProgressHandler: ((progress: IndexProgress) => void) | undefined;

function renderAndFlush() {
  latest = harness.render();
  harness.flushEffects();
}

async function settle(rounds = 40) {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
    latest = harness.render();
    harness.flushEffects();
  }
}

function clearLoaders() {
  [ailogSeries, ailogUsageRhythm, ailogOverview, ailogModels, ailogBreakdown, ailogPivot].forEach((mock) => vi.mocked(mock).mockClear());
}

beforeEach(async () => {
  __resetAilogStoreForTests();
  __resetAilogJobStoreForTests();
  useAiSettingsStore.getState().setAiEnabled(true);
  panelOpen = true;
  onPanelClose = vi.fn();
  indexProgressHandler = undefined;
  harness = new Harness();
  runtime.harness = harness;
  vi.mocked(ailogIndexStart).mockReset().mockResolvedValue({ started: true, alreadyRunning: false });
  vi.mocked(ailogIndexStatus).mockReset().mockResolvedValue(idleIndex);
  vi.mocked(ailogSummarizeStatus).mockReset().mockResolvedValue(idleSummary);
  vi.mocked(ailogSeries).mockReset().mockResolvedValue({} as any);
  vi.mocked(ailogUsageRhythm).mockReset().mockResolvedValue({} as any);
  vi.mocked(ailogOverview).mockReset().mockResolvedValue(emptyOverview as any);
  vi.mocked(ailogModels).mockReset().mockResolvedValue({ range: emptyOverview.range, granularity: "raw", byWorkTag: [] } as any);
  vi.mocked(ailogBreakdown).mockReset().mockResolvedValue({} as any);
  vi.mocked(ailogPivot).mockReset().mockResolvedValue({} as any);
  vi.mocked(ailogReworkRankings).mockReset().mockResolvedValue({ failedCommands: [], rewrittenFiles: [] } as any);
  vi.mocked(ailogDigestGenerate).mockReset().mockResolvedValue({} as any);
  vi.mocked(ailogSummarizeStart).mockReset().mockResolvedValue({ started: true, alreadyRunning: false, targetCount: 0, estimatedInputChars: 0 });
  vi.mocked(ailogSessionSummarize).mockReset().mockResolvedValue();
  vi.mocked(ailogSessionDetail).mockReset().mockRejectedValue(new Error("not needed by loader tests"));
  vi.mocked(ailogSessionTranscript).mockReset().mockRejectedValue(new Error("not needed by loader tests"));
  vi.mocked(ailogSessions).mockReset().mockResolvedValue({ range: { from: 0, to: 1, label: "test" }, rows: [], total: 0, priceSource: "test", costNote: "" });
  vi.mocked(listenIndexProgress).mockReset().mockImplementation(async (handler) => {
    indexProgressHandler = handler;
    return () => {};
  });
  vi.mocked(listenSummarizeProgress).mockReset().mockResolvedValue(() => {});
  vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {} });
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => { callback(); return 0; });
  renderAndFlush();
  await settle();
});

afterEach(() => {
  harness.unmount();
  runtime.harness = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AI log panel single-view flow", () => {

  it.each(["toolbar", "reopen"] as const)("D01 actual panel %s keeps the old chart on an advancing relative window", async (entry) => {
    const firstAnchor = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(firstAnchor);
    useAilogStore.setState({ rangeAnchor: firstAnchor });
    const windowFor = (request: { from?: number | null; to?: number | null; anchor?: number | null }) => ({
      from: request.from ?? (request.anchor ?? firstAnchor) - 30 * 86_400_000,
      to: request.to ?? request.anchor ?? firstAnchor, label: "30d",
    });
    const seriesFor = (request: { anchor?: number | null }) => {
      const actualRange = windowFor(request);
      const group = { group: "gpt-6.1-sol", turns: 2, sessions: 2, input: (request.anchor ?? firstAnchor) > firstAnchor ? 40 : 20, output: 7, cacheRead: 0, cacheWrite: 0, costUsd: 1 };
      return { range: actualRange, bucket: "day", groupBy: "model_raw" as const, buckets: [{ bucket: actualRange.from, turns: 2, sessions: 2, costUsd: 1, groups: [group] }], priceCoverage: emptyOverview.priceCoverage, priceSource: "test", costNote: "" };
    };
    vi.mocked(ailogOverview).mockImplementation(async (request) => ({ ...emptyOverview, range: windowFor(request), totals: { ...emptyOverview.totals, sessions: 2 } }));
    vi.mocked(ailogSeries).mockImplementation(async (request) => seriesFor(request));
    vi.mocked(ailogModels).mockImplementation(async (request) => ({ range: windowFor(request), byWorkTag: [] } as any));
    vi.mocked(ailogSessions).mockImplementation(async (request) => ({ range: windowFor(request), rows: [], total: 0, priceSource: "test", costNote: "" }));
    await useAilogStore.getState().loadUsage({ force: true });
    await settle();
    const oldSeries = useAilogStore.getState().usageSeries;
    clearLoaders();
    [ailogIndexStart, ailogSummarizeStart, ailogSessionSummarize, ailogDigestGenerate].forEach((loader) => vi.mocked(loader).mockClear());
    let rejectSeries!: (error: Error) => void;
    vi.mocked(ailogSeries).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSeries = reject; }));
    if (entry === "reopen") { panelOpen = false; renderAndFlush(); }
    const nextAnchor = firstAnchor + 1_000;
    vi.mocked(Date.now).mockReturnValue(nextAnchor);
    if (entry === "toolbar") (childByName(latest, "RangeBar").props!.onRefresh as () => void)();
    else { panelOpen = true; renderAndFlush(); }
    expect(useAilogStore.getState().rangeAnchor).toBe(nextAnchor);
    expect(useAilogStore.getState().usageSeries).toBe(oldSeries);
    expect(vi.mocked(ailogSeries).mock.calls[0]?.[0]).toMatchObject({ anchor: nextAnchor });
    rejectSeries(new Error("panel-relative-down"));
    await settle();
    const usage = childByName(latest, "UsageView");
    const html = renderToStaticMarkup(createElement(UsageView, usage.props as any));
    expect(html).toContain("data-usage-day=");
    expect(html).toContain("panel-relative-down");
    expect(html).toContain("表示中の集計は選んだ期間と異なります");
    clearLoaders();
    vi.mocked(ailogSessions).mockClear();
    (usage.props!.onRetryUsage as () => void)();
    await settle();
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(useAilogStore.getState().usageSeries?.range.to).toBe(nextAnchor);
    expect(useAilogStore.getState().usageError).toBeNull();
    for (const loader of [ailogOverview, ailogModels, ailogSessions, ailogBreakdown, ailogPivot, ailogIndexStart, ailogSummarizeStart, ailogSessionSummarize, ailogDigestGenerate]) expect(loader).not.toHaveBeenCalled();
  });

  it.each([
    ["onRefresh", ailogOverview],
    ["onRetryModels", ailogModels],
    ["onRetryUsage", ailogSeries],
    ["onRetrySessions", ailogSessions],
    ["onRefreshBreakdown", ailogBreakdown],
    ["onRetryPivot", ailogPivot],
  ] as const)("stage1 A7 actual panel %s retries only its report", async (callback, expectedLoader) => {
    clearLoaders();
    [ailogSessions, ailogIndexStart, ailogSummarizeStart, ailogSessionSummarize, ailogDigestGenerate].forEach((loader) => vi.mocked(loader).mockClear());
    const usage = childByName(latest, "UsageView");
    (usage.props![callback] as () => void)();
    await settle();
    for (const loader of [ailogOverview, ailogModels, ailogSeries, ailogSessions, ailogBreakdown, ailogPivot, ailogUsageRhythm]) {
      if (loader === expectedLoader) expect(loader).toHaveBeenCalledOnce();
      else expect(loader).not.toHaveBeenCalled();
    }
    expect(ailogIndexStart).not.toHaveBeenCalled();
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
    expect(ailogSessionSummarize).not.toHaveBeenCalled();
    expect(ailogDigestGenerate).not.toHaveBeenCalled();
  });
  it("turns a selected chart bucket into its full day, week, or month range", () => {
    const augustThirdJst = Date.UTC(2026, 7, 3) - 9 * 60 * 60 * 1000;
    expect(bucketInputRange(augustThirdJst, "day")).toEqual({ from: "2026-08-03", to: "2026-08-03" });
    expect(bucketInputRange(augustThirdJst, "week")).toEqual({ from: "2026-08-03", to: "2026-08-09" });
    expect(bucketInputRange(augustThirdJst, "month")).toEqual({ from: "2026-08-03", to: "2026-08-31" });
  });

  it("opens onto the usage surface with no segment bar", () => {
    expect(() => childByName(latest, "UsageView")).not.toThrow();
    expect(() => childByName(latest, "RangeBar")).not.toThrow();
    expect(() => childByName(latest, "IndexBadge")).not.toThrow();
    expect(() => childByName(latest, "PanelMenu")).not.toThrow();
    expect(collect(latest).some((element) => componentName(element.type) === "Segment")).toBe(false);
    expect(collect(latest).some((element) => element.type === "button" && (element.props?.children === "変化" || element.props?.children === "問い" || element.props?.children === "学び" || element.props?.children === "記録" || element.props?.children === "日別"))).toBe(false);
  });

  it("storage_merge separates a hold from a resumed full pass that fails its space check", () => {
    vi.mocked(confirm).mockClear();
    const heading = "空きが足りないため、取り込み直しを始めませんでした。あと 1.2 GB の空きが要ります。";
    const status = {
      ...idleIndex, mirrorWarningCode: null, lastError: heading,
      reimport: { missing: 0, unreadable: 0, details: [] },
    };
    const hold = { reason: "low" as const, lastFinishedAt: 1 };
    useAilogJobStore.setState((s) => ({ index: { ...s.index, autoStarted: false, full: true, status: { ...status, indexHold: hold } } }));
    expect(collect(harness.render()).some((item) => item.props?.role === "alert")).toBe(false);
    useAilogJobStore.setState((s) => ({ index: { ...s.index, autoStarted: true, full: false, status } }));
    const alert = collect(harness.render()).find((item) => item.props?.role === "alert")!;
    expect(renderToStaticMarkup(createElement("div", alert.props))).toContain(heading);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows the held reimport shortfall in the panel without a stale error or retry button", () => {
    const status = {
      ...idleIndex, lastError: "stale failure",
      indexHold: {
        reason: "low" as const, lastFinishedAt: 1, freeBytes: 2 ** 30,
        reimportResumeBytes: 4 * 2 ** 30,
      },
    };
    useAilogJobStore.setState((s) => ({ index: { ...s.index, autoStarted: true, full: false, status } }));
    const items = collect(harness.render());
    const html = items.filter((item) => item.props?.role === "status")
      .map((item) => renderToStaticMarkup(createElement("div", item.props))).join("");
    expect(html).toContain("全記録の取り込み直し");
    expect(html).toContain("あと 3.3 GB");
    expect(html).toContain("4.3 GB");
    expect(html).not.toContain("stale failure");
    expect(items.some((item) => item.props?.role === "alert" || item.props?.children === "再試行")).toBe(false);
  });

  it("records_r3_leads_with_space_failures_and_confirms_full_retries", async () => {
    await useAilogJobStore.getState().startIndex(true);
    const start = vi.mocked(ailogIndexStart);
    start.mockClear();
    for (const heading of [
      "空きが足りないため、取り込み直しを始めませんでした。あと 1.2 GB の空きが要ります。",
      "空きを確かめられなかったため、取り込み直しを始めませんでした。",
      "取り込み直しに失敗しました。",
    ]) {
      const status = { ...idleIndex, mirrorWarningCode: null, lastError: heading + "\n詳細情報" };
      useAilogJobStore.setState((state) => ({ index: { ...state.index, status } }));
      const alert = collect(harness.render()).find((item) => item.props?.role === "alert")!;
      const html = renderToStaticMarkup(createElement("div", alert.props));
      expect(html.split("技術情報")[0]).toContain(heading);
      expect(html).not.toContain("新しい記録を取り込めませんでした");
      const retry = collect(alert).find((item) => item.props?.children === "再試行")!;
      const click = retry.props!.onClick as () => Promise<void>;
      vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await click();
      expect(start).not.toHaveBeenCalled();
      await click();
      expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("前回の取り込み内容を残します"), expect.anything());
      expect(start).toHaveBeenCalledExactlyOnceWith(true);
      start.mockClear();
    }
  });

  it("records_r3_groups_missing_and_unreadable_conversations_without_raw_errors", () => {
    const display = (unreadable: number) => {
      const status = {
        ...idleIndex, mirrorWarningCode: null, reimportSkipped: 2 + unreadable,
        reimport: { missing: 2, unreadable, details: unreadable ? ["a.jsonl（読めない）"] : [] },
        lastError: "open: private/session-id/a.jsonl",
      };
      useAilogJobStore.setState((state) => ({ index: { ...state.index, autoStarted: false, status } }));
      return collect(harness.render()).filter((item) => item.props?.role === "status")
        .map((item) => renderToStaticMarkup(createElement("div", item.props))).join("");
    };
    const missing = display(0);
    expect(missing).toContain("元の記録が見つからない 2 件の会話は、前のまま残しました。");
    expect(missing).not.toContain("<details");
    const both = display(1);
    expect(both).toContain("読めなかった 1 件の会話は、前のまま残しました。");
    expect(both).toContain("a.jsonl（読めない）");
    expect(both).not.toMatch(/open:|private|session-id/);
  });

  it("records_r2_shows_skips_as_a_warning_and_keeps_space_failures_visible", () => {
    const display = (lastError: string, reimportSkipped: number) => {
      const status = { ...idleIndex, mirrorWarningCode: null, lastError, reimportSkipped };
      useAilogJobStore.setState((state) => ({
        index: { ...state.index, autoStarted: false, status },
      }));
      const messages = collect(harness.render()).filter((item) =>
        item.type === "div" && ["status", "alert"].includes(String(item.props?.role)),
      );
      return messages.map((item) => renderToStaticMarkup(createElement("div", item.props))).join("");
    };

    const warning = display("S1.jsonl を読み取れませんでした", 1);
    expect(warning).toContain("1件のファイルを飛ばして取り込み直しました");
    expect(warning).toContain("S1.jsonl");
    expect(warning).not.toContain("表示中の集計は前回分です");
    const error = display("必要な空き 5 GiB、現在の空き 4 GiB", 0);
    expect(error).toContain("表示中の集計は前回分です");
    expect(error).toContain("必要な空き 5 GiB、現在の空き 4 GiB");
  });

  it("starts incremental index once on open", () => {
    expect(ailogIndexStart).toHaveBeenCalledOnce();
    expect(ailogIndexStart).toHaveBeenCalledWith(false);
    expect(useAilogJobStore.getState().index.autoStarted).toBe(true);
    expect(useAilogJobStore.getState().lastAutoStartedAt).toBeGreaterThan(0);
  });

  it("does not start another index when reopened inside 60 seconds", async () => {
    expect(ailogIndexStart).toHaveBeenCalledOnce();
    panelOpen = false;
    renderAndFlush();
    panelOpen = true;
    renderAndFlush();
    await settle();
    expect(ailogIndexStart).toHaveBeenCalledOnce();
  });

  it("never starts LLM work from the open path", () => {
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
    expect(ailogDigestGenerate).not.toHaveBeenCalled();
    expect(ailogSessionSummarize).not.toHaveBeenCalled();
  });

  it("shows skips and the stop reason when a scheduled run finishes in another window", async () => {
    const progress = vi.mocked(listenSummarizeProgress).mock.calls[0][0];
    const counts = { sessionsDone: 0, sessionsTotal: 4, sessionsRemaining: 4, elapsedMs: 0 };
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ ...idleSummary, ...counts, running: true });
    progress({ ...counts, phase: "running" });
    await settle();
    expect(useAilogJobStore.getState().summarize.status?.running).toBe(true);

    const stopReason = "利用枠が残り20%を切ったため、要約を止めました。";
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({
      ...idleSummary, ...counts, sessionsSkipped: 2, stopReason,
    });
    progress({ ...counts, phase: "done" });
    await settle();
    const status = collect(latest).find(element => element.props?.["aria-label"] === "要約の状況");
    const text = (status?.props?.children as string[]).join("");
    expect(text).toContain("2 件");
    expect(text).toContain(stopReason);
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
    expect(ailogSessionSummarize).not.toHaveBeenCalled();
  });

  it("reports progress from another window, then shows the cancellation without starting a new batch", async () => {
    const progress = vi.mocked(listenSummarizeProgress).mock.calls[0][0];
    const counts = { sessionsDone: 0, sessionsTotal: 4, sessionsRemaining: 4, elapsedMs: 0 };
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ ...idleSummary, ...counts, running: true });
    progress({ ...counts, phase: "running" });
    await settle();
    progress({ ...counts, phase: "running", sessionsDone: 1, sessionsRemaining: 3 });
    await settle();
    const status = collect(latest).find(element => element.props?.["aria-label"] === "要約の状況");
    expect((status?.props?.children as string[]).join("")).toContain("1 件完了");

    const stopReason = "要約を中断しました。";
    vi.mocked(ailogSummarizeCancel).mockResolvedValueOnce({ cancelled: true });
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ ...idleSummary, stopReason });
    await useAilogJobStore.getState().cancelSummarize("7d");
    await settle();
    const final = collect(latest).find(element => element.props?.["aria-label"] === "要約の状況");
    expect((final?.props?.children as string[]).join("")).toBe(stopReason);
    expect(ailogSummarizeCancel).toHaveBeenCalledOnce();
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
  });

  it("offers individual recovery after a failed summary without retrying a whole batch", async () => {
    const lastError = "要約が時間内に終わりませんでした。";
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ ...idleSummary, lastError });
    vi.mocked(listenSummarizeProgress).mock.calls[0][0]({
      phase: "done", sessionsDone: 0, sessionsTotal: 1, sessionsRemaining: 1, elapsedMs: 0,
    });
    await settle();
    const alert = collect(latest).find(element => element.props?.role === "alert")!;
    const html = renderToStaticMarkup(createElement("div", alert.props));
    expect(html).toContain(lastError);
    expect(html).toContain("このセッションを要約する");
    expect(html).not.toContain("再試行");
    expect(html).not.toContain("技術情報");
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
  });

  it("ignores a delayed running status after the final status arrived", async () => {
    let finish!: (value: typeof idleSummary) => void;
    vi.mocked(ailogSummarizeStatus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const progress = vi.mocked(listenSummarizeProgress).mock.calls[0][0];
    const counts = { sessionsDone: 0, sessionsTotal: 1, sessionsRemaining: 1, elapsedMs: 0 };
    progress({ ...counts, phase: "running" });
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ ...idleSummary, sessionsSkipped: 1 });
    progress({ ...counts, phase: "done" });
    await settle();
    finish({ ...idleSummary, running: true });
    await settle();
    expect(useAilogJobStore.getState().summarize.status).toMatchObject({ running: false, sessionsSkipped: 1 });
  });

  it("updates a stop reason even when the job ended before a running event", async () => {
    const stopReason = "空きメモリが足りません。";
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ ...idleSummary, sessionsSkipped: 0, stopReason });
    vi.mocked(listenSummarizeProgress).mock.calls[0][0]({
      phase: "done", sessionsDone: 0, sessionsTotal: 1, sessionsRemaining: 1, elapsedMs: 0,
    });
    await settle();
    const status = collect(latest).find(element => element.props?.["aria-label"] === "要約の状況");
    expect((status?.props?.children as string[]).join("")).toBe(stopReason);
  });

  it("keeps the individual action available during a batch and shows the reason if it cannot start", async () => {
    const detail = { session: { kind: "codex", sessionId: "single" }, summary: null };
    vi.mocked(ailogSessionDetail).mockResolvedValue(detail as any);
    useAilogJobStore.setState(state => ({
      summarize: { ...state.summarize, status: { ...idleSummary, running: true } },
    }));
    const usage = childByName(latest, "UsageView");
    (usage.props!.onOpenDetail as (kind: string, id: string) => void)("codex", "single");
    await settle();
    const props = childByName(latest, "SessionDetailView").props!;
    expect(props.sessionSummarizing).toBe(false);
    expect(props.aiDisabledReason).toBeUndefined();
    const reason = "空きメモリが足りません。ほかのアプリを閉じてから、もう一度お試しください。";
    vi.mocked(ailogSessionSummarize).mockRejectedValueOnce(reason);
    (props.onSummarize as () => void)();
    await settle();
    expect(ailogSessionSummarize).toHaveBeenCalledWith("codex", "single");
    const result = childByName(latest, "SessionDetailView").props!;
    expect(result.sessionSummarizeError).toBe(reason);
    expect(result.sessionSummarizing).toBe(false);
  });

  it("reloads aggregates when index-progress reports done", async () => {
    expect(indexProgressHandler).toEqual(expect.any(Function));
    useAilogJobStore.setState((state) => ({ index: { ...state.index, status: { ...idleIndex, running: true } } }));
    renderAndFlush();
    clearLoaders();
    indexProgressHandler!(doneProgress);
    await settle();
    expect(ailogSeries).toHaveBeenCalled();
    expect(ailogUsageRhythm).toHaveBeenCalled();
    expect(ailogOverview).toHaveBeenCalled();
    expect(ailogModels).toHaveBeenCalled();
    expect(ailogBreakdown).toHaveBeenCalled();
    expect(ailogPivot).toHaveBeenCalled();
    expect(ailogReworkRankings).toHaveBeenCalled();
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
    expect(ailogDigestGenerate).not.toHaveBeenCalled();
    expect(ailogSessionSummarize).not.toHaveBeenCalled();
  });

  it("loads usage reports on open and keeps LLM endpoints behind explicit actions", () => {
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(ailogUsageRhythm).toHaveBeenCalled();
    expect(ailogOverview).toHaveBeenCalled();
    expect(ailogModels).toHaveBeenCalledOnce();
    expect(ailogBreakdown).toHaveBeenCalledOnce();
    expect(ailogPivot).toHaveBeenCalledOnce();
    expect(ailogReworkRankings).toHaveBeenCalled();
    const menu = childByName(latest, "PanelMenu");
    (menu.props!.onStartSummarize as () => void)();
    expect(ailogSummarizeStart).toHaveBeenCalledOnce();
    expect(ailogDigestGenerate).not.toHaveBeenCalled();
  });

  it("uses one request for bucket changes, but none for client-only session controls", async () => {
    clearLoaders();
    useAilogStore.getState().setUsageBucket("week"); renderAndFlush();
    await settle();
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(ailogUsageRhythm).not.toHaveBeenCalled();
    clearLoaders();
    useAilogStore.getState().setSessionSort("recent");
    useAilogStore.getState().setSessionPage(1);
    useAilogStore.getState().setExcludeSynthetic(false);
    renderAndFlush();
    expect(ailogSeries).not.toHaveBeenCalled();
    expect(ailogOverview).not.toHaveBeenCalled();
  });

  it("requests provider aggregates when the company grouping is selected", async () => {
    clearLoaders();
    useAilogStore.getState().setUsageSeriesAxis("provider");
    renderAndFlush();
    await settle();
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(ailogSeries).toHaveBeenCalledWith(expect.anything(), expect.anything(), { bucket: "day", groupBy: "provider" });
  });

  it("keeps the previous usage data readable during a section refresh", async () => {
    useAilogStore.setState({ usageSeries: {} as any, usageRhythm: {} as any, usageLoading: false });
    vi.mocked(ailogSeries).mockImplementationOnce(() => new Promise(() => {}));
    latest = harness.render();
    useAilogStore.getState().setUsageBucket("week");
    renderAndFlush();
    await settle(4);

    const usage = childByName(latest, "UsageView");
    expect(usage.props?.usageLoading).toBe(true);
    expect(collect(latest).some((element) => (element.props?.style as { opacity?: number } | undefined)?.opacity === 0.55)).toBe(false);
  });

  it("renders the visible graph when the independent rhythm report has not loaded", () => {
    const group = { group: "gpt-6.1-sol", turns: 1, sessions: 1, input: 10, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 1 };
    useAilogStore.setState({
      overview: { ...emptyOverview, totals: { ...emptyOverview.totals, sessions: 1, turns: 1 } } as any,
      usageSeries: { range: emptyOverview.range, bucket: "day", groupBy: "model_raw", buckets: [{ ...group, bucket: 0, groups: [group] }], priceCoverage: emptyOverview.priceCoverage } as any,
      usageRhythm: null, usageLoading: false, usageError: null, loading: false,
      models: null, breakdown: null, pivot: null, sessions: null, previousTotals: null,
    });
    latest = harness.render();
    const usage = childByName(latest, "UsageView");
    const html = renderToStaticMarkup(createElement(UsageView, usage.props as any));
    expect(html).toContain('role="group"');
    expect(html).toContain("gpt-6.1-sol");
    expect(ailogUsageRhythm).toHaveBeenCalled();
  });

  it("starts overview and chart before lower tables without waiting for hidden rhythm", async () => {
    clearLoaders();
    let finishOverview: ((value: any) => void) | undefined;
    vi.mocked(ailogOverview).mockImplementationOnce(() => new Promise((resolve) => { finishOverview = resolve; }));

    const load = useAilogStore.getState().loadUsage({ force: true });
    await Promise.resolve();
    expect(ailogOverview).toHaveBeenCalledOnce();
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(ailogUsageRhythm).not.toHaveBeenCalled();
    expect(ailogBreakdown).not.toHaveBeenCalled();
    expect(ailogPivot).not.toHaveBeenCalled();

    finishOverview!(emptyOverview);
    await load;
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(ailogBreakdown).toHaveBeenCalledOnce();
    expect(ailogPivot).toHaveBeenCalledOnce();
    expect(ailogUsageRhythm).toHaveBeenCalledOnce();
  });

  it("revalidates saved aggregates when reopening even inside the auto-index cooldown", async () => {
    clearLoaders();
    panelOpen = false;
    renderAndFlush();
    panelOpen = true;
    renderAndFlush();
    await settle();
    expect(ailogSeries).toHaveBeenCalledOnce();
    expect(vi.mocked(ailogSeries).mock.calls[0]?.[1]).toMatchObject({ reportCache: "prefer" });
    expect(ailogIndexStart).toHaveBeenCalledOnce();
    expect(ailogSummarizeStart).not.toHaveBeenCalled();
    expect(ailogDigestGenerate).not.toHaveBeenCalled();
  });

  it("renders saved chart data while its newest report is pending", () => {
    const group = { group: "gpt-6.1-sol", turns: 1, sessions: 1, input: 123, output: 234,
      cacheRead: 0, cacheWrite: 0, costUsd: 1 };
    const overview = { ...emptyOverview, totals: { ...emptyOverview.totals, sessions: 1, turns: 1, input: 123, output: 234 } };
    const series = { range: overview.range, bucket: "day", groupBy: "model_raw",
      buckets: [{ bucket: 0, turns: 1, sessions: 1, costUsd: 1, groups: [group] }],
      priceSource: "test", priceCoverage: overview.priceCoverage, costNote: "" };
    useAilogStore.setState({ overview, usageSeries: series as any, loading: true, usageLoading: true, breakdown: null, pivot: null });
    latest = harness.render();
    const usage = childByName(latest, "UsageView");
    const html = renderToStaticMarkup(createElement(UsageView, usage.props as any));
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("gpt-6.1-sol");
    expect(html).toContain("357");
    expect(html).not.toContain("\u96c6\u8a08\u3092\u8aad\u307f\u8fbc\u307f\u4e2d");
  });

  it("labels the period of the displayed report in Japanese even while switching ranges", () => {
    const overview = { ...emptyOverview, range: { ...emptyOverview.range, label: "30d" },
      totals: { ...emptyOverview.totals, sessions: 56 } };
    useAilogStore.setState({ overview, preset: "7d", loading: true });
    expect(headerStatus(harness.render())).toContain("30日 · 56 セッション");
  });

  it("shows the header refresh state while usage reports reload", () => {
    useAilogStore.setState({ usageLoading: false, loading: false, breakdownLoading: false });
    latest = harness.render();
    expect(headerStatus(latest)).not.toContain("集計を読み込み中…");

    useAilogStore.setState({ usageLoading: true });
    latest = harness.render();
    expect(headerStatus(latest)).toContain("直前の集計を表示したまま更新中…");
  });

  it("keeps detail as a top overlay and clears it before the panel closes", () => {
    const usage = childByName(latest, "UsageView");
    (usage.props!.onOpenDetail as (kind: string, id: string) => void)("codex", "s1");
    renderAndFlush();
    expect(overlay(latest, "AIログ分析").props?.closeOnEscape).toBe(false);
    const detail = overlay(latest, "セッション詳細");
    (detail.props!.onClose as () => void)();
    renderAndFlush();
    expect(useAilogStore.getState().detailKey).toBeNull();
    expect(() => overlay(latest, "セッション詳細")).toThrow("overlay not found");
    (overlay(latest, "AIログ分析").props!.onClose as () => void)();
    panelOpen = false; renderAndFlush();
    expect(onPanelClose).toHaveBeenCalledOnce();
    expect(useAilogStore.getState().detailKey).toBeNull();
  });

  it("loads numeric detail before the conversation transcript", async () => {
    vi.mocked(ailogSessionDetail).mockResolvedValue({} as any);
    vi.mocked(ailogSessionTranscript).mockResolvedValue({ messages: [], truncated: false, omittedCount: 0 });
    await useAilogStore.getState().openDetail("codex", "s-lazy");
    expect(ailogSessionDetail).toHaveBeenCalledOnce();
    expect(ailogSessionTranscript).not.toHaveBeenCalled();

    await useAilogStore.getState().loadTranscript("codex", "s-lazy");
    expect(ailogSessionTranscript).toHaveBeenCalledOnce();
  });

  it("retries a cached session page with a fresh backend request", async () => {
    vi.mocked(ailogSessions).mockClear();
    const usage = childByName(latest, "UsageView");
    (usage.props!.onRetrySessions as () => void)();
    await settle();
    expect(ailogSessions).toHaveBeenCalledOnce();
  });

  it("refreshes session search without reloading the overview", async () => {
    clearLoaders();
    vi.mocked(ailogSessions).mockClear();
    useAilogStore.getState().setSessionQuery("品質ループ");
    await useAilogStore.getState().refreshSessions();
    expect(ailogSessions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ query: "品質ループ" }),
      expect.objectContaining({ limit: 100, offset: 0 }),
    );
    expect(ailogOverview).not.toHaveBeenCalled();
  });

  it("forwards store.models to UsageView so the work-tag table can render them", () => {
    const sentinel = {
      range: { from: 0, to: 1, label: "sentinel" },
      granularity: "raw",
      rows: [],
      series: [],
      mixedSessions: 0,
      handoffs: [],
      byWorkTag: [
        {
          workTag: "sentinel-models-wire",
          sessionCount: 3,
          perModel: [{ model: "gpt-5.6-terra", sessions: 3, turns: 6, costUsd: 1.5, ingestCost: 0, generateCost: 1.5, avgRework: 0 }],
        },
      ],
      overlapping: false,
      totalSessions: 3,
      priceSource: "test",
      priceCoverage: {
        priced: { models: [], tokens: 0 },
        local: { models: [], tokens: 0 },
        internal: { models: [], tokens: 0 },
        flat: { models: [], tokens: 0 },
        reported: { models: [], tokens: 0 },
        unknown: { models: [], tokens: 0 },
        coveredTokenRatio: 1,
      },
      costNote: "",
    };
    useAilogStore.setState({ models: sentinel as any, loading: false, dashboardError: null });
    latest = harness.render();
    const usage = childByName(latest, "UsageView");
    expect(usage.props?.models).toBe(sentinel);
    const html = renderToStaticMarkup(createElement(WorkTagTable, { report: usage.props!.models as ModelsReport }));
    expect(html).toContain("sentinel-models-wire");
    expect(html).toContain("work-tag-row");
  });
});
