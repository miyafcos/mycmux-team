import { describe, expect, it, vi } from "vitest";
import contract from "../fixtures/seat_contract.json";
import {
  applySweep, applyVerdictSelection, buildSweepRows, initialSweepSelection, scanTabs, sweepHoldNotes, sweepJudgeTargets,
  TAB_SWEEP_IDLE_MS, type SweepScanSource,
} from "../../src/components/layout/tabSweep";
import { scanGroupingContext } from "../../src/components/layout/tabGrouping";
import { createAutoSweepRunner, sweepReviewTargetIds, type AutoSweepDependencies } from "../../src/components/layout/tabSweepAuto";
import { confirmPtyExit, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import type { PtyMetadataSnapshot } from "../../src/lib/ipc";
import { readSeat, type Seat } from "../../src/lib/seat";
import type { PaneTab, Workspace } from "../../src/types";
import { sampleSeat } from "../helpers/sampleSeat";

const NOW = contract.now;
const ENDED = NOW - 10 * 60_000;
const ended = (over: Partial<Seat> = {}) => sampleSeat("ended", { since: ENDED, turn_ended_at: ENDED, ...over });

function tab(id: string, over: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `s-${id}`, agentId: "claude", type: "terminal", label: `名前 ${id}`, agentKind: "claude", agentSessionId: `c-${id}`, ...over };
}

function child(id: string, over: Partial<PaneTab> = {}): PaneTab {
  return tab(id, { delegatedByTabId: "parent", delegatedByAgentSessionId: "c-parent", delegatedAt: ENDED - 60_000, ...over });
}

function workspace(tabs: PaneTab[]): Workspace {
  return {
    id: "w", name: "ひかりスタ", gridTemplateId: "1x1", status: "running", createdAt: 0,
    panes: [{ id: "p", agentId: "claude", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs }],
  };
}

function source(tabs: PaneTab[], seats: Record<string, Seat>, over: Partial<SweepScanSource> = {}): SweepScanSource {
  return {
    workspaces: [workspace(tabs)],
    // Nothing of this workspace is on screen.
    activeWorkspaceId: null,
    activeSessionId: null,
    metadata: {},
    processMetadata: Object.fromEntries(tabs.map((item) => [item.sessionId, {} as PtyMetadataSnapshot[string]])),
    processMetadataAvailable: true,
    lastOutputBySession: {},
    isScreenObserved: () => false,
    readTail: async () => ["❯"],
    now: NOW,
    seatBySession: Object.fromEntries(Object.entries(seats).map(([id, seat]) => [`s-${id}`, seat])),
    humanSent: () => "not_sent",
    ...over,
  };
}

const parent = tab("parent");
const rowsOf = async (input: SweepScanSource) => buildSweepRows(await scanTabs(input));

