import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_DORMANT_MINUTES_STORAGE_KEY,
  DEFAULT_AGENT_DORMANT_MINUTES,
  DEFAULT_DORMANCY_PRESSURE_SETTINGS,
  countDormancySeats,
  classifyDormancyNotifications,
  dormancyPressureModeOf,
  evaluateDormancy,
  normalizeDormancyPressureSettings,
  fingerprintDormancySemanticState,
  hasWorkingScreenEvidence,
  isAgentRestProcess,
  isEffectivelyWorking,
  observeDormancyActivity,
  readDormantThresholdMs,
  readDormantMinutes,
  resolveDormantMinutes,
  resolveDormantAction,
  resolveDormantResumeIdentity,
  resolveDormantThresholdMs,
  resolveRenderedTabId,
  writeDormantMinutes,
  shouldDormantSession,
  type DormantSessionCandidate,
} from "../../src/lib/agentDormancy";
import { sampleSeat } from "../helpers/sampleSeat";
import { matchesDormancyApproval } from "../../src/stores/agentDormancyStore";
import type { PaneTab } from "../../src/types";

const NOW = 10_000_000;
const THRESHOLD_MS = DEFAULT_AGENT_DORMANT_MINUTES * 60 * 1_000;

afterEach(() => {
  vi.unstubAllGlobals();
});

function candidate(overrides: Partial<DormantSessionCandidate> = {}): DormantSessionCandidate {
  return {
    agentKind: "claude",
    resumeSessionId: "agent-session",
    seat: sampleSeat("idle"),
    visible: false,
    mounted: false,
    processStatus: "idle",
    processName: null,
    processStatusAt: 1_000,
    hasAttention: false,
    screenWorking: false,
    lastActivityAt: NOW - THRESHOLD_MS,
    thresholdMs: THRESHOLD_MS,
    ...overrides,
  };
}

describe("unread completion dormancy", () => {
  const complete = { notificationState: "completion_only" as const, hasAttention: true, allowUnreadCompletion: true };
  it("requires a saved transcript before an unread completion can stop its process", () => {
    expect(resolveDormantAction(candidate(complete), NOW)).toBe("saveTranscript");
    expect(shouldDormantSession(candidate(complete), NOW)).toBe(false);
    expect(resolveDormantAction(candidate({ ...complete, completionTranscriptSaved: true }), NOW)).toBe("kill");
  });
  it("the opt-out preserves the old unread-completion protection", () => {
    expect(resolveDormantAction(candidate({ ...complete, allowUnreadCompletion: false, completionTranscriptSaved: true }), NOW)).toBe("none");
  });
  it.each(["needs_answer", "error", "cut", "limit", "working", "background"] as const)("%s remains protected alongside completion", (kind) => {
    expect(resolveDormantAction(candidate({ ...complete, seat: sampleSeat(kind), completionTranscriptSaved: true }), NOW)).toBe("none");
  });
  it.each([{ hasQuestion: true }, { notificationCount: 1 }, { waiting: true }])("questions and unknown notifications remain protected: %j", (guard) => {
    expect(classifyDormancyNotifications({ unseenCompletion: true, notificationCount: 0,
      waiting: false, hasQuestion: false, ...guard })).toBe("blocking");
  });
});

