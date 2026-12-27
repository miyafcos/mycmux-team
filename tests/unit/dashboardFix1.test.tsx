import { dashboardText } from "../helpers/dashboardA11y";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import {
  buildDashboardCards, matchesDashboardStateFilter, needsHumanCards, resolveDisplayState,
  partitionDashboardCards, applyDashboardFilters, type DashboardCardModel,
} from "../../src/components/dashboard/dashboardModel";
import { groupCardsByAttentionSection } from "../../src/components/dashboard/dashboardAttentionOrder";
import { buildAttentionFactCards } from "../../src/components/dashboard/attentionModel";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import type { Workspace } from "../../src/types";
import notificationCases from "../fixtures/livebrief_autonomy/notification-delivery-cases.json";
import { sampleSeat } from "../helpers/sampleSeat";
import { expectRecordingSeats } from "../helpers/evidenceSeat";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const NOW = 1_800_000_000_000;
function brief(overrides: Partial<LiveSessionBrief> = {}): LiveSessionBrief {
  return { ptySessionId: "s", agentSessionId: "conversation", agentKind: "claude", ptyInstanceId: "instance",
    ptyGeneration: 1, sourceRevision: 1, ptyInputRevision: 1, task: null, latestInstruction: null, taskSourceEventIds: [],
    activityKind: null, activityText: "work", activitySourceEventId: null, checkpoint: null, checkpointEvidenceEventIds: [],
    pendingInputKind: null, pendingPrompt: null, pendingOptions: [], promptEventId: null, promptHash: null, eventSeq: 1,
    operationalState: "running", telemetryHealth: "live", lastEventAt: NOW, lastSuccessfulReadAt: NOW, updatedAt: NOW,
    serviceEpoch: "epoch", briefRevision: 1,
    autonomy: { turnState: "complete", openToolCount: 0, armedBackgroundCount: 0, backgroundState: "known",
      pendingNotificationCount: 0, turnStartedAt: NOW - 10_000 }, ...overrides };
}
function workspace(): Workspace {
  return { id: "ws", name: "Workspace", gridTemplateId: "1x1", status: "running", createdAt: NOW,
    panes: [{ id: "pane", sessionId: "s", agentId: "claude", activeTabId: "tab",
      tabs: [{ id: "tab", sessionId: "s", agentId: "claude", type: "terminal", label: "Worker" }] }] };
}
function input() {
  return { metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {}, lastLogAtBySession: {},
    attentionBySession: {}, seenAttentionByTab: new Map<string, string>(),
    stallsBySession: {}, now: NOW, hasTerminalBuffer: () => true };
}
function card(overrides: Partial<DashboardCardModel> = {}): DashboardCardModel {
  const [base] = buildDashboardCards([workspace()], {
    ...input(), seatBySession: { s: sampleSeat("ended", { review: true }) }, briefsBySession: { s: brief() },
  });
  return { ...base, ...overrides };
}
function facts(item: DashboardCardModel) {
  return buildAttentionFactCards([{ sessionId: item.tab.sessionId, label: item.label, brief: item.brief, noUpdateMinutes: 45, now: item.now }]);
}
describe("FIX-1 dashboard reproductions", () => {
  it("F4 an unknown background alone does not override a visible end_turn", () => {
    const item = card({ brief: brief({ autonomy: { ...brief().autonomy!, backgroundState: "unknown" } }) });
    expect(resolveDisplayState(item)).toBe("done"); expect(facts(item)).toEqual([]);
  });
  it("H2 F4 background uncertainty does not delay a known completion", () => {
    const uncertain = brief({ autonomy: { ...brief().autonomy!, backgroundState: "unknown" }, updatedAt: NOW + 24 * 60 * 60_000, lastSuccessfulReadAt: NOW + 24 * 60 * 60_000 });
    const early = card({ brief: uncertain, now: NOW + 29 * 60_000 + 59_000 });
    expect(resolveDisplayState(early)).toBe("done");
    expect(groupCardsByAttentionSection([early]).needsReview).toEqual([early]);
    const ended = card({ brief: uncertain, now: NOW + 30 * 60_000 });
    expect(resolveDisplayState(ended)).toBe("done");
    expect(groupCardsByAttentionSection([ended]).needsReview).toEqual([ended]);
  });
  it("H2 an unknown turn does not establish work or an overdue task", () => {
    const uncertain = brief({ autonomy: { ...brief().autonomy!, turnState: "unknown" } });
    const early = card({ seat: sampleSeat("idle"), brief: uncertain, now: NOW + 29 * 60_000 + 59_000, noUpdateMinutes: 29 });
    expect(resolveDisplayState(early)).toBe("idle");
    expect(facts(early)).toEqual([]);
    const expired = card({ seat: sampleSeat("idle"), brief: uncertain, now: NOW + 30 * 60_000, noUpdateMinutes: 30 });
    const baseline = { ...expired, brief: { ...uncertain, autonomy: undefined } };
    expect(resolveDisplayState(expired)).toBe(resolveDisplayState(baseline));
    expect(resolveDisplayState(expired)).toBe("idle");
    expect(facts(expired)).toEqual(facts(baseline));
    expect(facts(expired)[0].kind).toBe("noUpdate");
  });
  it.each(["openToolCount", "armedBackgroundCount", "pendingNotificationCount"] as const)("H2 handles %s after twenty-four hours without inferring a state", field => {
    const known = brief({ autonomy: { ...brief().autonomy!, turnState: "unknown", backgroundState: "unknown", [field]: 1 } });
    expectRecordingSeats(seat => {
      const item = card({ seat, brief: known, now: NOW + 24 * 60 * 60_000, noUpdateMinutes: 24 * 60 });
      expect(facts(item)).toEqual([]);
      return item;
    });
  });
  it.each(notificationCases)("H4 F6 each recorded delivery leaves the seat in control: $name", scenario => {
    for (const step of scenario.steps) {
      const value = brief({ autonomy: step.expected as NonNullable<LiveSessionBrief["autonomy"]> });
      expectRecordingSeats(seat => card({ seat, brief: value }));
    }
    const final = scenario.steps.at(-1)!;
    // ANSWER-FIX5-1 changes only this anonymous case; the other fixtures
    // retain their original zero-pending / done expectations.
    const ambiguous = scenario.name === "J3 dequeue A before enqueue B then user A and late-ID remove B";
    expect(final.expected.pendingNotificationCount).toBe(ambiguous ? 1 : 0);
    expect(final.display).toBe("done");
  });
  it("F6 queued terminal notification does not reopen a completed turn", () => {
    const item = card({ brief: brief({ autonomy: { ...brief().autonomy!, pendingNotificationCount: 1 } }) });
    expect(resolveDisplayState(item)).toBe("done");
    expect(groupCardsByAttentionSection([item]).needsReview).toEqual([item]); expect(facts(item)).toEqual([]);
  });
  it.each(["ended", "pty_dead", "ptyAlive"] as const)("F12 a %s child with a live parent and done attention is stopped", cause => {
    const health = cause === "ended" ? "ended" : "unlinked";
    const item = card({ seat: sampleSeat("stopped"), telemetryHealth: health, attentionCategory: "done",
      tab: { ...card().tab, delegatedByTabId: "parent" },
      ...(cause === "ptyAlive" ? { volatileMetadata: { ptyAlive: false } } : cause === "pty_dead" ? { stall: { sessionId: "s", reason: "pty_dead", since: NOW } } : {}) });
    expect(resolveDisplayState(item)).toBe("stopped");
    expect(resolveDisplayState({ ...item, attentionCategory: "waiting" })).toBe("stopped");
    expect(resolveDisplayState({ ...item, attentionCategory: "error" })).toBe("stopped");
  });
  it.each(["live", "unlinked"] as const)("F13 %s navigation and urgency filters include only questions and errors", health => {
    const base = card({ telemetryHealth: health });
    const items: DashboardCardModel[] = [
      { ...base, seat: sampleSeat("needs_answer"), tab: { ...base.tab, id: "answer" }, operationalState: "needsHuman", attentionCategory: "waiting" },
      { ...base, seat: sampleSeat("error"), tab: { ...base.tab, id: "error" }, attentionCategory: "error" },
      { ...base, tab: { ...base.tab, id: "done" }, attentionCategory: "done" },
      { ...base, seat: sampleSeat("working", { turn_active: true }), tab: { ...base.tab, id: "noUpdate" }, brief: undefined, noUpdateMinutes: 10, group: "idle", lastActivityAt: NOW - 600_000 },
    ];
    expect(needsHumanCards(items).map(item => item.tab.id)).toEqual(["answer", "error"]);
    expect(partitionDashboardCards(items).needsHuman.map(item => item.tab.id)).toEqual(["answer", "error"]);
    for (const item of items) expect(matchesDashboardStateFilter(item, "needsHuman")).toBe(["answer", "error"].includes(item.tab.id));
    expect(applyDashboardFilters(items, { query: "", workspaceId: null, needsHumanOnly: true, agentKind: null }).map(item => item.tab.id)).toEqual(["answer", "error"]);
    expect(groupCardsByAttentionSection(items).needsReview.map(item => item.tab.id)).toEqual(["error", "done"]);
  });
  it.each(["grok", "claude", "codex"])("F15 %s without autonomy still follows the seat", kind => {
    const legacy = brief({ agentKind: kind, autonomy: undefined });
    const seat = sampleSeat("working", { turn_active: true });
    expect(resolveDisplayState(card({ seat, brief: legacy, noUpdateMinutes: 4 }))).toBe("running");
    const quiet = card({ seat, brief: legacy, noUpdateMinutes: 5 });
    expect(resolveDisplayState(quiet)).toBe("running");
    expect(groupCardsByAttentionSection([quiet]).needsReview).toEqual([]);
    expect(facts(quiet)).toHaveLength(1);
    expect(resolveDisplayState(card({ brief: legacy, operationalState: "idle", attentionCategory: "done", noUpdateMinutes: 0 }))).toBe("done");
    expect(resolveDisplayState(card({ seat, brief: legacy, attentionCategory: "done", noUpdateMinutes: 10 }))).toBe("running");
  });
  it("F15 keeps a quiet legacy Grok turn working, like an observed active turn", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    try {
      const legacy = card({ seat: sampleSeat("working", { turn_active: true }), brief: brief({ agentKind: "grok", autonomy: null }), noUpdateMinutes: 8 });
      await act(async () => root.render(<DashboardCardRow card={legacy} selected={false} open={false} now={NOW}
        hideWorkspaceBadge={false} onSelect={() => {}} onJump={() => {}} />));
      expect(dashboardText(container)).toContain("作業中");
      const active = card({ seat: sampleSeat("working", { turn_active: true }), brief: brief({ autonomy: { ...brief().autonomy!, turnState: "active" } }), noUpdateMinutes: 45 });
      await act(async () => root.render(<DashboardCardRow card={active} selected={false} open={false} now={NOW}
        hideWorkspaceBadge={false} onSelect={() => {}} onJump={() => {}} />));
      expect(dashboardText(container)).toContain("作業中"); expect(dashboardText(container)).not.toContain("要確認");
    } finally { await act(async () => root.unmount()); container.remove(); }
  });
});
