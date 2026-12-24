// @vitest-environment jsdom

import { act, Profiler, type ProfilerOnRenderCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { readSessionStatusSignals } from "../../src/lib/sessionStatusSignals";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { ChatTranscript } from "../../src/components/dashboard/ChatTranscript";
import * as ui from "../../src/components/dashboard/DashboardUi";
import * as model from "../../src/components/dashboard/chatModel";
import * as linked from "../../src/components/dashboard/DashboardLinkedText";
import type { SemanticEventEnvelope } from "../../src/lib/livebrief";

const originalHistory = useSettingsStore.getState().conversationHistoryMode;
let host: HTMLDivElement;
let root: Root;
const start = Date.UTC(2026, 11, 22, 10);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(start);
  useSettingsStore.setState({ conversationHistoryMode: "legacy" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useSettingsStore.setState({ conversationHistoryMode: originalHistory });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tick(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}

const events: SemanticEventEnvelope[] = [{
  eventId: "old", sourceRevision: 1, sourceByteStart: 0, sourceByteEnd: 1,
  occurredAt: start - 7_200_000, kind: { type: "userMessage", kind: "taskStart", text: "old request", digest: "old request" },
}];
const thinking = () => host.querySelector(".cmux-dashboard-thinking")?.textContent;

it("starts only on an observed idle-to-work change, never from an old message or output", () => {
  function show(displayState: "idle" | "running" | "done" | "unknown" | "needsHuman", tabId = "tab", visible = true) {
    act(() => root.render(<ChatTranscript compact tabId={tabId} sessionId="session" events={events}
      displayState={displayState} lastOutputAt={start - 3_600_000} archiveVisible={visible} />));
  }
  show("running");
  tick(2_000);
  expect(thinking()).toBe("考え中…");
  show("idle");
  show("running");
  expect(thinking()).toBe("考え中 0秒");
  tick(9_000);
  show("running");
  expect(thinking()).toBe("考え中 9秒");
  show("running", "tab", false);
  tick(56_000);
  expect(thinking()).toBe("考え中 9秒");
  show("running");
  expect(thinking()).toBe("考え中 1分05秒");
  show("needsHuman");
  expect(thinking()).toBeUndefined();
  tick(120_000);
  show("running");
  tick(2_000);
  expect(thinking()).toBe("考え中 1分07秒");
  show("done");
  expect(thinking()).toBeUndefined();
  expect(host.textContent).not.toContain("かかった時間");
  show("running");
  expect(thinking()).toBe("考え中 0秒");
  show("running", "other");
  expect(thinking()).toBe("考え中…");
  show("unknown");
  show("running");
  expect(thinking()).toBe("考え中…");
});

function showColumn(turnStartedAt: number | null, {
  agentKind = "codex", tab = "seat", turnState = "active", waiting = false, sent, background = false,
}: {
  agentKind?: "codex" | "claude"; tab?: string; turnState?: "active" | "complete" | "idle";
  waiting?: boolean; sent?: number; background?: boolean;
} = {}) {
  const now = Date.now();
  const sessionId = "session-" + tab;
  const card = {
    tab: { id: tab, sessionId, agentKind, type: "terminal" }, workspace: { name: "test" },
    label: tab, paneIndex: 0, tabIndex: 0, agentKind, telemetryHealth: "live", now, dashboardSentAt: sent,
    statusSignals: readSessionStatusSignals({ health: "fresh" }),
    brief: {
      ptySessionId: sessionId, agentKind, telemetryHealth: "live", lastSuccessfulReadAt: now,
      operationalState: waiting ? "needsHuman" : "running", lastEventAt: turnStartedAt,
      autonomy: { turnState, turnStartedAt, openToolCount: 0, armedBackgroundCount: background ? 1 : 0 },
    },
  } as DashboardCardModel;
  const commits: (string | undefined)[] = [];
  act(() => root.render(<Profiler id="column" onRender={() => { commits.push(thinking()); }}>
    <ChatColumn key={tab} card={card} events={events} now={now} active pinned={false} dragging={false}
      dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
      onActivate={vi.fn()} onTogglePin={vi.fn()} onClose={vi.fn()} onFocusComposer={vi.fn()}
      onJump={vi.fn()} onReorderKeyDown={vi.fn()} />
  </Profiler>));
  return commits;
}

it.each(["claude", "codex"] as const)("recovers the active %s turn after opening, switching seats or reopening", agentKind => {
  const at = start - 65_000;
  showColumn(at, { agentKind });
  expect(thinking()).toBe("考え中 1分05秒");
  showColumn(start, { tab: "other", agentKind });
  expect(thinking()).toBe("考え中 0秒");
  tick(4_000);
  showColumn(at, { agentKind });
  expect(thinking()).toBe("考え中 1分09秒");
  act(() => root.render(null));
  tick(3_000);
  showColumn(at, { agentKind });
  expect(thinking()).toBe("考え中 1分12秒");
});

it("preserves observed waits across a transient completion of the same turn", () => {
  const at = start - 9_000;
  showColumn(at);
  showColumn(at, { waiting: true });
  expect(thinking()).toBeUndefined();
  tick(90_000);
  showColumn(at);
  expect(thinking()).toBe("考え中 9秒");
  showColumn(at, { turnState: "complete" });
  expect(thinking()).toBeUndefined();
  tick(2_000);
  showColumn(at);
  expect(thinking()).toBe("考え中 11秒");
  showColumn(Date.now());
  expect(thinking()).toBe("考え中 0秒");
});

it("subtracts only time seen waiting, including before closing the column", () => {
  const at = start - 15_000;
  const tab = "paused";
  showColumn(at, { tab });
  showColumn(at, { tab, waiting: true });
  tick(4_000);
  act(() => root.render(null));
  tick(7_000);
  showColumn(at, { tab, waiting: true });
  expect(thinking()).toBeUndefined();
  tick(5_000);
  showColumn(at, { tab });
  expect(thinking()).toBe("考え中 22秒");
  act(() => root.render(null));
  tick(3_000);
  showColumn(at, { tab });
  expect(thinking()).toBe("考え中 25秒");
  showColumn(at, { tab: "no-wait" });
  expect(thinking()).toBe("考え中 34秒");
});

it("continues the same 65-second turn on an additional instruction, including after reopening", () => {
  const at = start - 65_000;
  const tab = "steer";
  showColumn(at, { tab });
  expect(thinking()).toBe("考え中 1分05秒");
  const commits = showColumn(at, { tab, sent: start });
  expect(thinking()).toBe("考え中 1分05秒");
  expect(commits).not.toContain("考え中 0秒");
  tick(3_000);
  showColumn(at, { tab, sent: Date.now() });
  expect(thinking()).toBe("考え中 1分08秒");
  act(() => root.render(null));
  tick(1_000);
  showColumn(at, { tab, sent: start + 3_000 });
  expect(thinking()).toBe("考え中 1分09秒");
  showColumn(start + 3_000, { tab, sent: start + 3_000 });
  expect(thinking()).toBe("考え中 1秒");
});

it("subtracts only the wait when an answer is sent during a pending question", () => {
  const at = start - 65_000;
  const tab = "question";
  showColumn(at, { tab });
  showColumn(at, { tab, waiting: true });
  tick(12_000);
  const sent = Date.now();
  showColumn(at, { tab, waiting: true, sent });
  expect(thinking()).toBeUndefined();
  tick(3_000);
  showColumn(at, { tab, sent });
  expect(thinking()).toBe("考え中 1分05秒");
  tick(2_000);
  expect(thinking()).toBe("考え中 1分07秒");
});

it("keeps the observed start on an addition without a record", () => {
  showColumn(null, { turnState: "idle" });
  showColumn(null);
  tick(65_000);
  showColumn(null, { sent: Date.now() });
  expect(thinking()).toBe("考え中 1分05秒");
});

it.each(["idle", "done", "stopped", "error"] as const)("starts at zero from the first commit after %s", state => {
  const show = (displayState: typeof state | "running", sent?: number) => {
    const commits: (string | undefined)[] = [];
    act(() => root.render(<Profiler id="column" onRender={() => { commits.push(thinking()); }}>
      <ChatTranscript compact sessionId={state} events={events} displayState={displayState}
        turnStartedAt={start - 65_000} dashboardSentAt={sent} />
    </Profiler>));
    return commits;
  };
  show("running");
  expect(thinking()).toBe("考え中 1分05秒");
  show(state);
  expect(thinking()).toBeUndefined();
  const commits = show("running", start);
  expect(commits.length).toBeGreaterThan(0);
  expect(commits.every(text => text === "考え中 0秒")).toBe(true);
  tick(1_000);
  show("running", start);
  expect(thinking()).toBe("考え中 1秒");
});

it("never commits the previous clock on a fresh send, even before the new turn replaces the old brief", () => {
  const old = start - 65_000;
  showColumn(old);
  expect(thinking()).toBe("考え中 1分05秒");
  showColumn(old, { turnState: "complete" });
  expect(showColumn(old, { sent: start })).not.toContain("考え中 1分05秒");
  expect(thinking()).toBe("考え中 0秒");
  tick(3_000);
  expect(thinking()).toBe("考え中 3秒");
  showColumn(start + 1_000, { sent: start });
  expect(thinking()).toBe("考え中 2秒");
  showColumn(start + 1_000, { turnState: "idle", sent: start });
  expect(thinking()).toBeUndefined();
  const sent = Date.now();
  const commits = showColumn(start + 1_000, { sent });
  expect(commits.length).toBeGreaterThan(0);
  expect(commits.every(text => text === "考え中 0秒")).toBe(true);
  tick(1_000);
  showColumn(start + 1_000, { sent });
  expect(thinking()).toBe("考え中 1秒");
});

it("rejects invalid or inactive record times and falls back to an observed start only", () => {
  for (const at of [null, NaN, -1, start + 1_000, start / 1_000, start * 1_000]) {
    showColumn(at);
    expect(thinking()).toBe("考え中…");
  }
  showColumn(start - 60_000, { turnState: "complete", background: true });
  expect(thinking()).toBe("考え中…");
  showColumn(null, { turnState: "idle" });
  showColumn(start / 1_000);
  tick(2_000);
  expect(thinking()).toBe("考え中 2秒");
  showColumn(start - 10_000);
  expect(thinking()).toBe("考え中 12秒");
});

it("updates only three clocks per second across six ordinary columns", () => {
  const scope = vi.spyOn(ui, "DashboardUiScope");
  const rows = vi.spyOn(model, "toChatTranscriptRows");
  const bubbles = vi.spyOn(linked, "DashboardLinkedText").mockImplementation(({ text }) => <>{text}</>);
  const updates: number[] = [];
  const render: ProfilerOnRenderCallback = (_, phase, duration) => {
    if (phase === "update") updates.push(duration);
  };
  const show = (active: number) => act(() => root.render(<>
    {Array.from({ length: 6 }, (_, index) =>
      <Profiler key={index} id={String(index)} onRender={render}>
        <ChatTranscript compact tabId={String(index)} events={events} displayState={index < active ? "running" : "idle"}
          turnStartedAt={index < active ? start : undefined} />
      </Profiler>)}
  </>));
  show(0);
  show(3);
  expect(host.querySelectorAll(".cmux-dashboard-thinking")).toHaveLength(3);
  expect(host.querySelectorAll(".cmux-dashboard-msg")).toHaveLength(6);
  expect(scope).toHaveBeenCalled();
  expect(rows).toHaveBeenCalled();
  expect(bubbles).toHaveBeenCalled();
  scope.mockClear();
  rows.mockClear();
  bubbles.mockClear();
  updates.length = 0;
  const ms: number[] = [];
  for (let second = 1; second <= 5; second++) {
    const before = performance.now();
    tick(1_000);
    ms.push(performance.now() - before);
    expect(Array.from(host.querySelectorAll("[data-reply-elapsed]"), node => node.textContent))
      .toEqual(Array(3).fill(" " + second + "秒"));
    expect(updates).toHaveLength(3 * second);
  }
  expect(scope).not.toHaveBeenCalled();
  expect(rows).not.toHaveBeenCalled();
  expect(bubbles).not.toHaveBeenCalled();
  console.info("reply elapsed six columns", JSON.stringify({ seconds: ms.length, parentRenders: 0, rowRenders: 0,
    clockRenders: updates.length, wallTimeMs: ms, renderTimeMs: updates }));
});