describe("tiered dormancy policy", () => {
  it("preserves all six saved limits and the old opt-out", () => {
    const limits = { memoryPressureMiB: 2500, severeMemoryMiB: 980, panePressureCount: 43,
      severePaneCount: 62, pressureIdleMinutes: 17, severeIdleMinutes: 6 };
    expect(normalizeDormancyPressureSettings(limits)).toEqual({ ...limits, enabled: true });
    expect(normalizeDormancyPressureSettings({ ...limits, enabled: false })).toEqual({ ...limits, enabled: false });
    expect(dormancyPressureModeOf(null, true)).toBe("notify");
    expect(dormancyPressureModeOf(null, false)).toBe("off");
  });
  it("uses an explicit pressure choice even when the old switch is stale", () => {
    const pressure = { availableMemoryMiB: 900, paneCount: 40 };
    const idle = candidate({ lastActivityAt: NOW - 5 * 60_000 });
    const disabled = { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS, enabled: false };
    expect(evaluateDormancy(idle, NOW, pressure, disabled, "auto"))
      .toMatchObject({ action: "kill", requiresConfirmation: false });
    expect(evaluateDormancy(idle, NOW, pressure, disabled, "notify"))
      .toMatchObject({ candidate: true, requiresConfirmation: true });
    expect(evaluateDormancy(idle, NOW, pressure, DEFAULT_DORMANCY_PRESSURE_SETTINGS, "off"))
      .toMatchObject({ action: "none", stage: "time_only" });
  });
  it("does not stop automatically on a failed measurement even after an hour", () => {
    expect(evaluateDormancy(candidate(), NOW, { availableMemoryMiB: null, paneCount: 60 }, DEFAULT_DORMANCY_PRESSURE_SETTINGS, "auto").action).toBe("none");
  });
  it.each([null, sampleSeat("unknown"), sampleSeat("ended", { work: { count: null, shown: 0, kinds: [] } })])(
    "only proposes uncertain work for explicit review", (seat) => {
      expect(resolveDormantAction(candidate({ seat }), NOW)).toBe("none");
      expect(evaluateDormancy(candidate({ seat }), NOW, { availableMemoryMiB: 900, paneCount: 45 }, DEFAULT_DORMANCY_PRESSURE_SETTINGS, "auto"))
        .toMatchObject({ candidate: true, requiresConfirmation: true });
      expect(evaluateDormancy(candidate({ seat }), NOW, { availableMemoryMiB: 3000, paneCount: 30 }, DEFAULT_DORMANCY_PRESSURE_SETTINGS, "auto").action).toBe("none");
    });
  it("does not change the displayed work count when checking or expiring a hold", () => {
    const seat = sampleSeat("ended", { work: { count: 1, shown: 0, kinds: [{ kind: "command", count: 1 }] } });
    const before = JSON.stringify(seat);
    expect(resolveDormantAction(candidate({ seat }), NOW)).toBe("none");
    expect(resolveDormantAction(candidate({ seat, recordWork: "expired" }), NOW)).toBe("kill");
    expect(JSON.stringify(seat)).toBe(before);
  });
  it("an approval cannot silently extend to work that has become unknown", () => {
    const target = { sessionId: "t", resumeSessionId: "c", agentKind: "codex" as const,
      lastActivityAt: 1, processStatusAt: 2 };
    expect(matchesDormancyApproval({ ...target, approvedAt: 3, label: "x", workspaceName: "w", idleMinutes: 5,
      stage: "severe" }, { ...target, unknownWork: true })).toBe(false);
  });

  it("counts peer windows once and ignores a stale published copy of this workspace", () => {
    const own = [{ id: "own", panes: [{ tabs: [{ id: "local" }] }] }];
    const peer = { id: "peer", name: "peer", grid_template_id: "1x1", created_at: 1,
      panes: [{ agent_id: "shell", label: null, tabs: Array.from({ length: 39 }, (_, i) => ({ agent_id: "shell", tab_id: `peer-${i}` })) }] };
    expect(countDormancySeats(own, [
      { window_label: "main", workspaces: [{ ...peer, id: "own" }] },
      { window_label: "peer", workspaces: [peer] },
      { window_label: "pending", pending: true, workspaces: [peer] },
    ])).toBe(40);
  });

  it("legacy single-session peer panes still count as seats", () => {
    expect(countDormancySeats([], [{ window_label: "peer", workspaces: [{ id: "peer", name: "peer",
      grid_template_id: "1x1", created_at: 1, panes: [{ agent_id: "shell", label: null }] }] }])).toBe(1);
  });
  it.each([
    ["normal retains sixty minutes", 3000, 30, 59, "normal", false, false],
    ["normal reaches the existing timeout", 3000, 30, 60, "normal", true, false],
    ["memory pressure proposes after fifteen minutes", 2048, 30, 15, "pressure", true, true],
    ["seat count independently proposes", 3000, 40, 15, "pressure", true, true],
    ["strong memory pressure proposes after five minutes", 1024, 30, 5, "severe", true, true],
    ["strong seat pressure still only proposes", 3000, 60, 60, "severe", true, true],
    ["unavailable memory falls back despite many seats", null, 100, 15, "time_only", false, false],
    ["unavailable memory retains the existing timeout", null, 100, 60, "time_only", true, false],
    ["invalid memory falls back", -1, 100, 15, "time_only", false, false],
  ] as const)("%s", (_name, memory, paneCount, idleMinutes, stage, eligible, confirm) => {
    expect(evaluateDormancy(candidate({ lastActivityAt: NOW - idleMinutes * 60_000 }), NOW,
      { availableMemoryMiB: memory, paneCount })).toMatchObject({ stage, candidate: eligible, requiresConfirmation: confirm });
  });

  it.each([
    { processStatus: "working" as const, processName: "compiler" },
    { seat: sampleSeat("working") },
    { seat: sampleSeat("needs_answer") },
    { hasAttention: true },
    { visible: true },
    { screenWorking: true },
    { seat: sampleSeat("limit") },
    { resumeSessionId: null },
    { processStatus: null },
    { thresholdMs: 0 },
  ])("strong pressure preserves the protection %j", (guard) => {
    expect(evaluateDormancy(candidate(guard), NOW, { availableMemoryMiB: 0, paneCount: 100 }))
      .toMatchObject({ stage: "severe", action: "none", candidate: false });
  });

  it("turning pressure off restores time-only behavior", () => {
    expect(evaluateDormancy(candidate({ lastActivityAt: NOW - 15 * 60_000 }), NOW,
      { availableMemoryMiB: 512, paneCount: 100 }, { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS, enabled: false }))
      .toMatchObject({ stage: "time_only", candidate: false, thresholdMs: THRESHOLD_MS });
  });

  it("pressure never extends a shorter user-selected timeout", () => {
    expect(evaluateDormancy(candidate({ thresholdMs: 2 * 60_000 }), NOW, { availableMemoryMiB: 512, paneCount: 10 }))
      .toMatchObject({ thresholdMs: 2 * 60_000, requiresConfirmation: true });
  });

  it("a mounted cache can be evicted but is not a process-stop candidate", () => {
    expect(evaluateDormancy(candidate({ mounted: true }), NOW, { availableMemoryMiB: 512, paneCount: 10 }))
      .toMatchObject({ action: "evictCache", candidate: false, requiresConfirmation: false });
  });

  it("invalid thresholds fall back and the severe tier stays within the pressure tier", () => {
    expect(normalizeDormancyPressureSettings({ memoryPressureMiB: NaN, severeMemoryMiB: 4000,
      panePressureCount: 80, severePaneCount: 2, pressureIdleMinutes: 3, severeIdleMinutes: 9 }))
      .toMatchObject({ memoryPressureMiB: 2048, severeMemoryMiB: 2048, panePressureCount: 80,
        severePaneCount: 80, pressureIdleMinutes: 3, severeIdleMinutes: 3 });
  });
});

