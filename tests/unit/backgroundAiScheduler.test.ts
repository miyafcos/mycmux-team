import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke: mocks.invoke }));

import {
  __resetBackgroundAiSchedulerForTests,
  observeActiveSession,
  observeAheadSessions,
  retryActiveSession,
  useBackgroundAiSuggestionStore,
} from "../../src/lib/backgroundAiScheduler";
import { createBatch, sealBatch } from "../../src/lib/dispatchBatch";
import { sampleSeat } from "../helpers/sampleSeat";
import { logicalSessionId } from "../../src/lib/logicalSessionId";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { __resetReportInboxStoreForTests, useReportInboxStore } from "../../src/stores/reportInboxStore";
import { useSettingsStore } from "../../src/stores/settingsStore";

const NOW = Date.parse("2026-08-20T12:00:00.000Z");

function target(sessionId = "session-a", eventSeq = 1, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    displayState: "done" as const,
    questionActive: false,
    eventSeq,
    tabLabel: "Target tab",
    cwd: "C:\\work\\target",
    ...overrides,
  };
}

function status(revision: number) {
  return {
    server_epoch: "epoch-a",
    session_id: "session-a",
    session_revision: revision,
    status: {
      lifecycle: "alive",
      seat: sampleSeat("ended", { since: NOW + revision }),
      attention: { kind: "done", state_since: NOW + revision, detail: null },
    },
  } as never;
}

function judgeResult(label = "Check remaining") {
  return {
    oneLine: "Suggested next action",
    completionAssessment: "Waiting for direction",
    nextActions: [{ label, prompt: "Check the remaining work and continue" }],
  };
}

function judgeCalls() {
  return mocks.invoke.mock.calls.filter(([name]) => name === "run_next_action_judge");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.invoke.mockReset();
  __resetReportInboxStoreForTests();
  __resetBackgroundAiSchedulerForTests();
  useSettingsStore.setState({ replyDraftSuggestionsEnabled: false });
  useAiSettingsStore.setState({ aiEnabled: true, aiProvider: "codex", aiModel: "gpt-5.6-luna" });
});

afterEach(() => {
  __resetBackgroundAiSchedulerForTests();
  __resetReportInboxStoreForTests();
  vi.useRealTimers();
});

describe("backgroundAiScheduler", () => {
  it("does not invoke when the feature flags are off", async () => {
    observeActiveSession(target());
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(0);
  });

  it("schedules the active eligible session without a frontend excerpt", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    mocks.invoke.mockResolvedValue(judgeResult());
    observeActiveSession(target());
    await vi.advanceTimersByTimeAsync(1_500);
    const calls = judgeCalls();
    expect(calls).toHaveLength(1);
    const args = calls[0]?.[1] as Record<string, unknown>;
    expect(args).toMatchObject({
      sessionId: "session-a",
      cycleKey: "active:session-a",
      promptVersion: "next-action-v2",
      purpose: "next-action",
      tabLabel: "Target tab",
      cwd: "C:\\work\\target",
    });
    expect(args).not.toHaveProperty("conversationExcerpt");
  });

  it("reuses a ready result for the same event and reschedules on a new event", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    mocks.invoke.mockResolvedValue(judgeResult());
    observeActiveSession(target());
    await vi.advanceTimersByTimeAsync(1_500);
    await Promise.resolve();
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-a"]?.status).toBe("ready");
    observeActiveSession(target());
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(1);
    observeActiveSession(target("session-a", 2));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(2);
  });

  it("lets a started judge finish after switching so the next visit is instant", async () => {
    // Until 2026-08-30 switching sessions aborted the running judge: 22 of 27
    // real runs were cancelled that way and only 5 ever produced anything.
    // The result is keyed by session, so finishing it is what makes coming
    // back instant.
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    let resolveOld: ((value: unknown) => void) | undefined;
    mocks.invoke.mockImplementation((name: string) => {
      if (name === "run_next_action_judge") return new Promise((resolve) => { resolveOld = resolve; });
      return Promise.resolve(true);
    });
    observeActiveSession(target("session-a"));
    await vi.advanceTimersByTimeAsync(1_500);
    observeActiveSession(target("session-b"));
    expect(mocks.invoke).not.toHaveBeenCalledWith("abort_next_action_judge", expect.anything());
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-a"]?.status).toBe("loading");
    resolveOld?.(judgeResult("Old result"));
    await Promise.resolve();
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-a"]?.status).toBe("ready");
  });

  it("runs at most two judges at once and drops the oldest waiting one", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    const resolvers: Array<(value: unknown) => void> = [];
    mocks.invoke.mockImplementation((name: string) => {
      if (name === "run_next_action_judge") return new Promise((resolve) => { resolvers.push(resolve); });
      return Promise.resolve(true);
    });
    // Seven visited sessions: two run, four wait, and the oldest waiting one
    // is dropped once the queue is full.
    for (let index = 0; index < 7; index += 1) {
      observeActiveSession(target(`session-${index}`, index + 1));
      await vi.advanceTimersByTimeAsync(1_500);
    }
    expect(judgeCalls()).toHaveLength(2);
    const store = () => useBackgroundAiSuggestionStore.getState().bySession;
    expect(store()["session-0"]?.status).toBe("loading");
    expect(store()["session-2"]).toBeUndefined();
    expect(store()["session-6"]?.status).toBe("loading");

    resolvers[0]?.(judgeResult("first"));
    await vi.advanceTimersByTimeAsync(0);
    // A finished judge hands its slot to the next session in the queue.
    expect(judgeCalls()).toHaveLength(3);
    expect(store()["session-0"]?.status).toBe("ready");
  });

  it("does not schedule running or question-active targets and clears loading state", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    observeActiveSession(target());
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-a"]?.status).toBe("loading");
    observeActiveSession(target("session-a", 1, { displayState: "running" }));
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-a"]).toBeUndefined();
    observeActiveSession(target("session-b", 1, { questionActive: true }));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(0);
  });

  it("does not schedule from the removed status-card trigger", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    useReportInboxStore.getState().ingestStatusEvent(status(1));
    expect(useReportInboxStore.getState().cardIds).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(0);
  });

  it("does not ask the AI to summarize two finished child reports", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    const members = ["session-a", "session-b"].map((sessionId) => ({
      logicalSessionId: logicalSessionId(`tab-${sessionId}`),
      ptySessionId: sessionId,
      label: sessionId,
      delivery: { state: "confirmed" as const, detail: "confirmed" },
    }));
    useReportInboxStore.getState().registerSealedDispatchBatch({
      batch: sealBatch(createBatch(members.map((member) => ({
        logicalSessionId: member.logicalSessionId, instructionRef: member.ptySessionId, label: member.label,
      })), { batchId: "batch-summary" })),
      commandKind: "plain",
      members,
    });
    for (const member of members) {
      useReportInboxStore.getState().ingestBatchCompletionEvidence("batch-summary", member.ptySessionId, {
        source: "livebrief", kind: "turn-ended", observedAt: NOW, sourceRef: `turn-${member.ptySessionId}`,
      });
    }
    await vi.advanceTimersByTimeAsync(1_500);
    const report = useReportInboxStore.getState().dispatchBatchesById["batch-summary"]!;
    expect(Object.values(report.membersByAssignmentId).map((member) => member.evidences.length)).toEqual([1, 1]);
    expect(report.batch.publishedSummaryRevision).toBeGreaterThan(0);
    expect(judgeCalls()).toHaveLength(0);
  });

  it("clears the session instead of showing a no-context failure", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    mocks.invoke.mockRejectedValue({ code: "no_context" });
    observeActiveSession(target());
    await vi.advanceTimersByTimeAsync(1_500);
    await Promise.resolve();
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-a"]).toBeUndefined();
  });

  it("retries a ready active session with a fresh judge request", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    mocks.invoke.mockResolvedValue(judgeResult());
    observeActiveSession(target());
    await vi.advanceTimersByTimeAsync(1_500);
    await Promise.resolve();
    retryActiveSession();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(2);
  });
});