describe("what the seat keeps out of the sweep", () => {
  it.each(contract.cases)("an ordinary tab: $name", async ({ seat: raw }) => {
    const seat = readSeat(raw)!;
    const [row] = await rowsOf(source([tab("a")], { a: seat }));
    const open = ["ended", "idle", "stopped"].includes(seat.kind) && seat.work.count === 0 && !seat.scheduled && !seat.unread;
    expect(row.kind).toBe(open ? "CANDIDATE" : "LOCKED");
  });

  it("says an unread reply, also of a tab whose terminal ended, and offers it once read", async () => {
    publishCodexRestoreNoticeEpoch("s-dead", 901);
    confirmPtyExit("s-dead", 901);
    const tabs = [tab("live"), tab("dead")];
    const unread = await scanTabs(source(tabs, { live: ended({ unread: true }), dead: ended({ unread: true }) }, {
      processMetadata: { "s-live": {} as PtyMetadataSnapshot[string] },
    }));
    expect(unread.locked.map((item) => [item.id, item.lockReasons])).toEqual([["live", ["unread"]], ["dead", ["unread"]]]);

    // Read, not mounted any more, and quiet for more than five minutes.
    const read = await scanTabs(source([tab("live")], { live: ended() }, {
      lastOutputBySession: { "s-live": NOW - TAB_SWEEP_IDLE_MS - 1 },
    }));
    expect(read.candidates.map((item) => item.id)).toEqual(["live"]);
  });

  it("never closes a tab with text, images or a send left in its reply box", async () => {
    const found = await scanTabs(source([parent, child("kid")], { parent: ended(), kid: ended() }, {
      draftSessionIds: new Set(["s-parent", "s-kid"]),
    }));
    expect(found.locked.map((item) => item.lockReasons)).toEqual([["queued_input"], ["queued_input"]]);
  });

  it("does not tick in advance what it cannot verify, even when the judge calls it done", async () => {
    const rows = await rowsOf(source(
      [parent, tab("grok", { agentKind: "grok", agentId: "grok" }), tab("undecided"), child("unknown", { agentKind: "grok" })],
      { parent: ended(), grok: ended(), unknown: ended() },
    ));
    const verdicts = rows.map((row) => ({ id: row.tab.id, verdict: "done_waiting" as const }));
    const ticked = applyVerdictSelection(initialSweepSelection(rows), rows, verdicts);
    expect([...ticked]).toEqual(["parent"]);
    expect(rows.find((row) => row.tab.id === "unknown")).toMatchObject({ group: "CHILD", selectable: true });
    expect(sweepHoldNotes(rows.find((row) => row.tab.id === "unknown")!.tab)).toEqual(["実行中の処理を確認できません"]);
  });

  it("warns that a tab without a conversation id cannot be resumed", async () => {
    const agy = tab("agy", { agentKind: undefined, agentSessionId: undefined, agentId: "shell", launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } });
    const shell = tab("shell", { agentKind: undefined, agentSessionId: undefined, agentId: "shell" });
    const rows = await rowsOf(source([agy, shell, child("fresh", { agentSessionId: undefined })], { fresh: ended() }));
    const notes = Object.fromEntries(rows.map((row) => [row.tab.id, sweepHoldNotes(row.tab).includes("会話は戻せません")]));
    expect(notes).toEqual({ agy: true, shell: false, fresh: true });
    expect([...initialSweepSelection(rows)]).toEqual([]);
  });
});