describe("dormancy approval binding", () => {
  const target = { sessionId: "pty", resumeSessionId: "conversation", agentKind: "claude" as const,
    lastActivityAt: 100, processStatusAt: 200 };
  const approval = { ...target, label: "test", workspaceName: "test", idleMinutes: 15, stage: "pressure" as const, approvedAt: NOW };
  it("accepts a fresh approval for the unchanged conversation", () => {
    expect(matchesDormancyApproval(approval, target)).toBe(true);
  });
  it.each([{ resumeSessionId: "other" }, { lastActivityAt: 101 }, { processStatusAt: 201 }])("rejects a changed target %j", (change) => {
    expect(matchesDormancyApproval(approval, { ...target, ...change })).toBe(false);
  });
  it("keeps an approval while it waits its turn", () => {
    expect(matchesDormancyApproval({ ...approval, approvedAt: NOW - 600_000 }, target)).toBe(true);
  });
});

describe("agent dormancy threshold", () => {
  it("uses the default minutes and disables at zero", () => {
    expect(resolveDormantMinutes(undefined)).toBe(DEFAULT_AGENT_DORMANT_MINUTES);
    expect(resolveDormantThresholdMs(undefined)).toBe(DEFAULT_AGENT_DORMANT_MINUTES * 60 * 1_000);
    expect(resolveDormantThresholdMs("0")).toBe(0);
  });

  it("falls back for invalid or negative values", () => {
    expect(resolveDormantThresholdMs("invalid")).toBe(THRESHOLD_MS);
    expect(resolveDormantThresholdMs("-1")).toBe(THRESHOLD_MS);
  });

  it.each([
    [null, THRESHOLD_MS],
    ["0", 0],
    ["30", 30 * 60 * 1_000],
    ["invalid", THRESHOLD_MS],
  ])("reads localStorage override %s", (raw, expected) => {
    const getItem = vi.fn(() => raw);
    vi.stubGlobal("window", { localStorage: { getItem } });

    expect(readDormantThresholdMs()).toBe(expected);
    expect(getItem).toHaveBeenCalledWith(AGENT_DORMANT_MINUTES_STORAGE_KEY);
  });

  it("falls back when localStorage access throws", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("storage blocked");
        },
      },
    });

    expect(readDormantThresholdMs()).toBe(THRESHOLD_MS);
  });

  it("reports a failed timeout write without notifying the sweep", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { localStorage: { setItem: () => { throw new Error("blocked"); } }, dispatchEvent });
    expect(writeDormantMinutes(0)).toBeNull();
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it("persists a UI-selected timeout through the existing storage key", () => {
    const setItem = vi.fn();
    const getItem = vi.fn(() => "30");
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { localStorage: { getItem, setItem }, dispatchEvent });

    expect(writeDormantMinutes(30)).toBe(30);
    expect(setItem).toHaveBeenCalledWith(AGENT_DORMANT_MINUTES_STORAGE_KEY, "30");
    expect(readDormantMinutes()).toBe(30);
    expect(dispatchEvent).toHaveBeenCalledOnce();
  });
});

