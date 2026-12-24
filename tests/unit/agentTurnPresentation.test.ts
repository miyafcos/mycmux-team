import { describe, expect, it } from "vitest";
import { presentSessionState } from "../../src/lib/sessionStatePresentation";
import { readSessionStatusSignals } from "../../src/lib/sessionStatusSignals";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import type { SessionAttention } from "../../src/stores/sessionAttentionStore";
import { matchesDashboardStateFilter, needsDashboardAttention, needsHumanCards, resolveDisplayState, type DashboardCardModel } from "../../src/components/dashboard/dashboardModel";

const now = 9_000_000;
const identity = { sessionId: "demo-pty", agentKind: "claude", agentSessionId: "demo-session" };
const signals = readSessionStatusSignals({ health: "fresh", activity: "streaming", last_monitor_at: now, last_output_at: now });
const attention: SessionAttention = { kind: "none", uiState: "working", sessionEpoch: 4, stateSince: now - 10_000, sessionId: identity.sessionId,
  detail: null, attentionId: null, sessionRevision: 3, occurrenceOrder: 2 };
const brief = (patch: Partial<NonNullable<LiveSessionBrief["autonomy"]>> = {}) => ({
  ptySessionId: identity.sessionId, agentKind: identity.agentKind, agentSessionId: identity.agentSessionId,
  ptyGeneration: 4, telemetryHealth: "live", lastSuccessfulReadAt: now, operationalState: "running", lastEventAt: now - 500,
  autonomy: { turnState: "unknown", openToolCount: 0, armedBackgroundCount: 0, ...patch },
} as LiveSessionBrief);
const base = { now, signals, attention, identity };

describe("agent activity is based on turns", () => {
  it.each(["claude", "claude-codex", "codex"])("does not advance %s on status redraws alone", agentKind => {
    expect(presentSessionState({ ...base, identity: { ...identity, agentKind } })).toBe("idle");
  });
  it("keeps the process fallback for Grok when no hook is supplied", () => {
    expect(presentSessionState({ ...base, identity: { ...identity, agentKind:"grok" } })).toBe("running");
  });
  it("keeps Grok working on a fresh UI after its initial hook expires", () => {
    const state = { ...base, identity: { ...identity, agentKind: "grok" },
      signals: { ...signals, hookTurnActiveAt: now - 31_000 } };
    expect(presentSessionState(state)).toBe("running");
    expect(presentSessionState({ ...state, signals: { ...state.signals, health: "stale" } })).toBe("unknown");
    expect(presentSessionState({ ...state, identity })).toBe("unknown");
  });
  it("reports an API error instead of working or a successful completion until retry", () => {
    const state = { ...base, brief: brief({ turnState: "error" }), signals: { ...signals, hookTurnActiveAt: now - 1000 } };
    expect(presentSessionState(state)).toBe("error");
    expect(presentSessionState({ ...state, attention: { ...attention, kind: "done" } })).toBe("error");
    expect(presentSessionState({ ...state, dashboardSentAt: now })).toBe("running");
    const card = { tab: identity, brief: state.brief, telemetryHealth: "live" } as DashboardCardModel;
    expect(resolveDisplayState(card)).toBe("error");
  });
  it.each([{ openToolCount: 1 }, { armedBackgroundCount: 1 }])("only lets newer, still live work override done %j", counts => {
    const done = { ...attention, kind: "done" as const, uiState: "done" as const };
    const work = { ...counts, latestWorkStartedAt: done.stateSince + 1 };
    const state = { ...base, attention: done };
    expect(presentSessionState({ ...state, brief: brief(work) })).toBe("running");
    expect(presentSessionState({ ...state, brief: brief({ ...work, latestWorkStartedAt: done.stateSince }) })).toBe("done");
    expect(presentSessionState({ ...state, brief: brief({ ...work, latestWorkStartedAt: done.stateSince - 1 }) })).toBe("done");
    expect(presentSessionState({ ...state, brief: brief(counts) })).toBe("done");
    expect(presentSessionState({ ...state, brief: brief({ latestWorkStartedAt: now }) })).toBe("done");
    expect(presentSessionState({ ...state, brief: { ...brief(work), telemetryHealth: "unavailable" } })).not.toBe("running");
  });
  it("does not turn fresh but unknown events or queued notifications into work", () => {
    expect(presentSessionState({ brief: brief(), now })).toBe("idle");
    expect(presentSessionState({ ...base, brief: brief({ pendingNotificationCount: 1 }) })).toBe("idle");
    expect(presentSessionState({ ...base, brief: brief({ turnState: "complete" }) })).toBe("done");
    expect(presentSessionState({ ...base, brief: brief({ turnState: "idle" }) })).toBe("idle");
  });
  it.each([{ turnState: "active" as const }, { openToolCount: 1 }, { armedBackgroundCount: 1 }])("does not expire silent work %j", proof => {
    expect(presentSessionState({ ...base, attention: { ...attention, uiState: "idle" }, brief: { ...brief(proof), lastEventAt: 1 } })).toBe("running");
  });
  it("reads explicit hook activity through quiet output and honors later completion", () => {
    const hook = readSessionStatusSignals({ health: "fresh", last_monitor_at: now, hook_turn_active_at: now - 2000 });
    const state = { ...base, attention: { ...attention, uiState: "idle" as const }, signals: hook };
    expect(presentSessionState(state)).toBe("running");
    expect(presentSessionState({ ...state, brief: brief({ turnState: "complete" }) })).toBe("done");
  });
  it("covers a new dashboard send until evidence catches up, not forever", () => {
    const sent = { ...base, dashboardSentAt: now - 100, brief: brief({ turnState: "complete" }) };
    expect(presentSessionState(sent)).toBe("running");
    expect(presentSessionState({ ...sent, dashboardSentAt: now - 60_000 })).toBe("done");
  });
  it.each(["input", "approval", "error", "rate_limited", "done"] as const)("preserves %s", kind => {
    expect(presentSessionState({ ...base, attention: { ...attention, kind }, brief: brief({ turnState: "active" }) }))
      .toBe(kind === "done" ? "done" : kind === "input" || kind === "approval" ? "needsHuman" : "error");
  });
  it("keeps non-agent terminals working on monitor evidence", () => {
    expect(presentSessionState({ now, attention, signals })).toBe("running");
  });
  it("does not attribute activity from a different conversation", () => {
    expect(presentSessionState({ ...base, brief: { ...brief({ turnState: "active" }), agentSessionId: "other" } })).not.toBe("running");
  });
  it("uses the same rule in the dashboard with or without the canonical feed", () => {
    const card = { now, tab: { sessionId: identity.sessionId, agentKind: "claude" }, agentKind: "claude", lastActivityAt: now,
      group: "working", brief: brief(), operationalState: "running", telemetryHealth: "live" } as DashboardCardModel;
    expect(resolveDisplayState(card)).toBe("idle");
    expect(resolveDisplayState({ ...card, attention, statusSignals: signals })).toBe("idle");
    expect(resolveDisplayState({ ...card, brief: undefined, telemetryHealth: "unlinked" })).toBe("idle");
  });
});