describe("preparing a suggestion before the session is opened", () => {
  beforeEach(() => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    mocks.invoke.mockImplementation((name: string) => {
      if (name === "run_next_action_judge") return new Promise(() => {});
      return Promise.resolve(true);
    });
  });

  it("runs for a visible idle session nobody has opened yet", async () => {
    observeAheadSessions([target("session-ahead", 1)]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(1);
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-ahead"]?.status).toBe("loading");
  });

  it("skips a session that is already active, pending or answered", async () => {
    observeActiveSession(target("session-active"));
    await vi.advanceTimersByTimeAsync(1_500);
    const before = judgeCalls().length;
    observeAheadSessions([target("session-active")]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(before);

    observeAheadSessions([target("session-ahead", 1)]);
    await vi.advanceTimersByTimeAsync(1_500);
    const afterFirst = judgeCalls().length;
    observeAheadSessions([target("session-ahead", 1)]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(afterFirst);
  });

  it("never prepares a session that is still working or asking", async () => {
    observeAheadSessions([
      target("session-running", 1, { displayState: "running" }),
      target("session-asking", 1, { questionActive: true }),
    ]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(0);
  });

  it("lets concurrency, not the burst, decide how many run at once", async () => {
    // Twenty visible sessions do not become twenty judges: two run, four wait,
    // and the rest are dropped as they arrive.
    observeAheadSessions(Array.from({ length: 20 }, (_, index) => target(`session-a${index}`, 1)));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(2);
  });

  it("stops for the day once the budget is spent, and the active session still runs", async () => {
    // Each run costs a real judge, so an idle machine cannot spend the day
    // generating suggestions nobody reads.
    mocks.invoke.mockImplementation((name: string) => {
      if (name === "run_next_action_judge") return Promise.resolve(judgeResult());
      return Promise.resolve(true);
    });
    for (let index = 0; index < 14; index += 1) {
      observeAheadSessions([target(`session-day${index}`, 1)]);
      await vi.advanceTimersByTimeAsync(1_500);
    }
    expect(judgeCalls()).toHaveLength(12);
    expect(useBackgroundAiSuggestionStore.getState().bySession["session-day12"]).toBeUndefined();

    // Someone is waiting for the active one: it never draws from the budget.
    observeActiveSession(target("session-waiting-on-someone"));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls().some(([, args]) => (args as Record<string, unknown>).sessionId === "session-waiting-on-someone")).toBe(true);
  });

  it("does nothing while the feature is off", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: false });
    observeAheadSessions([target("session-ahead", 1)]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(judgeCalls()).toHaveLength(0);
  });
});