describe("resolveDormantAction", () => {
  it("kills an eligible unmounted session", () => {
    expect(resolveDormantAction(candidate(), NOW)).toBe("kill");
  });

  it("evicts only the cache for an eligible mounted session", () => {
    expect(resolveDormantAction(candidate({ mounted: true }), NOW)).toBe("evictCache");
  });

  it("does nothing before the threshold or while visible", () => {
    expect(resolveDormantAction(
      candidate({ lastActivityAt: NOW - THRESHOLD_MS + 1 }),
      NOW,
    )).toBe("none");
    expect(resolveDormantAction(candidate({ visible: true, mounted: true }), NOW)).toBe("none");
  });

  it("dormants a resting claude process even when the backend reports working", () => {
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: "claude.exe",
    }), NOW)).toBe("kill");
  });

  it("protects an active tool and an unknown working process", () => {
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: "git.exe",
    }), NOW)).toBe("none");
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: null,
    }), NOW)).toBe("none");
  });

  it("fails closed when process status is unavailable", () => {
    expect(resolveDormantAction(candidate({
      processStatus: null,
      processName: "claude.exe",
    }), NOW)).toBe("none");
  });

  it("protects a working seat, working screen evidence, and attention", () => {
    expect(resolveDormantAction(candidate({
      seat: sampleSeat("working"),
      lastActivityAt: 0,
    }), NOW + 24 * THRESHOLD_MS)).toBe("none");
    expect(resolveDormantAction(candidate({ screenWorking: true }), NOW)).toBe("none");
    expect(resolveDormantAction(candidate({ hasAttention: true }), NOW)).toBe("none");
    expect(resolveDormantAction(candidate({ seat: sampleSeat("limit") }), NOW)).toBe("none");
  });

  it("dormants a resting codex MCP process and still respects visibility", () => {
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: "node_repl.exe",
    }), NOW)).toBe("kill");
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: "node_repl.exe",
      visible: true,
    }), NOW)).toBe("none");
  });

  it("evicts a mounted resting agent before killing it", () => {
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: "claude.exe",
      mounted: true,
    }), NOW)).toBe("evictCache");
  });

  it("does nothing for disabled, shell, or non-resumable candidates", () => {
    expect(resolveDormantAction(candidate({ thresholdMs: 0 }), NOW)).toBe("none");
    expect(resolveDormantAction(candidate({ agentKind: null }), NOW)).toBe("none");
    expect(resolveDormantAction(candidate({ resumeSessionId: null }), NOW)).toBe("none");
  });
});

describe("shouldDormantSession", () => {
  it("dormants at the exact threshold", () => {
    expect(shouldDormantSession(candidate(), NOW)).toBe(true);
  });

  it("does not dormant one millisecond before the threshold", () => {
    expect(shouldDormantSession(candidate({ lastActivityAt: NOW - THRESHOLD_MS + 1 }), NOW)).toBe(false);
  });

  it("does not dormant an unknown working session", () => {
    expect(shouldDormantSession(candidate({
      processStatus: "working",
      processName: null,
    }), NOW)).toBe(false);
  });

  it("does not dormant a visible or mounted session", () => {
    expect(shouldDormantSession(candidate({ visible: true }), NOW)).toBe(false);
    expect(shouldDormantSession(candidate({ mounted: true }), NOW)).toBe(false);
  });

  it("is true only for the kill action", () => {
    expect(shouldDormantSession(candidate(), NOW)).toBe(true);
    expect(shouldDormantSession(candidate({ mounted: true }), NOW)).toBe(false);
  });

  it("does not dormant shell or non-resumable tabs", () => {
    expect(shouldDormantSession(candidate({ agentKind: null }), NOW)).toBe(false);
    expect(shouldDormantSession(candidate({ resumeSessionId: null }), NOW)).toBe(false);
  });

  it("does not dormant when the threshold is disabled", () => {
    expect(shouldDormantSession(candidate({ thresholdMs: 0 }), NOW)).toBe(false);
  });
});