describe("read failure with a current attention request", () => {
  const failed = { ...brief(), telemetryHealth: "ended", telemetryDetail: "readFailed" };
  const sample = { identity, now, brief: failed, signals,
    attention: { ...attention, kind: "input" as const, stateSince: now - 100 } };
  const card = { tab: { sessionId: identity.sessionId, agentKind: "claude", agentSessionId: identity.agentSessionId },
    brief: failed, telemetryHealth: "ended", agentKind: "claude", statusSignals: signals, attention: sample.attention, now } as DashboardCardModel;
  it.each(["input", "approval"] as const)("keeps fresh %s in the list, filter and next-action targets", kind => {
    const request = { ...sample.attention, kind };
    const item = { ...card, attention: request };
    expect(presentSessionState({ ...sample, attention: request })).toBe("needsHuman");
    expect(resolveDisplayState(item)).toBe("needsHuman");
    expect(needsDashboardAttention(item)).toBe(true);
    expect(matchesDashboardStateFilter(item, "needsHuman")).toBe(true);
    expect(needsHumanCards([item])).toEqual([item]);
  });
  it.each(["lastMonitorAt", "lastEvidenceAt"] as const)("keeps a ten-minute-old request visible with fresh %s", clock => {
    const request = { ...sample.attention, stateSince: now - 10 * 60_000 };
    const updated = { ...signals, lastMonitorAt: null, lastEvidenceAt: null, [clock]: now - 30_000 };
    expect(presentSessionState({ ...sample, attention: request, signals: updated })).toBe("needsHuman");
    expect(needsDashboardAttention({ ...card, attention: request, statusSignals: updated })).toBe(true);
  });
  it.each(["input", "approval"] as const)("keeps an unchanged agent %s through ten minutes without monitor events", kind => {
    const since = now - 10 * 60_000;
    const request = { ...sample.attention, kind, stateSince: since };
    const quiet = { ...signals, lastMonitorAt: since, lastEvidenceAt: since };
    const item = { ...card, attention: request, statusSignals: quiet };
    expect(presentSessionState({ ...sample, attention: request, signals: quiet, ptyAlive: true })).toBe("needsHuman");
    expect(resolveDisplayState(item)).toBe("needsHuman");
    expect(needsDashboardAttention(item)).toBe(true);
    expect(matchesDashboardStateFilter(item, "needsHuman")).toBe(true);
    expect(needsHumanCards([item])).toEqual([item]);
  });
  it.each(["input", "approval"] as const)("drops %s after the monitor returns to the shell without an end hook", kind => {
    const pending = { ...sample.attention, kind, uiState: "waiting" as const, stateSince: now - 120_000 };
    const shell = readSessionStatusSignals({ activity: "idle", health: "fresh",
      last_monitor_at: now, last_evidence_at: now, last_output_at: now - 1_000 });
    const item = { ...card, attention: pending, statusSignals: shell };
    expect(presentSessionState({ ...sample, ptyAlive: true, attention: pending, signals: shell })).toBe("unknown");
    expect(resolveDisplayState(item)).toBe("unknown");
    expect(needsHumanCards([item])).toEqual([]);
    expect(matchesDashboardStateFilter(item, "needsHuman")).toBe(false);
  });
  it("preserves a silent foreground agent despite an old monitor timestamp", () => {
    const since = now - 600_000;
    const silent = readSessionStatusSignals({ activity: "running_silent", health: "fresh",
      last_monitor_at: since, last_evidence_at: since, last_output_at: since - 60_000 });
    expect(presentSessionState({ ...sample, ptyAlive: true, signals: silent,
      attention: { ...sample.attention, stateSince: since, uiState: "waiting" } })).toBe("needsHuman");
  });
  it("keeps an agent request that arrived after the last idle observation", () => {
    const earlierIdle = readSessionStatusSignals({ activity: "idle", health: "fresh",
      last_monitor_at: now - 1_000, last_evidence_at: sample.attention.stateSince });
    expect(presentSessionState({ ...sample, ptyAlive: true, signals: earlierIdle })).toBe("needsHuman");
  });
  it("drops a cached request when periodic process observations stop despite fresh status", () => {
    const since = now - 600_000;
    const item = { ...card,
      attention: { ...sample.attention, stateSince: since },
      statusSignals: { ...signals, lastOutputAt: since, lastEvidenceAt: since, lastMonitorAt: since },
      volatileMetadata: { ptyAlive: true, liveAgentObservationKnown: true, liveAgentKind: "claude",
        liveAgentObservedAt: now - 120_000 },
    };
    expect(resolveDisplayState(item)).toBe("unknown");
    expect(needsHumanCards([item])).toEqual([]);
    const running = { ...item, volatileMetadata: { ...item.volatileMetadata, liveAgentObservedAt: now - 40_000 } };
    expect(resolveDisplayState(running)).toBe("needsHuman");
    expect(needsHumanCards([running])).toEqual([running]);
  });
  it("keeps a newer question when only the previous process observation is old", () => {
    const item = { ...card,
      volatileMetadata: { ptyAlive: true, liveAgentObservationKnown: true, liveAgentKind: "claude",
        liveAgentObservedAt: now - 600_000 },
    };
    expect(resolveDisplayState(item)).toBe("needsHuman");
  });
  it("still requires recent evidence for a non-agent terminal", () => {
    const old = { ...signals, lastMonitorAt: now - 30_001, lastEvidenceAt: now - 60_000 };
    expect(presentSessionState({ ...sample, signals: old, identity: { ...identity, agentKind: "none" },
      brief: { ...failed, agentKind: "none" } })).toBe("unknown");
  });
  it("does not revive a request from a stale monitor or override a real stop", () => {
    expect(presentSessionState({ ...sample, ptyAlive: false })).toBe("unknown");
    expect(presentSessionState({ ...sample, signals: { ...signals, health: "stale" } })).toBe("unknown");
    expect(presentSessionState({ ...sample, attention: undefined })).toBe("unknown");
    expect(presentSessionState({ ...sample, brief: { ...failed, telemetryDetail: null } })).toBe("stopped");
    expect(resolveDisplayState({ ...card, volatileMetadata: { ptyAlive: false } })).toBe("stopped");
    expect(resolveDisplayState({ ...card, stall: { sessionId: identity.sessionId, reason: "pty_dead", since: now } })).toBe("stopped");
  });
  it("rejects attention from another generation or conversation", () => {
    expect(presentSessionState({ ...sample, attention: { ...sample.attention, sessionEpoch: 5 } })).toBe("unknown");
    expect(presentSessionState({ ...sample, identity: { ...identity, agentSessionId: "replacement" } })).toBe("unknown");
    expect(presentSessionState({ ...sample, attention: { ...sample.attention, sessionId: "other" } })).toBe("unknown");
  });
});