describe("finished children", () => {
  it("come first, ticked unless the parent works or the user may have written to them", async () => {
    publishCodexRestoreNoticeEpoch("s-gone", 902);
    confirmPtyExit("s-gone", 902);
    const boss = tab("boss");
    const tabs = [
      parent, boss, tab("plain"), tab("gone"),
      child("ready"),
      child("busy", { delegatedByTabId: "boss" }),
      child("typed"),
      child("old"),
      child("orphan", { delegatedByTabId: "closed-long-ago" }),
      child("elsewhere", { delegatedByTabId: "peer" }),
    ];
    const seats = {
      parent: ended(), boss: sampleSeat("working"), plain: ended(), ready: ended({ unread: true }), busy: ended(),
      typed: ended(), old: ended(), orphan: ended(), elsewhere: ended(), "other-window": sampleSeat("background"),
    };
    const rows = await rowsOf(source(tabs, seats, {
      processMetadata: Object.fromEntries(tabs.filter((item) => item.id !== "gone")
        .map((item) => [item.sessionId, {} as PtyMetadataSnapshot[string]])),
      // Printed a minute ago: the five quiet minutes are not asked of a finished child.
      lastOutputBySession: { "s-ready": NOW - 60_000 },
      peerTabs: [{ tabId: "peer", sessionId: "s-other-window", label: "北斗学院" }],
      humanSent: (ids) => ids.includes("c-typed") ? "sent" : ids.includes("c-old") ? "unknown" : "not_sent",
    }));
    expect(rows.slice(0, 6).map((row) => [row.tab.id, row.group, sweepHoldNotes(row.tab)])).toEqual([
      ["ready", "CHILD", []],
      ["busy", "CHILD", ["親が作業中"]],
      ["typed", "CHILD", ["自分で入力した会話"]],
      ["old", "CHILD", ["自分で入力したか分からない会話"]],
      ["orphan", "CHILD", []],
      ["elsewhere", "CHILD", ["親が作業中"]],
    ]);
    expect(rows[6]).toMatchObject({ group: "DEAD", tab: { id: "gone" } });
    expect(rows[0].tab.finishedChild?.parentName).toBe("名前 parent");
    expect([...initialSweepSelection(rows)]).toEqual(["ready", "orphan", "gone"]);
  });

  it("keeps their screens away from the judge", async () => {
    const found = await scanTabs(source([parent, child("kid", { label: undefined })], { parent: ended(), kid: ended() }));
    const targets = sweepJudgeTargets(found);
    expect([...targets.candidates, ...targets.unnamed].map((item) => item.id)).toEqual(["parent"]);
  });

  it("are not finished children while their screen shows work", async () => {
    const rows = await rowsOf(source([child("kid")], { kid: ended() }, {
      readTail: async () => ["• Working (12s • esc to interrupt)", "❯"],
    }));
    expect(rows[0]).toMatchObject({ kind: "LOCKED", group: "LOCKED" });
  });

  it("locks displayed and input tabs even after their children have exited", async () => {
    const tabs = [child("shown"), child("input"), child("away")];
    for (const item of tabs) {
      publishCodexRestoreNoticeEpoch(item.sessionId, 905);
      confirmPtyExit(item.sessionId, 905);
    }
    const input = source(tabs, { shown: ended(), input: ended(), away: ended() }, {
      activeWorkspaceId: "w", activeSessionId: "s-input", processMetadata: {},
    });
    const rows = await rowsOf(input);
    expect(rows.filter(row => !row.selectable).map(row => [row.tab.id, row.tab.lockReasons]))
      .toEqual([["shown", ["active"]], ["input", ["active"]]]);
    expect([...initialSweepSelection(rows)]).toEqual(["away"]);
    const command = vi.fn();
    const result = await applySweep({ closeDeadTabIds: ["shown", "input"] }, { scan: () => scanTabs(input), command });
    expect(result.skipped).toEqual(["shown", "input"]);
    expect(command).not.toHaveBeenCalled();
  });

  it("put to sleep are listed and closed without a screen to read", async () => {
    const input = () => source([parent, child("asleep")], { parent: ended(), asleep: ended({ dormant: true }) }, {
      processMetadata: { "s-parent": {} as PtyMetadataSnapshot[string] },
      readTail: async (sessionId) => { if (sessionId === "s-asleep") throw new Error("no screen"); return ["❯"]; },
    });
    const rows = await rowsOf(input());
    expect(rows[0]).toMatchObject({ group: "CHILD", kind: "CANDIDATE", tab: { id: "asleep" } });
    const command = vi.fn(async () => undefined);
    const result = await applySweep({ manualCloseCandidateTabIds: ["asleep"] }, { scan: () => scanTabs(input()), command });
    expect(result).toMatchObject({ closed: 1, skipped: [] });
    expect(command).toHaveBeenCalledWith("pane.close_tab", { sessionId: "s-asleep" });
  });

  it("names every tab that could not be closed and still closes the rest", async () => {
    const tabs = [parent, child("one"), child("two"), child("three")];
    const input = source(tabs, { parent: ended(), one: ended(), two: ended(), three: ended() });
    const result = await applySweep({ manualCloseCandidateTabIds: ["one", "two", "three"] }, {
      scan: () => scanTabs(input),
      command: async (_cmd, args) => { if (args.sessionId === "s-two") throw new Error("save failed"); },
    });
    expect(result).toMatchObject({ closed: 2, failed: ["名前 two"] });
  });
});

describe("the grouping scan reads the seat", () => {
  it("takes working, waiting and unread from the seat over the older values", async () => {
    const tabs = [tab("limit"), tab("busy")];
    const attention = (id: string, seat: Seat) => ({
      sessionId: `s-${id}`, sessionEpoch: 1, attentionId: "a", kind: "done" as const, detail: null,
      sessionRevision: 1, uiState: "idle" as const, stateSince: 1, occurrenceOrder: 1, seat,
    });
    const scan = await scanGroupingContext({
      workspaces: [workspace(tabs)],
      metadata: {},
      processMetadata: {},
      processMetadataAvailable: false,
      lastOutputBySession: {},
      readTail: async () => [],
      now: NOW,
      skipLivenessFilter: true,
      attentionBySession: { "s-limit": attention("limit", sampleSeat("limit")), "s-busy": attention("busy", sampleSeat("background")) },
    });
    expect(scan.tabs.map((item) => [item.attention?.working, item.attention?.waiting])).toEqual([
      [false, "rate_limited"], [true, null],
    ]);
  });
});