describe("effective agent work", () => {
  it.each([
    "claude",
    "CLAUDE.EXE",
    "codex.exe",
    "node",
    "node_repl.exe",
  ])("recognizes the resident agent process %s", (name) => {
    expect(isAgentRestProcess(name)).toBe(true);
  });

  it.each([null, undefined, "", "git.exe", "python.exe"])(
    "does not classify %s as a resident agent process",
    (name) => {
      expect(isAgentRestProcess(name)).toBe(false);
    },
  );

  it("treats only non-agent working processes as effectively working", () => {
    expect(isEffectivelyWorking(candidate({
      processStatus: "working",
      processName: "cargo.exe",
    }))).toBe(true);
    expect(isEffectivelyWorking(candidate({
      processStatus: "working",
      processName: "codex.exe",
    }))).toBe(false);
    expect(isEffectivelyWorking(candidate({
      processStatus: "working",
      processName: null,
    }))).toBe(true);
    expect(isEffectivelyWorking(candidate({
      processStatus: null,
      processName: "claude.exe",
    }))).toBe(true);
  });

  it.each(["subagent", "workflow", "teammate", "cloud_session"] as const)(
    "keeps a live %s even if an earlier check expired a command with the same count", (kind) => {
      const seat = sampleSeat("background", { work: { count: 1, shown: 1, kinds: [{ kind, count: 1 }] } });
      expect(resolveDormantAction(candidate({ seat, recordWork: "expired" }), NOW)).toBe("none");
    });
});

describe("dormancy activity observation", () => {
  it("seeds at first observation and resets when semantic history advances", () => {
    const first = observeDormancyActivity(undefined, 10, 100, "history-a", undefined, 1_000);
    expect(first).toEqual({
      endOffset: 10,
      processStatusAt: 100,
      semanticFingerprint: "history-a",
      lastActivityAt: 1_000,
    });
    expect(observeDormancyActivity(first, 11, 100, "history-b", undefined, 2_000)).toEqual({
      endOffset: 11,
      processStatusAt: 100,
      semanticFingerprint: "history-b",
      lastActivityAt: 2_000,
    });
  });

  it("ignores cosmetic output churn and becomes dormant at the threshold", () => {
    const previous = {
      endOffset: 10,
      processStatusAt: 100,
      semanticFingerprint: "history-a",
      lastActivityAt: 1_000,
    };
    const observed = observeDormancyActivity(
      previous,
      100_000,
      100,
      "history-a",
      undefined,
      1_000 + THRESHOLD_MS,
    );
    expect(observed.lastActivityAt).toBe(1_000);
    expect(resolveDormantAction(candidate({
      lastActivityAt: observed.lastActivityAt,
    }), 1_000 + THRESHOLD_MS)).toBe("kill");
  });

  it("retains unchanged semantic output but advances for a frontend write", () => {
    const previous = {
      endOffset: 10,
      processStatusAt: 100,
      semanticFingerprint: "history-a",
      lastActivityAt: 1_000,
    };
    expect(observeDormancyActivity(previous, 10, 100, "history-a", undefined, 3_000))
      .toEqual(previous);
    expect(observeDormancyActivity(previous, 10, 100, "history-a", 2_500, 3_000)).toEqual({
      endOffset: 10,
      processStatusAt: 100,
      semanticFingerprint: "history-a",
      lastActivityAt: 2_500,
    });
  });

  it("fails closed for unclassifiable output and a changed foreground process", () => {
    const unknown = {
      endOffset: 10,
      processStatusAt: 100,
      semanticFingerprint: null,
      lastActivityAt: 1_000,
    };
    expect(observeDormancyActivity(unknown, 11, 100, null, undefined, 2_000).lastActivityAt)
      .toBe(2_000);
    const known = { ...unknown, semanticFingerprint: "history-a" };
    expect(observeDormancyActivity(known, 10, 200, "history-a", undefined, 3_000).lastActivityAt)
      .toBe(3_000);
  });
});