describe("Rust state samples at the 15 second dashboard clock", () => {
  const unlinked = { ...brief(), agentKind: "", agentSessionId: "", telemetryHealth: "unlinked",
    lastEventAt: null, lastSuccessfulReadAt: null, autonomy: null, operationalState: "unknown" } as LiveSessionBrief;
  const quiet = { ...base, brief: unlinked, now: now + 7_200_000 };
  const sent = now + 14_000;
  const liveAfterHours = (turnState: "active" | "idle" | "complete") => ({ ...quiet, brief: brief({ turnState }) });
  const delivered = { ...base, brief: unlinked, dashboardSentAt: sent };
  const hook = { ...base, brief: unlinked, signals: { ...signals, hookTurnActiveAt: sent, lastMonitorAt: sent } };
  it.each([
    ["startup", { ...base, brief: unlinked }, "idle"],
    ["two hours without a first instruction", { ...quiet, brief: { ...unlinked, agentKind: "claude",
      telemetryHealth: "unavailable", telemetryDetail: "recordNotFound", eventSeq: 0, operationalState: "running" } }, "idle"],
    ["two hours idle", liveAfterHours("idle"), "idle"],
    ["two hours done", liveAfterHours("complete"), "done"],
    ["two hours question", { ...quiet, attention: { ...attention, kind: "input" as const } }, "needsHuman"],
    ["two hours thinking", liveAfterHours("active"), "running"],
    ["silent tool", { ...quiet, brief: brief({ openToolCount: 1 }) }, "running"],
    ["just sent", delivered, "running"],
    ["hook ahead of clock", hook, "running"],
    ["question just arrived", { ...delivered, attention: { ...attention, kind:"input" as const, stateSince:sent+1 },
      signals: { ...signals, lastMonitorAt: sent + 2 } }, "needsHuman"],
    ["done just arrived", { ...delivered, brief: { ...brief({ turnState:"complete" }), lastEventAt:sent+1,
      lastSuccessfulReadAt: sent + 2 }, signals: { ...signals, lastMonitorAt: sent + 2 } }, "done"],
    ["redraw", { ...quiet, signals: { ...signals, lastOutputAt: quiet.now } }, "idle"],
    ["read error", { ...base, brief: { ...brief(), telemetryHealth:"unavailable" } }, "unknown"],
    ["sender stopped", { ...quiet, signals: { ...signals, health: "stale" as const } }, "unknown"],
    ["wrong generation", { ...base, brief: { ...brief(), ptyGeneration: 3 } }, "unknown"],
    ["ended", { ...quiet, brief: { ...unlinked, telemetryHealth: "ended" } }, "stopped"],
    ["expired hook only", { ...hook, now: quiet.now }, "unknown"],
    ["Grok without hook", { ...base, identity: { ...identity, agentKind:"grok" }, brief: unlinked }, "running"],
  ] as const)("%s", (_name, sample, expected) => {
    expect(presentSessionState(sample)).toBe(expected);
    const card = { now: sample.now, tab: { sessionId: identity.sessionId, agentKind: sample.identity.agentKind },
      agentKind: sample.identity.agentKind, brief: sample.brief, telemetryHealth: sample.brief.telemetryHealth,
      attention: sample.attention, statusSignals: sample.signals,
      dashboardSentAt: "dashboardSentAt" in sample ? sample.dashboardSentAt : undefined } as DashboardCardModel;
    expect(resolveDisplayState(card)).toBe(expected);
  });
  it("uses a same-generation read sample even when no state event was emitted", () => {
    const current = { ...brief({ turnState: "active" }), ptyInstanceId:"id", serviceEpoch:"service" };
    const observation = { ...current, lastSuccessfulReadAt:quiet.now + 500 };
    expect(presentSessionState({ ...quiet, brief:current, observation })).toBe("running");
    expect(presentSessionState({ ...quiet, brief:current, observation: { ...observation, lastSuccessfulReadAt: now } })).toBe("unknown");
    expect(presentSessionState({ ...quiet, brief:current, observation: { ...observation, ptyGeneration:3 } })).toBe("unknown");
  });
});

