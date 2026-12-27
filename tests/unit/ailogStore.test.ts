import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke: (...args: unknown[]) => invokeMock(...args) }));

vi.mock("../../src/lib/ailog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/ailog")>()),
  ailogIndexStart: vi.fn(), ailogIndexStatus: vi.fn(),
  ailogSessionDetail: vi.fn(), ailogSessionSummarize: vi.fn(), ailogSummarizeStatus: vi.fn(),
}));

import { ailogIndexStart, ailogIndexStatus, ailogSessionDetail, ailogSessionSummarize, ailogSummarizeStatus, emptyFilters } from "../../src/lib/ailog";
import { __resetAilogStoreForTests, invalidateAilogCaches, jobDisplayError, selectionFilters, useAilogStore } from "../../src/stores/ailogStore";
import {
  __resetPersistenceCoordinatorForTests,
  getPersistentSchemaState,
  markPersistentSchemaSupported,
} from "../../src/lib/workspacePersistenceCoordinator";

const indexStatus = (lastError: string | null, running = false) => ({ running, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: 1, lastError });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((res) => { resolve = res; }); return { promise, resolve }; }
function totals(costUsd: number, userMessages: number) { return { sessions: 1, turns: userMessages, userMessages, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd, wallMs: 1, activeMs: 1, projects: 1, models: 1 }; }
function dashboard(from: number, to: number, costUsd: number, userMessages: number) {
  return { overview: { range: { from, to, label: "test" }, totals: totals(costUsd, userMessages) }, series: {}, models: {}, projects: {}, sessions: {} };
}

describe("AI log range resolution", () => {
  beforeEach(() => { __resetAilogStoreForTests(); invokeMock.mockReset().mockResolvedValue({}); });
  afterEach(() => { __resetAilogStoreForTests(); });

  it("sends one identical window to every report of a preset period", async () => {
    // Each report used to receive the bare preset and resolve it against its
    // own clock, so two calls a millisecond apart covered different windows.
    // The usage panels compare their range with the overview's and would never
    // agree, reporting "no records" while sitting on full data.
    const ranges: Array<{ anchor?: number | null; preset?: string | null }> = [];
    invokeMock.mockImplementation((_cmd: string, payload: Record<string, unknown> | undefined) => {
      const range = payload?.range as { anchor?: number; preset?: string } | undefined;
      if (range) ranges.push(range);
      return Promise.resolve({});
    });

    useAilogStore.setState({ preset: "90d" });
    await Promise.allSettled([
      useAilogStore.getState().refresh({ force: true }),
      useAilogStore.getState().refreshUsage({ force: true }),
    ]);

    expect(ranges.length).toBeGreaterThan(1);
    const [first] = ranges;
    expect(typeof first.anchor).toBe("number");
    for (const range of ranges) {
      expect(range.anchor).toBe(first.anchor);
      expect(range.preset).toBe("90d");
    }
  });
});