describe("dormancy screen semantics", () => {
  it("fingerprints viewport output while normalizing known cosmetic status lines", async () => {
    const lines = ["history", ...Array.from({ length: 24 }, (_, index) => `screen-${index}`)];
    const changedTail = ["history", ...Array.from({ length: 24 }, (_, index) => `changed-${index}`)];
    const changedHistory = ["other-history", ...lines.slice(1)];
    const statusA = [
      "Opus 5 (high) │ ~\\sample-plan │ main* │ CTX ▓▓▓▓░░░░░░░░ 36% │ $12.18 │ 3h39m │ API 7.8m │ PC",
      "5h ▓░░░░░░░ 12% │ 7d ▓▓▓▓▓▓░░ 69%!",
      "CC 2.1.220 │ sid 293817cf │ SK 50 · HK 8 · WF 0",
    ];
    const statusB = [
      "Opus 5 (high) │ ~\\sample-plan │ main* │ CTX ▓▓▓▓▓░░░░░░░ 40% │ $13.01 │ 3h40m │ API 8.1m │ PC",
      "5h ▓░░░░░░░ 11% │ 7d ▓▓▓▓▓▓░░ 70%!",
      "CC 2.1.221 │ sid deadbeef │ SK 51 · HK 9 · WF 1",
    ];

    await expect(fingerprintDormancySemanticState(changedTail)).resolves
      .not.toBe(await fingerprintDormancySemanticState(lines));
    await expect(fingerprintDormancySemanticState(changedHistory)).resolves
      .not.toBe(await fingerprintDormancySemanticState(lines));
    await expect(fingerprintDormancySemanticState(statusA)).resolves
      .toBe(await fingerprintDormancySemanticState(statusB));
    await expect(fingerprintDormancySemanticState([])).resolves.toBeNull();
  });

  it("keeps an unmounted resident agent alive while real output changes", () => {
    const previous = {
      endOffset: 10,
      processStatusAt: 100,
      semanticFingerprint: "output-a",
      lastActivityAt: 1_000,
    };
    const afterHours = NOW + 8 * THRESHOLD_MS;
    const observed = observeDormancyActivity(
      previous,
      20,
      100,
      "output-b",
      undefined,
      afterHours,
    );
    expect(resolveDormantAction(candidate({
      processStatus: "working",
      processName: "claude.exe",
      lastActivityAt: observed.lastActivityAt,
    }), afterHours)).toBe("none");
  });

  it("recognizes active Claude and Codex screen evidence", () => {
    expect(hasWorkingScreenEvidence(["✢ Orchestrating… (6m 59s · 21k tokens)"])).toBe(true);
    expect(hasWorkingScreenEvidence(["• Working (4m 42s • esc to interrupt)"])).toBe(true);
    expect(hasWorkingScreenEvidence(["Running 1 shell command"])).toBe(true);
    expect(hasWorkingScreenEvidence(["❯", "CC 2.1.220 │ sid abc"])).toBe(false);
  });
});

describe("dormant resume identity", () => {
  it("accepts resumable claude and codex tabs only", () => {
    const base: PaneTab = {
      id: "tab",
      sessionId: "terminal",
      agentId: "shell",
    };
    expect(resolveDormantResumeIdentity({
      ...base,
      agentKind: "claude",
      claudeSessionId: "claude-session",
    })).toEqual({ agentKind: "claude", resumeSessionId: "claude-session" });
    expect(resolveDormantResumeIdentity({
      ...base,
      agentKind: "codex",
      agentSessionId: "codex-session",
    })).toEqual({ agentKind: "codex", resumeSessionId: "codex-session" });
    expect(resolveDormantResumeIdentity(base)).toBeNull();
  });
});

describe("rendered terminal tab", () => {
  it("matches TerminalPane's first-tab fallback for a stale activeTabId", () => {
    expect(resolveRenderedTabId({
      activeTabId: "deleted-tab",
      tabs: [
        { id: "fallback-tab", sessionId: "session-1", agentId: "shell" },
        { id: "other-tab", sessionId: "session-2", agentId: "shell" },
      ],
    })).toBe("fallback-tab");
  });
});

// Synthetic three-line footer with the clock, context, cost, and input-mode markers.
const CLAUDE_INPUT_RULE = "\u2500".repeat(120);
const MODERN_CLAUDE_FOOTER = [
  "Opus 5.5 (1M context) (max) \u2502 ~\\samples\\lantern_inventory \u2502 CTX 73%!! \u2502 $12.36 \u2502 \u00abLantern inventory\u00bb",
  "5h 29%! (1h48m) \u2502 sess 2d14h (09:26\u301c) \u2502 sid 7e420baf",
  "-- INSERT -- \u23f5\u23f5 auto mode on (shift+tab to cycle) \u00b7 \u2190 4 agents \u00b7 1 feedback draft",
];