describe("F-07 parent resumption after delivery", () => {
  const done = { ...attention, kind: "done" as const, uiState: "done" as const };
  const start = done.stateSince + 1;
  const proof = { turnState: "active" as const, turnStartedAt: start, notificationTurnStartedAt: start };
  const resumed = { ...base, attention: done, brief: brief(proof) };

  it.each(["claude", "claude-codex"])("shows %s working immediately, before the next tool", agentKind => {
    const state = { ...resumed, identity: { ...identity, agentKind }, brief: { ...resumed.brief, agentKind } };
    expect(presentSessionState(state)).toBe("running");
    const card = { tab: state.identity, brief: state.brief, telemetryHealth: "live",
      agentKind, attention: done, statusSignals: signals, now } as DashboardCardModel;
    expect(resolveDisplayState(card)).toBe("running");
    expect(presentSessionState({ ...state, attention: { ...done, stateSince: start } })).toBe("done");
    expect(presentSessionState({ ...state, attention: { ...done, stateSince: start + 1 } })).toBe("done");
    expect(presentSessionState({ ...state, attention: { ...done, kind: "approval" } })).toBe("needsHuman");
    expect(presentSessionState({ ...state, attention: { ...done, kind: "error" } })).toBe("error");
  });

  it("requires a later matching active start, not activity, reads, children or pending messages", () => {
    for (const patch of [
      { turnState: "complete" as const }, { turnStartedAt: null }, { turnStartedAt: start + 1 },
      { notificationTurnStartedAt: null, pendingNotificationCount: 1 },
      { notificationTurnStartedAt: null, runningBackground: { command: 0, agent: 2, monitor: 0 } },
      { turnStartedAt: now + 60_000, notificationTurnStartedAt: now + 60_000 },
    ]) {
      const updated = { ...brief({ ...proof, ...patch }), lastSuccessfulReadAt: now, lastEventAt: now };
      expect(presentSessionState({ ...resumed, brief: updated })).toBe("done");
    }
    expect(presentSessionState({ ...resumed, ptyAlive: false })).not.toBe("running");
    expect(presentSessionState({ ...resumed, identity: undefined })).not.toBe("running");
    expect(presentSessionState({ ...resumed, identity: { ...identity, agentSessionId: "other" } })).toBe("unknown");
    expect(presentSessionState({ ...resumed, brief: { ...resumed.brief, ptyGeneration: 5 } })).toBe("unknown");
    expect(presentSessionState({ ...resumed, identity: { ...identity, agentKind: "codex" },
      brief: { ...resumed.brief, agentKind: "codex" } })).toBe("done");
  });
});