function dependencies(input: () => SweepScanSource, over: Partial<AutoSweepDependencies> = {}): AutoSweepDependencies {
  return {
    settings: () => ({ aiEnabled: true, aiProvider: "codex" }),
    scanTabs: () => scanTabs(input()),
    invokeJudge: vi.fn(async () => "[]"),
    applySweep: vi.fn(async () => ({ closed: 0, renamed: 0, skipped: [], errors: [] })),
    pushToast: vi.fn(),
    restoreClosedTabs: vi.fn(),
    abortJudge: vi.fn(),
    openDetails: vi.fn(),
    requestId: () => "request",
    confirmSweep: vi.fn(async (review) => sweepReviewTargetIds(review.plan)),
    ...over,
  };
}

describe("the sweep button with finished children", () => {
  const kids = Array.from({ length: 15 }, (_, index) => child(`kid${index}`));
  const others = Array.from({ length: 29 }, (_, index) => tab(`other${index}`));
  const all = [parent, ...others, ...kids];
  const seats = Object.fromEntries(all.map((item) => [item.id, ended()]));
  const input = () => source(all, seats);
  const kidIds = kids.map((item) => item.id);

  it("shows the fifteen children in under three seconds even when all 45 screen reads take time", async () => {
    vi.useFakeTimers();
    try {
      const deps = dependencies(() => ({
        ...input(),
        readTail: () => new Promise<string[]>((resolve) => setTimeout(() => resolve(["❯"]), 200)),
      }), {
        invokeJudge: vi.fn(() => new Promise<string>(() => {})),
        confirmSweep: vi.fn(async () => null),
      });
      const run = createAutoSweepRunner(deps).run();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(deps.confirmSweep).toHaveBeenCalledTimes(1);
      expect(sweepReviewTargetIds(vi.mocked(deps.confirmSweep).mock.calls[0][0].plan)).toEqual(kidIds);
      await run;
      expect(deps.applySweep).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists them before the judge answers and closes nothing until confirmed", async () => {
    let approve!: (ids: string[] | null) => void;
    const deps = dependencies(input, {
      invokeJudge: vi.fn(() => new Promise<string>(() => {})),
      confirmSweep: vi.fn(() => new Promise<readonly string[] | null>((resolve) => { approve = resolve; })),
    });
    const run = createAutoSweepRunner(deps).run();
    await vi.waitFor(() => expect(deps.confirmSweep).toHaveBeenCalledTimes(1));
    const review = vi.mocked(deps.confirmSweep).mock.calls[0][0];
    expect(sweepReviewTargetIds(review.plan)).toEqual(kidIds);
    expect(deps.applySweep).not.toHaveBeenCalled();
    approve(kidIds);
    await run;
    expect(deps.applySweep).toHaveBeenCalledWith({
      closeDeadTabIds: [], manualCloseCandidateTabIds: kidIds, closeCandidateTabIds: [], verdicts: [], listed: expect.any(Array),
    });
    expect(deps.abortJudge).toHaveBeenCalledWith("request");
  });

  it("adds the judge's ticks to the open list when they arrive", async () => {
    const verdicts = [parent, ...others].map((item) => ({ id: item.id, verdict: item.id === "other0" ? "done_waiting" : "unknown" }));
    const deps = dependencies(input, {
      invokeJudge: vi.fn(async () => JSON.stringify(verdicts)),
      confirmSweep: vi.fn(async (review) => {
        const late = await review.later!;
        return [...sweepReviewTargetIds(review.plan), ...late.tickIds];
      }),
    });
    await createAutoSweepRunner(deps).run();
    expect(deps.applySweep).toHaveBeenCalledWith(expect.objectContaining({
      manualCloseCandidateTabIds: kidIds, closeCandidateTabIds: ["other0"],
    }));
    expect(deps.abortJudge).not.toHaveBeenCalled();
    expect(vi.mocked(deps.invokeJudge).mock.calls[0][0]).not.toContain("kid0");
  });

  it("keeps them listed when the judge fails", async () => {
    let failure: string | undefined;
    const deps = dependencies(input, {
      invokeJudge: vi.fn(async () => { throw { code: "timeout" }; }),
      confirmSweep: vi.fn(async (review) => {
        failure = (await review.later!).failure;
        return sweepReviewTargetIds(review.plan);
      }),
    });
    await createAutoSweepRunner(deps).run();
    expect(failure).toContain("時間切れ");
    expect(deps.applySweep).toHaveBeenCalledWith(expect.objectContaining({ manualCloseCandidateTabIds: kidIds }));
  });

  it.each([true, false])("asks before closing them at once, with AI on: %s", async (aiEnabled) => {
    const deps = dependencies(input, {
      settings: () => ({ aiEnabled, aiProvider: "codex", autoSweepCloseWithoutConfirmation: true }),
      confirmSweep: vi.fn(async () => null),
    });
    expect(await createAutoSweepRunner(deps).run()).toMatchObject({ cancelled: true });
    expect(deps.confirmSweep).toHaveBeenCalledTimes(1);
    expect(deps.applySweep).not.toHaveBeenCalled();
  });

  it.each(["sent", "unknown"] as const)("does not auto-close a child outside the finished group with input %s", async (answer) => {
    publishCodexRestoreNoticeEpoch("s-exited", 904);
    confirmPtyExit("s-exited", 904);
    const quiet = child("quiet", { delegatedByTabId: undefined, delegatedByAgentSessionId: undefined, origin: { kind: "agent" } });
    const exited = child("exited", { delegatedByTabId: undefined });
    const input = () => source([quiet, exited], { quiet: sampleSeat("idle") }, {
      processMetadata: { "s-quiet": {} as PtyMetadataSnapshot[string] },
      humanSent: () => answer,
    });
    const rows = await rowsOf(input());
    expect(rows.map((row) => row.group)).toEqual(["DEAD", "CANDIDATE"]);
    const reason = answer === "sent" ? "自分で入力した会話" : "自分で入力したか分からない会話";
    expect(rows.map((row) => sweepHoldNotes(row.tab))).toEqual([[reason], [reason]]);
    const verdicts = [{ id: "quiet", verdict: "done_waiting" as const }];
    expect([...applyVerdictSelection(initialSweepSelection(rows), rows, verdicts)]).toEqual([]);
    for (const aiEnabled of [true, false]) {
      const deps = dependencies(input, {
        settings: () => ({ aiEnabled, aiProvider: "codex", autoSweepCloseWithoutConfirmation: true }),
        invokeJudge: vi.fn(async () => JSON.stringify(verdicts)),
      });
      await createAutoSweepRunner(deps).run();
      expect(deps.applySweep).not.toHaveBeenCalled();
    }
  });

  it("asks before closing a tab whose conversation would be lost", async () => {
    publishCodexRestoreNoticeEpoch("s-lost", 903);
    confirmPtyExit("s-lost", 903);
    const lost = tab("lost", { agentSessionId: undefined });
    const deps = dependencies(() => source([lost], {}, { processMetadata: {} }), {
      settings: () => ({ aiEnabled: false, aiProvider: "codex", autoSweepCloseWithoutConfirmation: true }),
      confirmSweep: vi.fn(async () => null),
    });
    await createAutoSweepRunner(deps).run();
    const review = vi.mocked(deps.confirmSweep).mock.calls[0][0];
    expect(review.offeredIds).toEqual(["lost"]);
    expect(sweepReviewTargetIds(review.plan)).toEqual([]);
    expect(deps.applySweep).not.toHaveBeenCalled();
  });

  it.each([false, true])("shows the list for a restored agy mark alone, with AI on: %s", async (aiEnabled) => {
    const saved = tab("saved-agy", { agentId: "shell-starter", agentKind: undefined, agentSessionId: undefined, lastProcess: "agy" });
    const deps = dependencies(() => source([saved], {}, { processMetadata: {} }), {
      settings: () => ({ aiEnabled, aiProvider: "codex", autoSweepCloseWithoutConfirmation: true }),
      confirmSweep: vi.fn(async () => null),
    });
    await createAutoSweepRunner(deps).run();
    expect(deps.confirmSweep).toHaveBeenCalledOnce();
    expect(deps.applySweep).not.toHaveBeenCalled();
  });

  it("says which tabs could not be closed", async () => {
    const deps = dependencies(input, {
      settings: () => ({ aiEnabled: false, aiProvider: "codex" }),
      applySweep: vi.fn(async () => ({ closed: 14, renamed: 0, skipped: [], errors: ["x"], failed: ["名前 kid3"] })),
    });
    await createAutoSweepRunner(deps).run();
    expect(deps.pushToast).toHaveBeenCalledWith(
      expect.stringMatching(/14件.*閉じられなかったタブ: 名前 kid3/), "info", expect.any(Array), undefined, "failure",
    );
  });
});