function claudeInputScreen(
  footer: readonly string[] = MODERN_CLAUDE_FOOTER,
  body = "The conversation is unchanged.",
  input = "\u276f",
): string[] {
  return [body, "", CLAUDE_INPUT_RULE, input, CLAUDE_INPUT_RULE, ...footer];
}

describe("Claude input footer dormancy", () => {
  it("D-T1a ignores the three-line footer's clocks, context and cost", async () => {
    const changed = [
      MODERN_CLAUDE_FOOTER[0].replace("73%", "74%").replace("$12.36", "$12.57"),
      MODERN_CLAUDE_FOOTER[1].replace("1h48m", "1h47m").replace("2d14h", "2d15h"),
      MODERN_CLAUDE_FOOTER[2],
    ];
    expect(await fingerprintDormancySemanticState(claudeInputScreen(changed)))
      .toBe(await fingerprintDormancySemanticState(claudeInputScreen()));
  });

  it("ignores future footer formats, modes, wrapping and added or removed rows", async () => {
    const future = ["", "A completely new status layout", "clock 00:01", "agents 17", "drafts 2", ""];
    const expected = await fingerprintDormancySemanticState(claudeInputScreen());
    expect(await fingerprintDormancySemanticState(claudeInputScreen(future))).toBe(expected);
    expect(await fingerprintDormancySemanticState(claudeInputScreen([]))).toBe(expected);
  });

  it("D-T1b preserves a one-character change in conversation text", async () => {
    expect(await fingerprintDormancySemanticState(claudeInputScreen(undefined, "Result A")))
      .not.toBe(await fingerprintDormancySemanticState(claudeInputScreen(undefined, "Result B")));
  });

  it("preserves input text and multiline input above the lower rule", async () => {
    const empty = claudeInputScreen();
    const typed = claudeInputScreen(undefined, undefined, "\u276f queued input");
    const multiline = [...typed.slice(0, 4), "second input line", ...typed.slice(4)];
    expect(await fingerprintDormancySemanticState(typed))
      .not.toBe(await fingerprintDormancySemanticState(empty));
    expect(await fingerprintDormancySemanticState(multiline))
      .not.toBe(await fingerprintDormancySemanticState(typed));
  });

  it("does not mistake the upper input rule for the lower one", async () => {
    const upperOnly = ["conversation", CLAUDE_INPUT_RULE, "\u276f", "output A"];
    expect(await fingerprintDormancySemanticState(upperOnly))
      .not.toBe(await fingerprintDormancySemanticState([...upperOnly.slice(0, -1), "output B"]));
  });

  it.each([
    ["body", CLAUDE_INPUT_RULE, "body table", CLAUDE_INPUT_RULE, "output A"],
    ["body", "\u250c\u2500\u2500\u2510", "\u2502 cell \u2502", "\u2514\u2500\u2500\u2518", "output A"],
    ["body", CLAUDE_INPUT_RULE, "> a shell prompt", CLAUDE_INPUT_RULE, "output A"],
    ["body", CLAUDE_INPUT_RULE, "\u276f", "\u2500".repeat(30), "output A"],
  ])("preserves body rules, tables and non-Claude prompt frames: %j", async (...lines) => {
    expect(await fingerprintDormancySemanticState(lines))
      .not.toBe(await fingerprintDormancySemanticState([...lines.slice(0, -1), "output B"]));
  });

  it("keeps historic prompt frames outside the current screen semantic", async () => {
    const current = Array.from({ length: 24 }, (_, i) => `current screen ${i}`);
    expect(await fingerprintDormancySemanticState([...claudeInputScreen(["historic A"]), ...current]))
      .not.toBe(await fingerprintDormancySemanticState([...claudeInputScreen(["historic B"]), ...current]));
  });

  it("respects a disabled screen tail", async () => {
    expect(await fingerprintDormancySemanticState(claudeInputScreen(["footer A"]), 0))
      .not.toBe(await fingerprintDormancySemanticState(claudeInputScreen(["footer B"]), 0));
  });

  it("D-T1c retains the baseline digest for an unframed Codex screen", async () => {
    const codex = ["history", "Implemented the change.", "\u203a Find and fix a bug in @filename",
      "  ? for shortcuts", "Context 72% used \u00b7 gpt-6.1-sol \u00b7 max"];
    const baseline = "18ee7dacfb484b9ffba8e9ff9d686ae58dcb7014c71ffccf07be695e8c5da356";
    expect(await fingerprintDormancySemanticState(codex)).toBe(baseline);
    expect(await fingerprintDormancySemanticState(codex.map(line => line.replace("72%", "73%"))))
      .toBe(baseline);
  });

  it("D-T1d retains all four legacy normalizers and the baseline digest", async () => {
    const legacy = ["history",
      "Opus 5 (high) | repo | CTX 36% | $12.18 | 3h39m | API 7.8m | PC",
      "5h 12% | 7d 69%!", "CC 2.1.220 | sid 293817cf | SK 50"];
    expect(await fingerprintDormancySemanticState(legacy))
      .toBe("d77583ef0cce811f4496760062418c650191ec9278951079247c8e3141c9276d");
    const codexA = ["Context 20% used \u00b7 remaining instructions"];
    const codexB = ["Context 21% used \u00b7 remaining instructions"];
    expect(await fingerprintDormancySemanticState(codexA))
      .toBe(await fingerprintDormancySemanticState(codexB));
    expect(await fingerprintDormancySemanticState(["Context 21% used \u00b7 changed instructions"]))
      .not.toBe(await fingerprintDormancySemanticState(codexB));
  });

  it("D-T1e reaches dormancy after 61 minutes of minute-by-minute clock-only redraws", async () => {
    let observation: ReturnType<typeof observeDormancyActivity> | undefined;
    for (let minute = 0; minute <= 61; minute += 1) {
      const footer = [MODERN_CLAUDE_FOOTER[0], `5h 29%! (${108 - minute}m) | sess ${minute}m | sid 7e420baf`, MODERN_CLAUDE_FOOTER[2]];
      const fingerprint = await fingerprintDormancySemanticState(claudeInputScreen(footer));
      observation = observeDormancyActivity(observation, minute * 1_000, 100, fingerprint,
        undefined, NOW + minute * 60_000);
    }
    const eligible = candidate({ processStatus: "working", processName: "claude.exe",
      lastActivityAt: observation!.lastActivityAt });
    expect(observation!.lastActivityAt).toBe(NOW);
    expect(resolveDormantAction(eligible, NOW + 61 * 60_000)).toBe("kill");

    const changed = observeDormancyActivity(observation, 62_000, 100,
      await fingerprintDormancySemanticState(claudeInputScreen(undefined, "The conversation has changed.")),
      undefined, NOW + 61 * 60_000);
    expect(resolveDormantAction({ ...eligible, lastActivityAt: changed.lastActivityAt }, NOW + 61 * 60_000))
      .toBe("none");
  });

  it.each([
    ["visible", { visible: true }],
    ["question/attention", { hasAttention: true }],
    ["waiting for input", { seat: sampleSeat("needs_answer") }],
    ["rate limited", { seat: sampleSeat("limit") }],
  ])("D-T1e protects %s even with a stale clock-only screen", async (_name, protectedState) => {
    const fingerprint = await fingerprintDormancySemanticState(claudeInputScreen());
    const first = observeDormancyActivity(undefined, 0, 100, fingerprint, undefined, NOW);
    const observed = observeDormancyActivity(first, 61_000, 100, fingerprint, undefined, NOW + 61 * 60_000);
    expect(resolveDormantAction(candidate({ ...protectedState, lastActivityAt: observed.lastActivityAt }),
      NOW + 61 * 60_000)).toBe("none");
  });

  it("D-T1e preserves working evidence in the raw footer before normalization", async () => {
    const idle = claudeInputScreen();
    const working = claudeInputScreen([...MODERN_CLAUDE_FOOTER, "Working (1m 2s \u00b7 esc to interrupt)"]);
    expect(await fingerprintDormancySemanticState(working))
      .toBe(await fingerprintDormancySemanticState(idle));
    const now = NOW + 61 * 60_000;
    const first = observeDormancyActivity(undefined, 0, 100,
      await fingerprintDormancySemanticState(idle), undefined, NOW);
    const observed = observeDormancyActivity(first, 61_000, 100,
      await fingerprintDormancySemanticState(working), undefined, now);
    expect(hasWorkingScreenEvidence(working)).toBe(true);
    expect(resolveDormantAction(candidate({ screenWorking: hasWorkingScreenEvidence(working),
      lastActivityAt: observed.lastActivityAt }), now)).toBe("none");
  });
});