describe("AI log store U0", () => {
  beforeEach(() => { __resetAilogStoreForTests(); __resetPersistenceCoordinatorForTests(); markPersistentSchemaSupported(1); invokeMock.mockReset().mockResolvedValue({}); vi.mocked(ailogIndexStart).mockReset(); vi.mocked(ailogIndexStatus).mockReset(); vi.mocked(ailogSessionDetail).mockReset(); vi.mocked(ailogSessionSummarize).mockReset(); vi.mocked(ailogSummarizeStatus).mockReset(); });
  afterEach(() => { __resetAilogStoreForTests(); __resetPersistenceCoordinatorForTests(); });

  it.each([
    [{ kind: "unsupportedPlatform", message: "unsupported platform" }, "unsupportedPlatform", undefined],
    [{ kind: "invalidPayloadSchema", schemaVersion: 999, message: "payload mismatch" }, "invalidPayloadSchema", 999],
    [{ kind: "unsupportedSchema", schemaVersion: 999, message: "future schema" }, "unsupportedSchema", 999],
  ] as const)("quarantines a terminal USD/JPY persistence failure: %s", async (error, reason, schemaVersion) => {
    invokeMock.mockImplementation((command: string) => command === "ailog_set_usd_jpy_rate"
      ? Promise.reject(error)
      : Promise.resolve({}));

    useAilogStore.getState().setUsdJpyRate(160);

    await vi.waitFor(() => expect(getPersistentSchemaState()).toMatchObject({
      status: "quarantined",
      reason,
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
      requiresUnsavedConfirmation: true,
    }), { timeout: 2_000 });
    expect(useAilogStore.getState().usdJpyRate).toBe(160);
  });

  it("keeps an action failure when its following status refresh succeeds", async () => {
    vi.mocked(ailogIndexStart).mockRejectedValue(new Error("start failed"));
    await useAilogStore.getState().startIndex(false);
    vi.mocked(ailogIndexStatus).mockResolvedValue(indexStatus(null));
    await useAilogStore.getState().refreshIndexStatus();
    expect(useAilogStore.getState().index.actionError).toContain("start failed");
    expect(jobDisplayError(useAilogStore.getState().index)).toContain("start failed");
  });

  it("dismisses a background failure and clears the dismissal when a new run starts", async () => {
    vi.mocked(ailogIndexStatus).mockResolvedValue(indexStatus("old failure"));
    await useAilogStore.getState().refreshIndexStatus();
    useAilogStore.getState().dismissIndexError();
    expect(jobDisplayError(useAilogStore.getState().index)).toBeNull();
    vi.mocked(ailogIndexStart).mockResolvedValue({ started: true, alreadyRunning: false });
    vi.mocked(ailogIndexStatus).mockResolvedValue(indexStatus(null, true));
    await useAilogStore.getState().startIndex(false);
    expect(useAilogStore.getState().index.dismissedError).toBeNull();
  });

  it("starts at most one individual summary while its first request is pending", async () => {
    const pending = deferred<void>();
    vi.mocked(ailogSessionSummarize).mockReturnValue(pending.promise);
    vi.mocked(ailogSessionDetail).mockResolvedValue({} as any);
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ running: false, sessionsDone: 0, sessionsTotal: 0, sessionsRemaining: 0, lastFinishedAt: 0, lastError: null, elapsedMs: 0, estimatedInputChars: 0, inputTokens: 0, outputTokens: 0 });
    const first = useAilogStore.getState().summarizeSession("codex", "same");
    await useAilogStore.getState().summarizeSession("codex", "same");
    expect(ailogSessionSummarize).toHaveBeenCalledOnce();
    pending.resolve();
    await first;
  });

  it("keeps the open transcript when its individual summary arrives", async () => {
    const detailKey = { kind: "codex", sessionId: "current" };
    const transcript = { messages: [], truncated: false, omittedCount: 0 };
    useAilogStore.setState({ detailKey, transcript });
    const updated = { session: detailKey, summary: { outcome: "done" } };
    vi.mocked(ailogSessionSummarize).mockResolvedValueOnce();
    vi.mocked(ailogSessionDetail).mockResolvedValueOnce(updated as any);
    vi.mocked(ailogSummarizeStatus).mockResolvedValueOnce({
      running: true, sessionsDone: 1, sessionsTotal: 2, sessionsRemaining: 1,
      lastFinishedAt: 0, lastError: null, elapsedMs: 0, estimatedInputChars: 0, inputTokens: 0, outputTokens: 0,
    });
    await useAilogStore.getState().summarizeSession(detailKey.kind, detailKey.sessionId);
    expect(useAilogStore.getState().detail).toEqual(updated);
    expect(useAilogStore.getState().transcript).toBe(transcript);
  });

  it("does not restore a detail that closed while its individual summary was running", async () => {
    const pending = deferred<void>();
    vi.mocked(ailogSessionSummarize).mockReturnValue(pending.promise);
    vi.mocked(ailogSessionDetail).mockResolvedValue({} as any);
    vi.mocked(ailogSummarizeStatus).mockResolvedValue({ running: false, sessionsDone: 0, sessionsTotal: 0, sessionsRemaining: 0, lastFinishedAt: 0, lastError: null, elapsedMs: 0, estimatedInputChars: 0, inputTokens: 0, outputTokens: 0 });
    useAilogStore.setState({ detailKey: { kind: "codex", sessionId: "stale" } });
    const run = useAilogStore.getState().summarizeSession("codex", "stale");
    useAilogStore.getState().closeDetail();
    pending.resolve();
    await run;
    expect(ailogSessionDetail).not.toHaveBeenCalled();
    expect(useAilogStore.getState().detailKey).toBeNull();
    expect(useAilogStore.getState().detail).toBeNull();
  });

  it("sends options.groupBy on refreshUsage", async () => {
    useAilogStore.getState().setUsageSeriesAxis("model_raw");
    await useAilogStore.getState().refreshUsage();
    const seriesCall = invokeMock.mock.calls.find((call) => call[0] === "ailog_series");
    expect(seriesCall?.[1]).toMatchObject({ options: { groupBy: "model_raw" } });
  });

  it("sends project groupBy directly and derives family granularity", async () => {
    useAilogStore.getState().setUsageSeriesAxis("project");
    expect(useAilogStore.getState().granularity).toBe("family");
    await useAilogStore.getState().refreshUsage();
    const seriesCall = invokeMock.mock.calls.find((call) => call[0] === "ailog_series");
    expect(seriesCall?.[1]).toMatchObject({ options: { groupBy: "project" } });
  });

  it("sends pivot rowBy/colBy and auto-switches a duplicate axis", async () => {
    useAilogStore.getState().setPivotRowBy("model_raw");
    expect(useAilogStore.getState().pivotRowBy).toBe("model_raw");
    expect(useAilogStore.getState().pivotColBy).toBe("project");
    await Promise.resolve();
    const pivotCall = invokeMock.mock.calls.find((call) => call[0] === "ailog_pivot");
    expect(pivotCall?.[1]).toMatchObject({ options: { rowBy: "model_raw", colBy: "project" } });
  });

  it("sends filters.includeSidechain rather than snake_case", async () => {
    useAilogStore.getState().setIncludeSidechain(true);
    await useAilogStore.getState().refreshUsage();
    const seriesCall = invokeMock.mock.calls.find((call) => call[0] === "ailog_series");
    const filters = (seriesCall?.[1] as { filters: Record<string, unknown> } | undefined)?.filters;
    expect(filters).toMatchObject({ includeSidechain: true });
    expect(filters).not.toHaveProperty("include_sidechain");
  });

  it("loads the strictly adjacent prior range once and reuses it while range and filters stay unchanged", async () => {
    invokeMock.mockImplementation((command: string, args: { range: { preset?: string; from?: number; to?: number } }) => {
      if (command === "ailog_overview") {
        if (args.range.from === 0) return dashboard(0, 99, 10, 10).overview;
        return dashboard(100, 199, 30, 20).overview;
      }
      return {};
    });

    await useAilogStore.getState().refresh();
    await useAilogStore.getState().refresh();

    const overviewCalls = invokeMock.mock.calls.filter(([command]) => command === "ailog_overview");
    expect(overviewCalls).toHaveLength(2);
    expect(overviewCalls[1]?.[1]).toMatchObject({ range: { from: 0, to: 99 } });
    await vi.waitFor(() => expect(useAilogStore.getState().previousTotals).toEqual(totals(10, 10)), { timeout: 2_000 });
  });

  it("prefetches rework rankings from loadUsage and caches later visits", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_rework_rankings") return { failedCommands: [], rewrittenFiles: [] };
      if (command === "ailog_overview") return dashboard(100, 199, 30, 20).overview;
      return {};
    });

    await useAilogStore.getState().loadUsage();
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_rework_rankings")).toHaveLength(1);

    await useAilogStore.getState().refreshReworkRankings();
    await useAilogStore.getState().refreshReworkRankings();
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_rework_rankings")).toHaveLength(1);
    expect(useAilogStore.getState().reworkRankings).toEqual({ failedCommands: [], rewrittenFiles: [] });
  });

  it("scopes a rework-rankings failure to that section", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_rework_rankings") return Promise.reject(new Error("rankings down"));
      return {};
    });
    await useAilogStore.getState().refreshReworkRankings();
    expect(useAilogStore.getState().reworkRankings).toBeNull();
    expect(useAilogStore.getState().reworkRankingsError).toContain("rankings down");
    expect(useAilogStore.getState().dashboardError).toBeNull();
    expect(useAilogStore.getState().usageError).toBeNull();
  });

  it("hides change data for all time and when the non-fatal prior request fails", async () => {
    invokeMock.mockImplementation((command: string, args: { range: { preset?: string; from?: number } }) => {
      if (command === "ailog_overview") {
        if (args.range.from !== undefined) return Promise.reject(new Error("prior unavailable"));
        return dashboard(100, 199, 30, 20).overview;
      }
      return {};
    });

    useAilogStore.getState().setPreset("all");
    await useAilogStore.getState().refresh();
    expect(useAilogStore.getState().previousTotals).toBeNull();
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_overview")).toHaveLength(1);

    useAilogStore.getState().setPreset("30d");
    await useAilogStore.getState().refresh();
    expect(useAilogStore.getState().overview?.totals).toEqual(totals(30, 20));
    expect(useAilogStore.getState().dashboardError).toBeNull();
    expect(useAilogStore.getState().previousTotals).toBeNull();
  });

  it("does not clear rankings when the current preset is selected again", () => {
    const report = { failedCommands: [], rewrittenFiles: [] };
    useAilogStore.setState({ reworkRankings: report, reworkRankingsLoading: false, preset: "30d" });
    useAilogStore.getState().setPreset("30d");
    expect(useAilogStore.getState().preset).toBe("30d");
    expect(useAilogStore.getState().reworkRankings).toBe(report);
  });

  it("retains rankings when the period changes, including an incomplete custom range", () => {
    const report = { failedCommands: [], rewrittenFiles: [] };
    useAilogStore.setState({ reworkRankings: report, preset: "30d", customFrom: "", customTo: "" });
    useAilogStore.getState().setPreset("custom");
    expect(useAilogStore.getState().reworkRankings).toBe(report);
    useAilogStore.getState().setCustomRange("2026-01-01", "");
    expect(useAilogStore.getState().reworkRankings).toBe(report);
    useAilogStore.getState().setCustomRange("2026-01-01", "2026-01-31");
    expect(useAilogStore.getState().reworkRankings).toBe(report);
  });

  it("drops a rework ranking response that started before cache invalidation", async () => {
    const first = deferred<{ failedCommands: { name: string }[]; rewrittenFiles: unknown[] }>();
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_rework_rankings") return first.promise;
      return {};
    });
    const pending = useAilogStore.getState().refreshReworkRankings();
    invalidateAilogCaches();
    first.resolve({ failedCommands: [{ name: "stale" }], rewrittenFiles: [] });
    await pending;
    expect(useAilogStore.getState().reworkRankings).toBeNull();
  });

  it("prefetches model handoffs from loadUsage and caches later visits", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_model_handoffs") return { range: { from: 0, to: 1, label: "test" }, granularity: "raw", handoffs: [{ from: "a", to: "b", count: 1 }] };
      if (command === "ailog_overview") return dashboard(100, 199, 30, 20).overview;
      return {};
    });

    await useAilogStore.getState().loadUsage();
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_model_handoffs")).toHaveLength(1);

    await useAilogStore.getState().refreshModelHandoffs();
    await useAilogStore.getState().refreshModelHandoffs();
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_model_handoffs")).toHaveLength(1);
    expect(useAilogStore.getState().handoffs?.handoffs).toEqual([{ from: "a", to: "b", count: 1 }]);
  });

  it("scopes a model-handoffs failure to that section", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_model_handoffs") return Promise.reject(new Error("handoffs down"));
      return {};
    });
    await useAilogStore.getState().refreshModelHandoffs();
    expect(useAilogStore.getState().handoffs).toBeNull();
    expect(useAilogStore.getState().handoffsError).toContain("handoffs down");
    expect(useAilogStore.getState().dashboardError).toBeNull();
    expect(useAilogStore.getState().usageError).toBeNull();
  });

  it("force-refreshes handoffs from loadUsage independent of visibility", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_model_handoffs") return { range: { from: 0, to: 1, label: "test" }, granularity: "raw", handoffs: [] };
      if (command === "ailog_overview") return dashboard(100, 199, 30, 20).overview;
      return {};
    });
    await useAilogStore.getState().loadUsage({ force: true });
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_model_handoffs")).toHaveLength(1);

    useAilogStore.getState().setHandoffsOpen(true);
    await useAilogStore.getState().loadUsage({ force: true });
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_model_handoffs")).toHaveLength(2);
  });

  it("force-refreshes rankings from loadUsage independent of visibility", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_rework_rankings") return { failedCommands: [], rewrittenFiles: [] };
      if (command === "ailog_overview") return dashboard(100, 199, 30, 20).overview;
      return {};
    });
    await useAilogStore.getState().loadUsage({ force: true });
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_rework_rankings")).toHaveLength(1);

    useAilogStore.getState().setReworkRankingsOpen(true);
    await useAilogStore.getState().loadUsage({ force: true });
    expect(invokeMock.mock.calls.filter(([command]) => command === "ailog_rework_rankings")).toHaveLength(2);
  });

  it("resets prior-period status when the filter context changes", () => {
    invokeMock.mockImplementation(() => new Promise(() => {}));
    useAilogStore.setState({ previousTotals: totals(10, 5), previousTotalsStatus: "ready" });

    useAilogStore.getState().setSelection({ model: { key: "gpt-5.6-sol", label: "gpt-5.6-sol" } });

    expect(useAilogStore.getState().previousTotals).toBeNull();
    expect(useAilogStore.getState().previousTotalsStatus).toBe("loading");
  });

  it("keeps failed session conditions so retry repeats the requested page and sort", async () => {
    invokeMock.mockImplementation((command: string) => command === "ailog_sessions"
      ? Promise.reject(new Error("sessions unavailable"))
      : {});
    useAilogStore.setState({
      sessionSort: "cost",
      sessionPage: 2,
      sessionQuery: "needle",
      sessionAppliedSort: "rework",
      sessionAppliedPage: 0,
      sessionAppliedQuery: "",
    });

    await useAilogStore.getState().refreshSessions();

    expect(useAilogStore.getState().sessionSort).toBe("cost");
    expect(useAilogStore.getState().sessionPage).toBe(2);
    expect(useAilogStore.getState().sessionQuery).toBe("needle");
    expect(useAilogStore.getState().sessionAppliedSort).toBe("rework");
    expect(useAilogStore.getState().sessionAppliedPage).toBe(0);
    expect(useAilogStore.getState().sessionError).toContain("sessions unavailable");
  });

  it("scopes a series failure to the chart without clearing independent rhythm data", async () => {
    invokeMock.mockImplementation((command: string) => command === "ailog_series"
      ? Promise.reject(new Error("usage unavailable"))
      : {});
    useAilogStore.setState({ usageSeries: { old: true } as any, usageRhythm: { old: true } as any });

    await useAilogStore.getState().refreshUsage({ force: true });

    expect(useAilogStore.getState().usageSeries).toEqual({ old: true });
    expect(useAilogStore.getState().usageRhythm).toEqual({ old: true });
    expect(useAilogStore.getState().usageError).toContain("usage unavailable");
  });
});

