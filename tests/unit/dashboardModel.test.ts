import { peerIndex } from "./fixtures/peerWindowTabs";
import { describe, expect, it } from "vitest";

import {
  applyDashboardFilters,
  buildDashboardCards,
  cardWords,
  groupDashboardCard,
  matchesDashboardStateFilter,
  needsHumanCards,
  orderDashboardCards,
  partitionDashboardCards,
  resolveDisplayState,
  type DashboardCardModel,
} from "../../src/components/dashboard/dashboardModel";
import { groupCardsByAttentionSection } from "../../src/components/dashboard/dashboardAttentionOrder";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import type { Workspace } from "../../src/types";
import { sampleSeat } from "../helpers/sampleSeat";
import { dashboardSeatCases } from "../helpers/scenarioJudgement";

const now = 1_000_000;

function workspace(): Workspace {
  return {
    id: "ws-1",
    name: "Workspace A",
    gridTemplateId: "single",
    status: "active",
    createdAt: now,
    panes: [{
      id: "pane-1",
      sessionId: "s-1",
      activeTabId: "tab-1",
      tabs: [{ id: "tab-1", sessionId: "s-1", agentId: "claude", label: "Alpha", type: "terminal" }],
    }],
  } as Workspace;
}

function brief(overrides: Partial<LiveSessionBrief> = {}): LiveSessionBrief {
  return {
    ptySessionId: "s-1",
    agentSessionId: "a-1",
    agentKind: "claude",
    ptyInstanceId: "pty-1",
    ptyGeneration: 1,
    sourceRevision: 1,
    ptyInputRevision: 1,
    task: "目的",
    latestInstruction: "テストを通して",
    taskSourceEventIds: [],
    activityKind: null,
    activityText: "実行中",
    activitySourceEventId: null,
    checkpoint: "確認済み",
    checkpointEvidenceEventIds: [],
    pendingInputKind: null,
    pendingPrompt: null,
    pendingOptions: [],
    promptEventId: null,
    promptHash: null,
    eventSeq: 1,
    operationalState: "running",
    telemetryHealth: "live",
    lastEventAt: now,
    lastSuccessfulReadAt: now,
    updatedAt: now,
    serviceEpoch: "epoch",
    briefRevision: 1,
    ...overrides,
  };
}

function cards(input: Partial<Parameters<typeof buildDashboardCards>[1]> = {}) {
  return buildDashboardCards([workspace()], {
    metadataBySession: {},
    volatileMetadataBySession: {},
    lastLogBySession: {},
    lastLogAtBySession: {},
    attentionBySession: {},
    seenAttentionByTab: new Map(),
    stallsBySession: {},
    now,
    hasTerminalBuffer: () => true,
    ...input,
  });
}

function card(overrides: Partial<DashboardCardModel>): DashboardCardModel {
  return {
    ...cards()[0],
    group: "idle",
    status: "idle",
    lastActivityAt: 0,
    noUpdateMinutes: null,
    ...overrides,
  };
}

it("ends a CLI of another window only when both observations see no agent", () => {
  const seen = (local: string | null) => cards({
    peerWindowTabs: peerIndex().map(window => ({ ...window, workspaces: window.workspaces.map(entry => ({ ...entry,
      panes: entry.panes.map(pane => ({ ...pane, tabs: pane.tabs.map(tab => ({ ...tab, live_agent_kind: null })) })) })) })),
    volatileMetadataBySession: { "peer-session": { liveAgentKind: local, liveAgentSeen: true } },
  }).find(card => card.tab.sessionId === "peer-session")!.volatileMetadata!.liveAgentSeen;
  expect(seen("codex")).toBeUndefined();
  expect(seen(null)).toBe(true);
});

/** tab.id が同じだと並び替えの Map が潰れるので、テスト用に別 id を振る。 */
function distinct(overrides: Partial<DashboardCardModel>, id: string): DashboardCardModel {
  const base = card(overrides);
  return { ...base, tab: { ...base.tab, id } };
}

