// @vitest-environment jsdom

import { act, Profiler, type ProfilerOnRenderCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatTranscript } from "../../src/components/dashboard/ChatTranscript";
import { ConversationTail } from "../../src/components/dashboard/ConversationTail";
import { SeatWorkLine } from "../../src/components/dashboard/SeatWorkLine";
import * as ui from "../../src/components/dashboard/DashboardUi";
import * as model from "../../src/components/dashboard/chatModel";
import * as linked from "../../src/components/dashboard/DashboardLinkedText";
import type { SemanticEventEnvelope } from "../../src/lib/livebrief";
import type { Seat, SeatKind } from "../../src/lib/seat";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { sampleSeat } from "../helpers/sampleSeat";

const originalHistory = useSettingsStore.getState().conversationHistoryMode;
let host: HTMLDivElement;
let root: Root;
const start = Date.UTC(2026, 11, 22, 10);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(start);
  useSettingsStore.setState({ conversationHistoryMode: "legacy" });
  useSessionAttentionStore.setState({ seatBySession: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useSettingsStore.setState({ conversationHistoryMode: originalHistory });
  useSessionAttentionStore.setState({ seatBySession: {} });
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
const line = () => host.querySelector(".cmux-dashboard-thinking")?.textContent;

function tell(kind: SeatKind, over: Partial<Seat> = {}, session = "session") {
  act(() => useSessionAttentionStore.setState(state => ({
    seatBySession: { ...state.seatBySession, [session]: sampleSeat(kind, over) },
  })));
}
const replying = (began: number | null, over: Partial<Seat> = {}) => ({ turn_active: true, turn_started_at: began, ...over });
const asked = (since: number) => ({ kind: "input" as const, since, count: 1, blocking: true });
const left = (shown: number | null, agents = 0): Seat["work"] => ({
  count: shown, shown, kinds: agents ? [{ kind: "subagent", count: agents }] : [],
});
function open(agentKind = "claude") {
  act(() => root.render(<SeatWorkLine sessionId="session" agentKind={agentKind} />));
}

it("counts the seconds from the start of the reply, also when opened in the middle, and stops at its end", () => {
  tell("working", replying(start - 185_000, { work: told(2) }));
  open();
  expect(line()).toBe("作業中 3分05秒・実行中の処理 2 件");
  tick(1_000);
  expect(line()).toBe("作業中 3分06秒・実行中の処理 2 件");
  tell("ended", { turn_ended_at: Date.now() });
  expect(line()).toBeUndefined();
  tick(60_000);
  expect(line()).toBeUndefined();
});

it("keeps the running reply beside an open Codex question until the reply ends", () => {
  const ask = { ...asked(start), blocking: false };
  tell("needs_answer", replying(start, { ask, work: left(null) }));
  open("codex");
  expect(line()).toBe("要回答 · 作業中");
  tell("needs_answer", replying(start, { ask, work: left(null, 1) }));
  expect(line()).toBe("要回答 · 作業中 · 処理を実行中");
  tell("needs_answer", { ask, turn_ended_at: start, work: left(null) });
  expect(line()).toBe("要回答");
});

it("keeps ticking in seconds past an hour of work, excluding a recorded wait", () => {
  tell("working", replying(start - 3_659_000, { turn_waited_ms: 60_000 }));
  open("grok");
  expect(line()).toBe("作業中 59分59秒");
  tick(1_000);
  expect(line()).toBe("作業中 1時間00分00秒");
  tick(1_000);
  expect(line()).toBe("作業中 1時間00分01秒");
});

it("says that an answer is awaited without a time and leaves the waits the backend counted out", () => {
  const began = start - 10_000;
  tell("working", replying(began));
  open();
  expect(line()).toBe("作業中 10秒");
  tell("needs_answer", replying(began, { ask: asked(Date.now()), work: told(1) }));
  expect(line()).toBe("要回答・実行中の処理 1 件");
  tick(90_000);
  tell("working", replying(began, { turn_waited_ms: 90_000 }));
  expect(line()).toBe("作業中 10秒");
  // The screen was loaded again: nothing here had to see the wait.
  act(() => root.render(null));
  open();
  tick(2_000);
  expect(line()).toBe("作業中 12秒");
  tell("working", replying(Date.now()));
  expect(line()).toBe("作業中 0秒");
});

it.each([
  ["claude", told(2), "作業中 0秒・実行中の処理 2 件"],
  ["claude-codex", told(1, 1), "作業中 0秒・実行中の処理 2 件"],
  ["claude", told(0), "作業中 0秒"],
  ["codex", left(null, 1), "作業中 0秒・処理を実行中"],
  ["codex", left(null), "作業中 0秒"],
  ["grok", left(null, 1), "作業中 0秒"],
  ["gemini", left(3), "作業中 0秒"],
] as const)("adds the work left of %s only as far as its records say", (agentKind, work, text) => {
  tell("working", replying(start, { work }));
  open(agentKind);
  expect(line()).toBe(text);
});

/** While a reply runs or waits the backend sends no number for Claude, only the kinds that are left. */
function told(agents: number, commands = 0): Seat["work"] {
  const kinds = [{ kind: "subagent" as const, count: agents }, { kind: "command" as const, count: commands }];
  return { count: null, shown: null, kinds: kinds.filter(item => item.count > 0) };
}

it("counts the kinds beside a question, and says only that work runs when a finished reply left no number", () => {
  tell("needs_answer", replying(start, { ask: asked(start), work: told(0) }));
  open();
  expect(line()).toBe("要回答");
  tell("needs_answer", replying(start, { ask: asked(start), work: told(0, 2) }));
  expect(line()).toBe("要回答・実行中の処理 2 件");
  tell("background", { turn_ended_at: start, work: told(0) });
  expect(line()).toBe("処理を実行中");
});

it("shows no seconds without a start, and only the work once the reply is over", () => {
  tell("working", replying(null));
  open("gemini");
  expect(line()).toBe("作業中");
  tell("background", { turn_ended_at: start, work: left(2) });
  open();
  expect(line()).toBe("実行中の処理 2 件");
  tick(5_000);
  expect(line()).toBe("実行中の処理 2 件");
  open("grok");
  expect(line()).toBeUndefined();
  for (const quiet of [{ dormant: true }, { done_marked: true }]) {
    tell("working", replying(start, quiet));
    open();
    expect(line()).toBeUndefined();
  }
});

it("updates only three clocks per second across six ordinary columns", () => {
  const scope = vi.spyOn(ui, "DashboardUiScope");
  const rows = vi.spyOn(model, "toChatTranscriptRows");
  const bubbles = vi.spyOn(linked, "DashboardLinkedText").mockImplementation(({ text }) => <>{text}</>);
  const updates: number[] = [];
  const render: ProfilerOnRenderCallback = (_, phase, duration) => {
    if (phase === "update") updates.push(duration);
  };
  for (let index = 0; index < 3; index++) tell("working", replying(start), String(index));
  act(() => root.render(<>
    {Array.from({ length: 6 }, (_, index) =>
      <Profiler key={index} id={String(index)} onRender={render}>
        <ChatTranscript compact tabId={String(index)} sessionId={String(index)} agentKind="claude" events={events}
          tail={<ConversationTail sessionId={String(index)} agentKind="claude" />} />
      </Profiler>)}
  </>));
  expect(host.querySelectorAll(".cmux-dashboard-thinking")).toHaveLength(3);
  expect(host.querySelectorAll(".cmux-dashboard-msg")).toHaveLength(6);
  expect(scope).toHaveBeenCalled();
  expect(rows).toHaveBeenCalled();
  expect(bubbles).toHaveBeenCalled();
  scope.mockClear();
  rows.mockClear();
  bubbles.mockClear();
  updates.length = 0;
  for (let second = 1; second <= 5; second++) {
    tick(1_000);
    expect(Array.from(host.querySelectorAll("[data-reply-elapsed]"), node => node.textContent))
      .toEqual(Array(3).fill(" " + second + "秒"));
    expect(updates).toHaveLength(3 * second);
  }
  expect(scope).not.toHaveBeenCalled();
  expect(rows).not.toHaveBeenCalled();
  expect(bubbles).not.toHaveBeenCalled();
});
