import { describe, expect, it } from "vitest";
import {
  buildDashboardCards, cardWords, resolveDisplayState, needsHumanCards, matchesDashboardStateFilter,
  partitionDashboardCards, type DashboardCardModel,
} from "../../src/components/dashboard/dashboardModel";
import { groupCardsByAttentionSection } from "../../src/components/dashboard/dashboardAttentionOrder";
import { buildAttentionFactCards } from "../../src/components/dashboard/attentionModel";
import { dashboardActivity, dashboardBackgroundWork } from "../../src/components/dashboard/dashboardActivity";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { displayStateColor } from "../../src/components/dashboard/DashboardCardRow";
import { buildMinimapModel, minimapWorkspaceStrip } from "../../src/components/dashboard/minimapModel";
import { resolveComposerRoute } from "../../src/components/dashboard/interventionRouting";
import type { Seat, SeatKind } from "../../src/lib/seat";
import { sampleSeat } from "../helpers/sampleSeat";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import type { Workspace } from "../../src/types";

const NOW = 1_800_000_000_000;
type Autonomy = NonNullable<LiveSessionBrief["autonomy"]>;
const active: Autonomy = { turnState: "active", openToolCount: 0, armedBackgroundCount: 0 };
const complete: Autonomy = { ...active, turnState: "complete" };
function brief(autonomy: Autonomy): LiveSessionBrief {
  return {
    ptySessionId: "child-session", agentSessionId: "conversation", agentKind: "claude",
    ptyInstanceId: "instance", ptyGeneration: 1, sourceRevision: 1, ptyInputRevision: 1,
    task: "work", latestInstruction: "continue", taskSourceEventIds: [],
    activityKind: "Bash", activityText: "Running tests", activitySourceEventId: "call",
    checkpoint: null, checkpointEvidenceEventIds: [], pendingInputKind: null, pendingPrompt: null,
    pendingOptions: [], promptEventId: null, promptHash: null, eventSeq: 1,
    operationalState: "running", telemetryHealth: "live", lastEventAt: NOW,
    lastSuccessfulReadAt: NOW, updatedAt: NOW, serviceEpoch: "epoch", briefRevision: 1, autonomy,
  };
}
function workspace(): Workspace {
  return { id: "ws", name: "Workspace", gridTemplateId: "1x1", status: "running", createdAt: NOW,
    panes: [{ id: "pane", agentId: "claude", sessionId: "parent-session", activeTabId: "parent",
      tabs: [
        { id: "parent", sessionId: "parent-session", agentId: "claude", type: "terminal", label: "Coordinator" },
        { id: "child", sessionId: "child-session", agentId: "codex", type: "terminal", delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-conversation", delegatedAt: NOW, label: "Worker" },
      ] }] };
}
function input() {
  return { metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {},
    lastLogAtBySession: {}, attentionBySession: {}, seenAttentionByTab: new Map<string, string>(),
    stallsBySession: {}, now: NOW, hasTerminalBuffer: () => true };
}
const working = sampleSeat("working", { turn_active: true });
const review = sampleSeat("ended", { review: true });
function card(autonomy: Autonomy, seat: Seat, overrides: Partial<DashboardCardModel> = {}): DashboardCardModel {
  const ws = workspace(); ws.panes[0].tabs.find(tab => tab.id === "child")!.delegatedByTabId = undefined;
  const built = buildDashboardCards([ws], {
    ...input(), seatBySession: { "child-session": seat }, briefsBySession: { "child-session": brief(autonomy) },
  }).find(item => item.tab.id === "child")!;
  return { ...built, ...overrides };
}
function facts(item: DashboardCardModel, minutes = 45) {
  return buildAttentionFactCards([{ sessionId: item.tab.sessionId, label: item.label, brief: item.brief, noUpdateMinutes: minutes }]);
}

describe("self-driving dashboard acceptance", () => {
  it("T1 keeps an open Claude tool working after 12 quiet minutes and suppresses noUpdate facts", () => {
    const item = card({ ...active, openToolCount: 1 }, working, { noUpdateMinutes: 12 });
    expect(resolveDisplayState(item)).toBe("running");
    expect(facts(item, 12)).toEqual([]);
    expect(facts(item, 45)).toEqual([]);
    expect(dashboardActivity(item)).toBe("Running tests");
  });
  it("T2 keeps a seven-minute model response wait working after the last tool result", () => {
    const item = card(active, working, { noUpdateMinutes: 7 });
    expect(resolveDisplayState(item)).toBe("running");
    expect(dashboardActivity(item)).toBe(dashboardStrings.modelResponseWait);
    expect(dashboardStrings.modelResponseWait).toBe("AI の応答待ち");
  });
  it.each([0, 5, 60])("T3 reviews an unopened reply immediately and after %i minutes", minutes => {
    const item = card(complete, review, { noUpdateMinutes: minutes, attentionCategory: null });
    expect(resolveDisplayState(item)).toBe("done");
    expect(groupCardsByAttentionSection([item]).needsReview).toEqual([item]);
  });
  it.each(["T4 Monitor", "T6 background command", "T8 ScheduleWakeup", "T9 async agent"])("%s stays working with armed background work", () => {
    const item = card({ ...complete, armedBackgroundCount: 1 }, working, { noUpdateMinutes: 45 });
    expect(resolveDisplayState(item)).toBe("running");
    // The legacy count may consist entirely of wakeups.
    expect(dashboardActivity(item)).toBe(dashboardStrings.stateRunning);
    expect(dashboardBackgroundWork(item)).toBeNull();
    expect(dashboardStrings.backgroundWork(1)).toBe("バックグラウンド作業 1件");
    expect(facts(item)).toEqual([]);
  });
  it("T5 resumes a notification turn then reviews its completion", () => {
    expect(resolveDisplayState(card(active, working))).toBe("running");
    expect(resolveDisplayState(card(complete, review))).toBe("done");
  });
  it.each(["T6 killed command", "T7 expired Monitor", "T8 expired wakeup", "T12 restarted process"])("%s is reviewable with no remaining background", () => {
    expect(resolveDisplayState(card(complete, review))).toBe("done");
  });
  it("T10 preserves question and permission priority over self-driving work", () => {
    const item = card({ ...active, armedBackgroundCount: 1 }, sampleSeat("needs_answer"), { operationalState: "needsHuman" });
    expect(resolveDisplayState(item)).toBe("needsHuman");
    expect(resolveComposerRoute({ ...item.brief!, operationalState: "needsHuman" }, true)).toEqual({ kind: "intervention" });
  });
  it("T11 preserves error and rate-limit priority over self-driving work", () => {
    expect(resolveDisplayState(card({ ...active, armedBackgroundCount: 1 }, sampleSeat("error"), { attentionCategory: "error" }))).toBe("error");
  });
  it("T13 keeps a thirty-minute open Codex sleep working", () => {
    const item = card({ ...active, openToolCount: 1 }, working, { noUpdateMinutes: 30, agentKind: "codex" });
    expect(resolveDisplayState(item)).toBe("running");
    expect(facts(item, 30)).toEqual([]);
    expect(resolveComposerRoute(item.brief, true)).toEqual({ kind: "paneSendText" });
  });
  it("T14 shows a completed Codex reply for review", () => {
    expect(resolveDisplayState(card(complete, review, { agentKind: "codex" }))).toBe("done");
  });
  it("T15 keeps a user-interrupted Codex reply out of review", () => {
    const item = card(complete, sampleSeat("ended", { review: false }), { agentKind: "codex", attentionCategory: "done" });
    expect(cardWords(item)?.section).toBe("ended");
    expect(groupCardsByAttentionSection([item]).needsReview).toEqual([]);
  });
  it.each([
    { humanSent: false, seat: sampleSeat("ended", { child: true, unread: true, review: false }), section: "ended", label: "返答終了", state: "acknowledged" },
    { humanSent: true, seat: sampleSeat("ended", { child: false, unread: true, review: true }), section: "review", label: "要確認", state: "done" },
  ])("T16 shows the backend review flag on a child (human sent: $humanSent) despite conflicting legacy signals", ({ seat, section, label, state }) => {
    for (const turn of [complete, active]) {
      const items = buildDashboardCards([workspace()], { ...input(),
        seatBySession: { "child-session": seat },
        briefsBySession: { "child-session": brief(turn) },
        volatileMetadataBySession: { "parent-session": { ptyAlive: true, liveAgentKind: "claude", liveAgentSessionId: "parent-conversation" } },
      });
      const item = items.find(item => item.tab.id === "child")!;
      expect(item.seat).toEqual(seat);
      expect(resolveDisplayState(item)).toBe(state);
      expect(cardWords(item)).toMatchObject({ section, label });
      expect(groupCardsByAttentionSection([item]).needsReview).toEqual(section === "review" ? [item] : []);
      expect(needsHumanCards([item])).toEqual([]);
    }
  });
  it.each([{ ptyAlive: false, liveAgentKind: "claude" }, { ptyAlive: true, liveAgentKind: null }])("T17 keeps the child out of review while the parent tab is present but its process died: %j", parent => {
    const items = buildDashboardCards([workspace()], { ...input(),
      seatBySession: { "child-session": sampleSeat("ended", { child: true, review: false, unread: true }) },
      briefsBySession: { "child-session": brief(complete) }, volatileMetadataBySession: { "parent-session": parent },
    });
    expect(cardWords(items.find(item => item.tab.id === "child")!)?.section).toBe("ended");
  });
  it("T17 reviews a worker after its parent pane closes", () => {
    const ws = workspace(); ws.panes[0].tabs = ws.panes[0].tabs.filter(tab => tab.id === "child");
    const item = buildDashboardCards([ws], { ...input(), seatBySession: { "child-session": review }, briefsBySession: { "child-session": brief(complete) },
    })[0];
    expect(resolveDisplayState(item)).toBe("done");
  });
  it("T18 keeps questions and errors urgent on delegated seats", () => {
    const parent = { tabId: "parent", label: "Coordinator", alive: true };
    expect(resolveDisplayState(card(complete, sampleSeat("needs_answer"), { delegationParent: parent, operationalState: "needsHuman" }))).toBe("needsHuman");
    expect(resolveDisplayState(card(complete, sampleSeat("error"), { delegationParent: parent, attentionCategory: "error" }))).toBe("error");
  });
  it("T21 retains queued input and process-exit priority", () => {
    expect(resolveDisplayState(card(active, working, { stall: { sessionId: "child-session", reason: "queued_input", since: NOW } }))).toBe("running");
    expect(resolveDisplayState(card(active, sampleSeat("stopped"), { stall: { sessionId: "child-session", reason: "pty_dead", since: NOW } }))).toBe("stopped");
    expect(resolveDisplayState(card(active, sampleSeat("stopped"), { telemetryHealth: "ended" }))).toBe("stopped");
  });
  it("T22 aligns four section counts, minimap colors, next-attention navigation and filters", () => {
    const states = [
      card(active, working, { tab: { ...card(active, working).tab, id: "working" } }),
      card(complete, review, { tab: { ...card(complete, review).tab, id: "review" } }),
      card(active, sampleSeat("needs_answer"), { operationalState: "needsHuman", tab: { ...card(active, working).tab, id: "answer" } }),
      card({ ...complete, turnState: "idle" }, sampleSeat("idle"), { tab: { ...card(complete, review).tab, id: "other", delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-conversation" } }),
    ];
    const sections = groupCardsByAttentionSection(states);
    expect(Object.values(sections).map(items => items.length)).toEqual([1, 1, 1, 1]);
    expect(needsHumanCards(states).map(item => item.tab.id)).toEqual(["answer"]);
    for (const item of states) {
      expect(matchesDashboardStateFilter(item, "needsHuman")).toBe(item.tab.id === "answer");
    }
    const partition = partitionDashboardCards(states);
    expect(new Set([...partition.needsHuman, ...partition.active, ...partition.deferred]).size).toBe(4);
    expect(displayStateColor(resolveDisplayState(states[0]))).toBe("var(--status-working)");
    expect(displayStateColor(resolveDisplayState(states[1]))).toBe("var(--status-done)");
    const ws = workspace(); ws.panes[0].tabs = states.map(item => item.tab);
    const map = new Map(states.map(item => [item.tab.id, resolveDisplayState(item)]));
    expect(minimapWorkspaceStrip(buildMinimapModel(ws), map).ticks.map(item => item.activity)).toEqual(["working", "idle", "waiting", "idle"]);
  });
  it("keeps unknown transcript state out of review and preserves unlinked no-output facts", () => {
    const item = card({ ...active, turnState: "unknown" }, sampleSeat("idle"), { noUpdateMinutes: 90 });
    expect(resolveDisplayState(item)).toBe("idle");
    expect(dashboardActivity(item)).toBeNull();
    expect(facts(item, 90)).toEqual([]);
    const fallback = card(active, working, { telemetryHealth: "unlinked", brief: { ...brief(active), telemetryHealth: "unlinked" }, lastActivityAt: NOW - 45 * 60_000, group: "idle" });
    expect(resolveDisplayState(fallback)).toBe("running");
    expect(facts(fallback)).toHaveLength(1);
  });
  it("keeps never-instructed live transcripts idle and open tools ahead of completion", () => {
    expect(resolveDisplayState(card({ ...complete, turnState: "idle" }, sampleSeat("idle")))).toBe("idle");
    expect(resolveDisplayState(card({ ...complete, openToolCount: 1 }, working))).toBe("running");
  });
});

describe("background work displayed separately from the parent state", () => {
  const work = { count: 4, shown: 3, kinds: [
    { kind: "command" as const, count: 1 }, { kind: "subagent" as const, count: 1 }, { kind: "monitor" as const, count: 1 },
  ] };
  function withSeat(kind: SeatKind, over: Partial<Seat> = {}) {
    return card(active, sampleSeat(kind, { work, ...over }));
  }
  it("shows the number the backend says to show", () => {
    expect(dashboardBackgroundWork(withSeat("working"))).toEqual({ count: 3, kinds: ["command", "agent", "monitor"] });
    expect(dashboardBackgroundWork(withSeat("working", { work: { count: null, shown: null, kinds: [{ kind: "workflow", count: 2 }] } })))
      .toEqual({ count: null, kinds: ["agent"] });
    expect(dashboardBackgroundWork(withSeat("working", { work: { count: 1, shown: 0, kinds: [{ kind: "waiting", count: 1 }] } }))).toBeNull();
    expect(dashboardBackgroundWork(withSeat("working", { work: { count: 0, shown: 0, kinds: [] } }))).toBeNull();
  });
  it.each(["working", "background", "needs_answer", "error"] as const)("keeps the badge while work is left, in %s", kind => {
    expect(dashboardBackgroundWork(withSeat(kind))?.count).toBe(3);
  });
  it("drops the badge once the tab is marked done or asleep, and without a seat", () => {
    expect(dashboardBackgroundWork(withSeat("working", { done_marked: true }))).toBeNull();
    expect(dashboardBackgroundWork(withSeat("working", { dormant: true }))).toBeNull();
    expect(dashboardBackgroundWork({ ...card(active, working), seat: undefined })).toBeNull();
  });
});