describe("dashboard model", () => {
  it("uses the required exclusive group order", () => {
    expect(groupDashboardCard("waiting", undefined, 0, now)).toBe("waiting");
    expect(groupDashboardCard("error", undefined, 0, now)).toBe("waiting");
    expect(groupDashboardCard("done", { sessionId: "s", reason: "no_output", since: 0 }, 0, now)).toBe("stalled");
    expect(groupDashboardCard("done", undefined, 0, now)).toBe("done");
    expect(groupDashboardCard(null, undefined, now - 1, now)).toBe("working");
    expect(groupDashboardCard(null, undefined, now - 300_001, now)).toBe("idle");
  });

  it("builds card status and unobserved state", () => {
    const [built] = cards({
      metadataBySession: { "s-1": { cwd: "C:/repo", agentKind: "codex" } },
      volatileMetadataBySession: { "s-1": { liveAgentKind: "codex", ptyAlive: true } },
      lastLogBySession: { "s-1": "ready" },
      lastLogAtBySession: { "s-1": now - 1 },
      hasTerminalBuffer: () => false,
    });
    expect(built.group).toBe("working");
    expect(built.status).toBe("unobserved");
    expect(built.agentKind).toBe("codex");
    expect(built.label).toBe("Alpha");
  });

  it("carries the livebrief fields onto the card", () => {
    const [built] = cards({
      briefsBySession: { "s-1": brief({ operationalState: "needsHuman" }) },
      lastLogAtBySession: { "s-1": now - 60_000 },
    });
    expect(built.telemetryHealth).toBe("live");
    expect(built.operationalState).toBe("needsHuman");
    expect(built.task).toBe("目的");
    expect(built.activityText).toBe("実行中");
    expect(built.checkpoint).toBe("確認済み");
    expect(built.latestInstruction).toBe("テストを通して");
    expect(built.neverStarted).toBe(false);
    expect(built.noUpdateMinutes).toBe(0);
  });

  it("copies livebrief telemetry onto the card", () => {
    const telemetry = {
      model: { name: "opus-5", effort: "high" },
      context: { pct: 34, tokens: 68_000 },
      cost: { usd: 1.23, source: "computed" as const },
      turns: { count: 4, compacts: 1 },
    };
    const [built] = cards({
      briefsBySession: { "s-1": brief({ telemetry }) },
    });
    expect(built.telemetry).toEqual(telemetry);
    expect(cards({ briefsBySession: { "s-1": brief({ telemetry: null }) } })[0].telemetry).toBeNull();
  });

  it("marks a tab that has no brief, no buffer and no activity as never started", () => {
    const [built] = cards({ hasTerminalBuffer: () => false });
    expect(built.neverStarted).toBe(true);
    expect(built.latestInstruction).toBeNull();
    // 端末バッファが無いだけの稼働中ペインは未起動ではない。
    expect(cards({ hasTerminalBuffer: () => false, lastLogAtBySession: { "s-1": now - 1 } })[0].neverStarted).toBe(false);
    // brief があるなら未起動ではない。
    expect(cards({ hasTerminalBuffer: () => false, briefsBySession: { "s-1": brief() } })[0].neverStarted).toBe(false);
  });

  it("never calls a never-started tab stale or running", () => {
    const [built] = cards({ hasTerminalBuffer: () => false });
    expect(resolveDisplayState(built)).toBe("idle");
    // stall / group が付いていても未起動なら断定しない。
    expect(resolveDisplayState({
      ...built,
      stall: { sessionId: "s-1", reason: "no_output", since: 0 },
      group: "stalled",
    })).toBe("idle");
    expect(resolveDisplayState({ ...built, group: "working" })).toBe("idle");
  });

  it("labels an unknown seat as not started only before the first observation", () => {
    const seatBySession = { "s-1": sampleSeat("unknown") };
    const [unopened] = cards({ hasTerminalBuffer: () => false, seatBySession });
    expect(cardWords(unopened, now)).toMatchObject({ mark: "notStarted", label: "未起動", section: "idle" });
    expect(resolveDisplayState(unopened)).toBe("idle");
    const [observed] = cards({ seatBySession });
    expect(cardWords(observed, now)?.section).toBe("unknown");
    expect(resolveDisplayState(observed)).toBe("unknown");
  });

  it("does not call the state of a document or a Web page unknown", () => {
    const [card] = cards();
    const later = Date.now() + 60_000;
    const shown = (type: (typeof card.tab)["type"]) => ({ ...card, neverStarted: false, seat: undefined, tab: { ...card.tab, type } });
    expect(cardWords(shown("terminal"), later)?.section).toBe("unknown");
    for (const type of ["browser", "web", "online"] as const) {
      expect(cardWords(shown(type), later)?.section).toBe("idle");
      expect(resolveDisplayState(shown(type))).toBe("idle");
    }
  });

  it("shows the backend state even without a terminal observation", () => {
    const unopened = (seat: ReturnType<typeof sampleSeat>) => cards({
      hasTerminalBuffer: () => false,
      seatBySession: { "s-1": seat },
    })[0];
    expect(cardWords(unopened(sampleSeat("unknown", { dormant: true })), now)?.section).toBe("dormant");
    expect(cardWords(unopened(sampleSeat("unknown", { done_marked: true })), now)?.section).toBe("done");
    const waiting = unopened(sampleSeat("unknown", { needs_you: true }));
    expect(cardWords(waiting, now)?.section).toBe("needsAnswer");
    expect(needsHumanCards([waiting])).toEqual([waiting]);
  });

  it("counts a cut before its terminal opens and shows when it stopped", () => {
    const [cut] = cards({
      hasTerminalBuffer: () => false,
      seatBySession: { "s-1": sampleSeat("cut", { since: now - 12 * 60_000 }) },
    });
    expect(cut.neverStarted).toBe(true);
    expect(cardWords(cut, now)).toMatchObject({
      mark: "error", section: "needsAnswer", label: "途中で停止 · 12分前",
    });
    expect(needsHumanCards([cut])).toEqual([cut]);
  });

  it("searches the brief instruction as well", () => {
    const [built] = cards({ briefsBySession: { "s-1": brief({ latestInstruction: "章立ての整理" }) } });
    const filters = { query: "章立て", workspaceId: null, needsHumanOnly: false, agentKind: null };
    expect(applyDashboardFilters([built], filters)).toEqual([built]);
  });

  describe("resolveDisplayState", () => {
    it.each([
      ...dashboardSeatCases.map(([seat, state]) => [seat, state] as const),
      [sampleSeat("background"), "running"],
      [sampleSeat("ended", { review: false }), "acknowledged"],
      [undefined, "unknown"],
    ] as const)("keeps the backend seat %j despite conflicting legacy information", (seat, expected) => {
      const [built] = cards({ seatBySession: { "s-1": seat } });
      expect(resolveDisplayState(built)).toBe(expected);
      expect(resolveDisplayState({
        ...built, telemetryHealth: "live", operationalState: "needsHuman", attentionCategory: "done",
        brief: brief({ autonomy: { turnState: "active", openToolCount: 1, armedBackgroundCount: 0 } }),
        group: "working", noUpdateMinutes: 1,
      })).toBe(expected);
      expect(resolveDisplayState({
        ...built, telemetryHealth: "ended", attentionCategory: "error", group: "stalled",
        stall: { sessionId: "s-1", reason: "pty_dead", since: 0 },
      })).toBe(expected);
    });

    it.each([4, 5, 90])("keeps work and questions separate after %i quiet minutes", noUpdateMinutes => {
      const quiet = card({
        telemetryHealth: "unlinked", operationalState: "running", attentionCategory: "waiting",
        stall: { sessionId: "s-1", reason: "no_output", since: 0 }, noUpdateMinutes,
      });
      expect(resolveDisplayState({ ...quiet, seat: sampleSeat("working", { turn_active: true }) })).toBe("running");
      expect(resolveDisplayState({ ...quiet, seat: sampleSeat("needs_answer") })).toBe("needsHuman");
      expect(resolveDisplayState(quiet)).toBe("unknown");
    });
  });

  it("orders every session into the single needsHuman > error > running > noUpdate > idle > done > acknowledged > stopped list", () => {
    const done = distinct({ seat: sampleSeat("ended", { review: true }), attentionCategory: "done", group: "done" }, "t-done");
    const acknowledged = distinct({ seat: sampleSeat("ended", { done_marked: true }) }, "t-acknowledged");
    const idle = distinct({ seat: sampleSeat("idle"), group: "idle", lastActivityAt: 0 }, "t-idle");
    const noUpdate = distinct({ seat: sampleSeat("working", { turn_active: true }), group: "idle", lastActivityAt: now - 600_000, noUpdateMinutes: 10 }, "t-noupdate");
    const running = distinct({ seat: sampleSeat("working", { turn_active: true }), group: "working", lastActivityAt: now - 1 }, "t-running");
    const error = distinct({ seat: sampleSeat("error"), attentionCategory: "error", group: "waiting" }, "t-error");
    const needsHuman = distinct({ seat: sampleSeat("needs_answer"), attentionCategory: "waiting", group: "waiting" }, "t-needs");
    const stopped = distinct({ seat: sampleSeat("stopped"), telemetryHealth: "ended", attentionCategory: null }, "t-stopped");
    const ordered = orderDashboardCards([stopped, acknowledged, done, idle, noUpdate, running, error, needsHuman], "attention");
    expect(ordered.map((item) => item.tab.id)).toEqual([
      "t-needs", "t-error", "t-running", "t-noupdate", "t-idle", "t-done", "t-acknowledged", "t-stopped",
    ]);
  });

  it("puts the oldest waiting session first inside the needsHuman section", () => {
    const items = [5, 4, 3, 2, 1].map((occurrenceOrder) => distinct({
      seat: sampleSeat("needs_answer"),
      attentionCategory: "waiting",
      group: "waiting",
      attention: { occurrenceOrder } as DashboardCardModel["attention"],
    }, `t-${occurrenceOrder}`));
    expect(needsHumanCards([])).toEqual([]);
    expect(needsHumanCards(items).map((item) => item.attention?.occurrenceOrder)).toEqual([1, 2, 3, 4, 5]);
    // Completed work stays in the review section, outside urgent navigation.
    expect(needsHumanCards([distinct({ seat: sampleSeat("ended", { review: true }), attentionCategory: "done", group: "done" }, "t-done")])).toEqual([]);
  });

  it("keeps each workspace together when sorting by workspace", () => {
    const first = { ...distinct({ seat: sampleSeat("ended", { review: true }), attentionCategory: "done", group: "done" }, "t-a"), workspaceIndex: 0 };
    const second = { ...distinct({ seat: sampleSeat("needs_answer"), attentionCategory: "waiting", group: "waiting" }, "t-b"), workspaceIndex: 1 };
    expect(orderDashboardCards([second, first], "workspace").map((item) => item.tab.id)).toEqual(["t-a", "t-b"]);
    expect(orderDashboardCards([second, first], "attention").map((item) => item.tab.id)).toEqual(["t-b", "t-a"]);
  });

  it("applies every filter as an intersection", () => {
    const selected = card({
      workspaceId: "ws-1",
      workspace: { ...workspace(), name: "Match" },
      seat: sampleSeat("needs_answer"),
      attentionCategory: "waiting",
      group: "waiting",
      agentKind: "codex",
      label: "Needle",
      metadata: { cwd: "C:/needle" },
    });
    const excluded = card({ seat: sampleSeat("needs_answer"), workspaceId: "ws-2", attentionCategory: "waiting", group: "waiting", agentKind: "codex" });
    expect(applyDashboardFilters([selected, excluded], {
      query: "needle",
      workspaceId: "ws-1",
      needsHumanOnly: true,
      agentKind: "codex",
    })).toEqual([selected]);
  });

  it("drops everything but needsHuman and error under the needsHumanOnly filter", () => {
    const waiting = distinct({ seat: sampleSeat("needs_answer"), attentionCategory: "waiting", group: "waiting" }, "t-1");
    const errored = distinct({ seat: sampleSeat("error"), attentionCategory: "error", group: "waiting" }, "t-2");
    const running = distinct({ seat: sampleSeat("working", { turn_active: true }), group: "working", lastActivityAt: now - 1 }, "t-3");
    const filters = { query: "", workspaceId: null, needsHumanOnly: true, agentKind: null };
    expect(applyDashboardFilters([waiting, errored, running], filters).map((item) => item.tab.id))
      .toEqual(["t-1", "t-2"]);
  });

  it("treats the 要対応 count filter as needsHuman plus error", () => {
    const waiting = distinct({ seat: sampleSeat("needs_answer"), attentionCategory: "waiting", group: "waiting" }, "t-waiting");
    const errored = distinct({ seat: sampleSeat("error"), attentionCategory: "error", group: "waiting" }, "t-error");
    const running = distinct({ seat: sampleSeat("working", { turn_active: true }), group: "working", lastActivityAt: now - 1 }, "t-running");
    expect(applyDashboardFilters([waiting, errored, running], {
      query: "",
      workspaceId: null,
      needsHumanOnly: false,
      agentKind: null,
      stateFilter: "needsHuman",
    }).map((item) => item.tab.id)).toEqual(["t-waiting", "t-error"]);
    expect(matchesDashboardStateFilter(running, "needsHuman")).toBe(false);
  });

  it("includes manually acknowledged cards in the done filter", () => {
    const acknowledged = distinct({ seat: sampleSeat("ended", { done_marked: true }) }, "t-acknowledged");
    expect(resolveDisplayState(acknowledged)).toBe("acknowledged");
    expect(matchesDashboardStateFilter(acknowledged, "done")).toBe(true);
  });

  it("partitions completed, idle, and never-started cards behind the disclosure", () => {
    const waiting = distinct({ seat: sampleSeat("needs_answer"), attentionCategory: "waiting", group: "waiting" }, "t-waiting");
    const running = distinct({ seat: sampleSeat("working", { turn_active: true }), group: "working", lastActivityAt: now - 1 }, "t-running");
    const done = distinct({ seat: sampleSeat("ended", { review: true }), attentionCategory: "done", group: "done" }, "t-done");
    const idle = distinct({ seat: sampleSeat("idle"), group: "idle", lastActivityAt: 0 }, "t-idle");
    const neverStarted = distinct({ neverStarted: true, group: "working", lastActivityAt: now - 1 }, "t-never");
    const result = partitionDashboardCards([waiting, running, done, idle, neverStarted]);
    expect(result.needsHuman.map((item) => item.tab.id)).toEqual(["t-waiting"]);
    expect(result.active.map((item) => item.tab.id)).toEqual(["t-running"]);
    expect(result.deferred.map((item) => item.tab.id)).toEqual(["t-done", "t-idle", "t-never"]);
  });

  it("searches the livebrief summary as well as the terminal fields", () => {
    const withTask = card({ task: "章立ての整理", activityText: null });
    const filters = { query: "章立て", workspaceId: null, needsHumanOnly: false, agentKind: null };
    expect(applyDashboardFilters([withTask], filters)).toEqual([withTask]);
  });
});