describe("a CLI without a conversation record keeps its quiet state", () => {
  const since = now - 600_000;
  const silent = (activity: string, health = "fresh") => readSessionStatusSignals({ health, activity,
    last_monitor_at: since, last_evidence_at: since, last_output_at: since });
  const agy = (uiState: SessionAttention["uiState"], patch: Partial<Parameters<typeof presentSessionState>[0]> = {}) =>
    presentSessionState({ now, signals: silent("idle"), attention: { ...attention, uiState, stateSince: since },
      ptyAlive: true, liveAgentKind: "antigravity", liveAgentObservedAt: now - 40_000,
      identity: { sessionId: identity.sessionId }, ...patch });

  it.each([["working", "running"], ["idle", "idle"]] as const)("keeps %s past thirty seconds", (uiState, shown) => {
    expect(agy(uiState)).toBe(shown);
  });
  it("keeps a request the screen reported", () => {
    expect(agy("waiting", { attention: { ...attention, kind: "approval", stateSince: since } })).toBe("needsHuman");
  });
  it("stops trusting it once the process is no longer observed or the monitor is stale", () => {
    expect(agy("working", { liveAgentObservedAt: now - 120_000 })).toBe("unknown");
    expect(agy("working", { signals: silent("idle", "stale") })).toBe("unknown");
    expect(agy("working", { ptyAlive: false })).toBe("unknown");
  });
  it("leaves a plain terminal on the thirty second rule", () => {
    expect(agy("working", { liveAgentKind: null })).toBe("unknown");
  });
  it("does not let a saved kind and record from the CLI before it decide", () => {
    const stale = { identity, brief: brief() };
    expect(agy("working", stale)).toBe("running");
    expect(agy("working", { ...stale, brief: { ...brief(), telemetryHealth: "ended" } })).toBe("running");
    expect(agy("working", { ...stale, liveAgentObservedAt: now - 120_000 })).toBe("unknown");
  });
  it("applies to the dashboard row of an agy tab started from the launcher", () => {
    const card = { now, tab: { sessionId: identity.sessionId }, agentKind: "none", lastActivityAt: since, group: "idle",
      statusSignals: silent("idle"), attention: { ...attention, uiState: "idle", stateSince: since },
      volatileMetadata: { ptyAlive: true, liveAgentKind: "antigravity", liveAgentObservedAt: now - 40_000 },
    } as unknown as DashboardCardModel;
    expect(resolveDisplayState(card)).toBe("idle");
  });
});