describe("AI log report latency and cache boundaries", () => {
  beforeEach(() => {
    __resetAilogStoreForTests();
    invokeMock.mockReset().mockImplementation((command: string) => command === "ailog_overview"
      ? dashboard(100, 199, 30, 20).overview : {});
  });
  afterEach(__resetAilogStoreForTests);

  const calls = (command: string) => invokeMock.mock.calls.filter(([name]) => name === command).length;

  it("prefetches rhythm without letting its slow response hold the visible chart", async () => {
    const rhythm = deferred<unknown>();
    invokeMock.mockImplementation((command: string) => {
      if (command === "ailog_usage_rhythm") return rhythm.promise;
      if (command === "ailog_overview") return dashboard(100, 199, 30, 20).overview;
      return {};
    });
    const pending = useAilogStore.getState().loadUsage();
    await vi.waitFor(() => expect(calls("ailog_usage_rhythm")).toBe(1));
    expect(useAilogStore.getState().usageLoading).toBe(false);
    expect(useAilogStore.getState().usageSeries).toEqual({});
    rhythm.resolve({});
    await pending;
  });

  it("keeps aggregate rankings cached after includeSidechain changes and refetches only sessions", async () => {
    await useAilogStore.getState().loadUsage();
    const aggregateCommands = ["ailog_overview", "ailog_series", "ailog_models", "ailog_breakdown",
      "ailog_pivot", "ailog_rework_rankings", "ailog_model_handoffs", "ailog_usage_rhythm"];
    for (const command of aggregateCommands) expect(calls(command), command).toBeGreaterThan(0);
    const cached = useAilogStore.getState();
    const warmedCalls = invokeMock.mock.calls.length;

    useAilogStore.getState().setIncludeSidechain(true);
    await useAilogStore.getState().loadUsage();

    expect(invokeMock.mock.calls.slice(warmedCalls).map(([command]) => command)).toEqual(["ailog_sessions"]);
    expect(invokeMock.mock.calls.at(-1)?.[1]).toMatchObject({ filters: { includeSidechain: true } });
    const refreshed = useAilogStore.getState();
    for (const key of ["overview", "usageSeries", "models", "breakdown", "pivot", "reworkRankings", "handoffs", "usageRhythm"] as const) {
      expect(refreshed[key], key).toBe(cached[key]);
    }

    const toggledCalls = invokeMock.mock.calls.length;
    useAilogStore.getState().setIncludeSidechain(false);
    await useAilogStore.getState().loadUsage();
    // Returning to the already cached session filter needs no IPC at all.
    expect(invokeMock.mock.calls).toHaveLength(toggledCalls);
    expect(useAilogStore.getState().includeSidechain).toBe(false);
  });

  it("reuses period reports and session pages across chart grouping and bucket changes", async () => {
    await useAilogStore.getState().loadUsage();
    const overviewCount = calls("ailog_overview");
    useAilogStore.getState().setUsageSeriesAxis("provider");
    await useAilogStore.getState().loadUsage();
    useAilogStore.getState().setUsageBucket("week");
    await useAilogStore.getState().loadUsage();
    expect(calls("ailog_overview")).toBe(overviewCount);
    expect(calls("ailog_sessions")).toBe(1);
    expect(calls("ailog_breakdown")).toBe(1);
    expect(calls("ailog_pivot")).toBe(1);
    expect(calls("ailog_series")).toBe(3);
    expect(calls("ailog_models")).toBe(2); // raw and provider are different model reports
    useAilogStore.getState().setUsageSeriesAxis("model_raw");
    useAilogStore.getState().setUsageBucket("day");
    await useAilogStore.getState().loadUsage();
    expect(calls("ailog_series")).toBe(3);
    expect(calls("ailog_models")).toBe(2);
  });

  it("uses cached reports when revisiting a period, but force and invalidation fetch new data", async () => {
    await useAilogStore.getState().loadUsage();
    useAilogStore.getState().setPreset("7d");
    await useAilogStore.getState().loadUsage();
    const count = invokeMock.mock.calls.length;
    useAilogStore.getState().setPreset("30d");
    await useAilogStore.getState().loadUsage();
    expect(invokeMock.mock.calls).toHaveLength(count);
    await useAilogStore.getState().loadUsage({ force: true });
    expect(invokeMock.mock.calls.length).toBeGreaterThan(count);
    const forcedCount = invokeMock.mock.calls.length;
    invalidateAilogCaches();
    await useAilogStore.getState().loadUsage();
    expect(invokeMock.mock.calls.length).toBeGreaterThan(forcedCount);
  });

  it("caches rhythm independently of chart axes and keeps a rhythm error out of the chart", async () => {
    await useAilogStore.getState().refreshUsageRhythm();
    useAilogStore.getState().setUsageSeriesAxis("provider");
    useAilogStore.getState().setUsageBucket("week");
    await useAilogStore.getState().refreshUsageRhythm();
    expect(calls("ailog_usage_rhythm")).toBe(1);
    invokeMock.mockImplementation((command: string) => command === "ailog_usage_rhythm"
      ? Promise.reject(new Error("rhythm unavailable")) : {});
    await useAilogStore.getState().refreshUsageRhythm({ force: true });
    expect(useAilogStore.getState().usageRhythmError).toContain("rhythm unavailable");
    expect(useAilogStore.getState().usageError).toBeNull();
    await useAilogStore.getState().refreshUsage();
    expect(useAilogStore.getState().usageSeries).toEqual({});
  });

  it("refreshes rhythm after an update even when its view is not selected", async () => {
    useAilogStore.getState().setUsageRhythmOpen(true);
    await useAilogStore.getState().loadUsage({ force: true });
    expect(calls("ailog_usage_rhythm")).toBe(1);
    const previousRhythm = useAilogStore.getState().usageRhythm;
    useAilogStore.getState().setUsageRhythmOpen(false);
    await useAilogStore.getState().loadUsage({ force: true });
    expect(calls("ailog_usage_rhythm")).toBe(2);
    expect(useAilogStore.getState().usageRhythm).toEqual(previousRhythm);
    await useAilogStore.getState().refreshUsageRhythm();
    expect(calls("ailog_usage_rhythm")).toBe(2);
  });

  it("shares an active forced request instead of repainting an older cached overview", async () => {
    await useAilogStore.getState().refresh();
    const next = deferred<unknown>();
    invokeMock.mockImplementation((command: string) => command === "ailog_overview" ? next.promise : {});
    const forced = useAilogStore.getState().refresh({ force: true });
    const shared = useAilogStore.getState().refresh();
    const fresh = dashboard(100, 199, 90, 50).overview;
    next.resolve(fresh);
    await Promise.all([forced, shared]);
    expect(useAilogStore.getState().overview).toBe(fresh);
  });

  it("drops a late model grouping and late chart after their inputs change", async () => {
    const oldModel = deferred<unknown>();
    const oldSeries = deferred<unknown>();
    invokeMock.mockImplementation((command: string, args: any) => {
      if (command === "ailog_overview") return dashboard(100, 199, 30, 20).overview;
      if (command === "ailog_models") return args.options.granularity === "raw" ? oldModel.promise : { fresh: true };
      if (command === "ailog_series") return args.options.bucket === "day" ? oldSeries.promise : { fresh: true };
      return {};
    });
    const old = useAilogStore.getState().loadUsage();
    await useAilogStore.getState().refresh();
    useAilogStore.getState().setUsageSeriesAxis("provider");
    useAilogStore.getState().setUsageBucket("week");
    await useAilogStore.getState().loadUsage();
    oldModel.resolve({ stale: true });
    oldSeries.resolve({ stale: true });
    await old;
    expect(useAilogStore.getState().models).toEqual({ fresh: true });
    expect(useAilogStore.getState().usageSeries).toEqual({ fresh: true });
  });
});

describe("selectionFilters", () => {
  it("puts model and project on the filters together", () => {
    const filters = selectionFilters(emptyFilters(), {
      model: { key: "gpt-5.6-sol", label: "gpt-5.6-sol" },
      project: { key: "mycmux", label: "mycmux" },
    });
    expect(filters.models).toEqual(["gpt-5.6-sol"]);
    expect(filters.projects).toEqual(["mycmux"]);
  });

  it("puts a model-only selection on models", () => {
    const filters = selectionFilters(emptyFilters(), {
      model: { key: "gpt-5.6-sol", label: "gpt-5.6-sol" },
    });
    expect(filters.models).toEqual(["gpt-5.6-sol"]);
    expect(filters.projects).toEqual([]);
  });

  it("puts a project-only selection on projects", () => {
    const filters = selectionFilters(emptyFilters(), {
      project: { key: "mycmux", label: "mycmux" },
    });
    expect(filters.models).toEqual([]);
    expect(filters.projects).toEqual(["mycmux"]);
  });

  it("passes filters through when selection is null", () => {
    const base = emptyFilters();
    expect(selectionFilters(base, null)).toBe(base);
  });
});
