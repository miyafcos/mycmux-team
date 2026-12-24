// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation, currentQuestionState } from "../../src/components/terminal/TrialConversation";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { WireConversationStatus, WireNotice, WireRequest } from "../../src/lib/agentWireTypes";
import { LauncherCoveredContext } from "../../src/lib/tabAccounts";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { retainTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";

// C3f1 stage review, round 3 (C3D/C3f1-stage-r3-fix-plan.md, screen group), through the real store and the real
// view: F1A3-12 (the store counts the blocks a status read brought), 13 (a waiting question stops "answering"),
// 15 (the ends it saw stay when the view lost the right to act), 19 (the time a notice came, even when it came before
// the first status read ended) and 20 (the deadline asks the store whether the question can still be answered).

const native = vi.hoisted(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  return { invoke: vi.fn(), listen: vi.fn() };
});
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false, invoke: native.invoke, Channel: class {}, convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", async original => ({ ...await original<object>(), listen: native.listen }));

class FakeIntersection {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// One subscription per test: the store keeps the last notices it heard, and the next test's status would replay them.
let subscriptions = 0;
const ref = { tabId: "trial-tab", threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const projection: AgentWireTabProjection = { tabId: ref.tabId, allocation: "synthetic-owner", place, activity: "turning", hasHistory: false };
const prefs = { model: null, effort: null, mode: null };
const status = (sequence: number, fields: Partial<WireConversationStatus> = {}): WireConversationStatus => ({
  conversation: ref, cwd: "/fixture", sequence: String(sequence), activity: "turning", activeTurnId: "T", lastTurn: null,
  pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
  configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null },
  tokenUsage: null, ...fields,
});
const notice = (sequence: number, turnId: string | null, fields: object) => ({ generation: ref.generation, threadId: ref.threadId,
  subscriptionId: ref.subscriptionId, turnId, sequence: String(sequence), ...fields }) as WireNotice;
const finished = (name: string) => ({ name: "commandExecution", status: "completed", command: "npm test " + name, cwd: null, output: "out", exitCode: "0", changes: [] });
const running = (name: string) => ({ name: "commandExecution", status: "inProgress", command: "npm test " + name, cwd: null, output: null, exitCode: null, changes: [] });

let host: HTMLDivElement;
let root: Root;
let current: WireConversationStatus | { activity: string; hasHistory: boolean; draft: string };
let gate: Promise<void> | null;
let callbacks: ((event: { payload: WireNotice }) => void)[];
let stop: () => void;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ref.subscriptionId = "subscription-" + ++subscriptions;
  gate = null;
  vi.stubGlobal("IntersectionObserver", FakeIntersection);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media, media: query }));
  window.matchMedia = globalThis.matchMedia;
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  callbacks = [];
  native.listen.mockImplementation(async (_name: string, callback: (event: { payload: WireNotice }) => void) => { callbacks.push(callback); return () => {}; });
  native.invoke.mockImplementation(async (_command: string, args: { request: { action: string } }) => {
    if (args.request.action === "placement") return { generation: "boot", revision: "1", tabs: [projection] };
    if (args.request.action === "closedTab") return null;
    if (args.request.action === "conversation") {
      await gate;
      return { draft: "", hasHistory: false, verifiedVersion: true, ...current };
    }
    return null;
  });
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null, selection: {}, accountSwitch: undefined });
  useDashboardViewStore.getState().close();
  host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  stop?.();
  host.remove();
  useDashboardViewStore.getState().close();
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null, accountSwitch: undefined });
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function open() {
  await act(async () => { stop = retainTrialWindow(); });
  await act(async () => root.render(<LauncherCoveredContext.Provider value={false}>
    <TrialConversation tab={projection} />
  </LauncherCoveredContext.Provider>));
}
const entry = () => useTrialConversationStore.getState().entries[ref.tabId]!;
const folds = () => Array.from(host.querySelectorAll("[data-trial-fold^='turn:'] > button"), button => button.textContent);
const send = (payload: WireNotice) => act(async () => callbacks[0]!({ payload }));
const article = (id: string) => Array.from(host.querySelectorAll<HTMLElement>("[data-trial-item]")).find(item => item.dataset.trialItem === JSON.stringify(["T", id]))!;
const marks = () => Array.from(host.querySelectorAll("article[data-trial-role='assistant'] [data-trial-markdown]"), item => item.hasAttribute("data-streaming"));

const question = (): WireRequest => ({
  itemId: "item-1", requestId: "request-1", type: "question", questions: [{
    id: "q0", header: "項目", question: "どれにしますか", isSecret: false, isOther: true,
    options: [{ label: "甲", description: "一つ目" }, { label: "乙", description: "二つ目" }],
  }],
});

// ---------------------------------------------------------------- F1A3-12

it("F1A3-12 counts the blocks of a message again when a status read brings more of it, and does not fade them", async () => {
  const text = (blocks: number) => Array.from({ length: blocks }, (_, index) => "ブロック " + (index + 1)).join("\n\n");
  const snapshot = (blocks: number, sequence: string) => [{ sequence, position: "1", turnId: "T", itemId: "r", role: "assistant" as const, text: text(blocks), completed: false, truncated: false }];
  current = status(10, { snapshotText: snapshot(1, "1") });
  await open();
  expect(entry().live!.items.map(item => item.restoredBlocks)).toEqual([1]);
  // The window was away: the next status read has three blocks of the same message.
  current = status(20, { snapshotText: snapshot(3, "15") });
  await send(notice(30, "T", { kind: "messageDelta", itemId: "r", text: "." }));
  expect(entry().live!.items.map(item => [item.text.split("\n\n").length, item.restoredBlocks])).toEqual([[3, 3]]);
  expect(host.querySelectorAll("article[data-trial-role='assistant'] [data-trial-markdown] > *")).toHaveLength(3);
  expect(marks()).toEqual([false]);
  // What the live message adds after the read fades.
  await send(notice(21, "T", { kind: "messageDelta", itemId: "r", text: "\n\nブロック 4" }));
  expect(entry().live!.items.map(item => item.restoredBlocks)).toEqual([3]);
  expect(marks()).toEqual([true]);
});

// ---------------------------------------------------------------- F1A3-13

it("F1A3-13 draws the unfinished tools alone and marks no flow while a question waits, though the activity is still turning", async () => {
  current = status(10, {
    pending: [question()],
    snapshotNotices: [notice(1, "T", { kind: "toolStarted", itemId: "a", tool: running("a") }), notice(2, "T", { kind: "toolStarted", itemId: "b", tool: running("b") })],
  });
  await open();
  expect(entry().live!.status.activity).toBe("turning");
  expect(folds()).toEqual(["返答待ち"]);
  await send(notice(11, "T", { kind: "messageDelta", itemId: "r", text: "一つ目\n\n二つ目" }));
  expect(host.querySelectorAll("[data-trial-fold^='tools:']")).toHaveLength(0);
  for (const id of ["a", "b"]) expect(article(id).closest("[hidden]")).not.toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".trial-turn > button")!.click());
  for (const id of ["a", "b"]) expect(article(id).closest("[hidden]")).toBeNull();
  expect(host.querySelectorAll(".trial-live-shine")).toHaveLength(0);
  expect(marks()).toEqual([false]);
});

it("F1A3-13 folds the two running tools and marks the flow when no question waits (the control)", async () => {
  current = status(10, {
    snapshotNotices: [notice(1, "T", { kind: "toolStarted", itemId: "a", tool: running("a") }), notice(2, "T", { kind: "toolStarted", itemId: "b", tool: running("b") })],
  });
  await open();
  await send(notice(11, "T", { kind: "messageDelta", itemId: "r", text: "一つ目\n\n二つ目" }));
  expect(host.querySelectorAll("[data-trial-fold^='tools:']")).toHaveLength(1);
  expect(marks()).toEqual([true]);
});

// ---------------------------------------------------------------- F1A3-15

it("F1A3-15 keeps a finished turn folded after the view loses the right to act on the conversation", async () => {
  current = status(10, {
    activity: "ready", activeTurnId: null, lastTurn: { turnId: "T", status: "completed" },
    snapshotText: [
      { sequence: "1", position: "1", turnId: "T", itemId: "u", role: "user", text: "依頼", completed: true, truncated: false },
      { sequence: "5", position: "5", turnId: "T", itemId: "r", role: "assistant", text: "応答", completed: true, truncated: false },
    ],
    snapshotNotices: [notice(2, "T", { kind: "toolCompleted", itemId: "a", tool: finished("a") }), notice(3, "T", { kind: "toolCompleted", itemId: "b", tool: finished("b") })],
  });
  await open();
  expect(entry().ownsLive).toBe(true);
  expect(folds()).toEqual(["作業の記録"]);
  // The next status read says the conversation is not ours (it stopped): the rows and the ends stay in the store.
  current = { activity: "stopped", hasHistory: false, draft: "" };
  await send(notice(30, "T2", { kind: "messageDelta", itemId: "x", text: "." }));
  expect(entry().ownsLive).toBe(false);
  expect(folds()).toEqual(["作業の記録"]);
});

// ---------------------------------------------------------------- F1A3-19

it("F1A3-19 gives a turn the time of the notices that came while the first status read was on its way", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 2_000_000 });
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  current = status(10, { activity: "ready", activeTurnId: null });
  await open();
  await act(async () => {});
  expect(entry().ownsLive).toBeUndefined();
  // The turn starts and works while the read is still on its way: the notices are kept with the time they came.
  await send(notice(11, "T", { kind: "turnStarted" }));
  await send(notice(12, "T", { kind: "toolCompleted", itemId: "a", tool: finished("a") }));
  await send(notice(13, "T", { kind: "toolCompleted", itemId: "b", tool: finished("b") }));
  await send(notice(14, "T", { kind: "messageCompleted", itemId: "r", role: "assistant", text: "応答" }));
  // The read ends later: applying the notices must not make that moment their time.
  vi.setSystemTime(2_003_000);
  await act(async () => { release(); await gate; });
  expect(entry().ownsLive).toBe(true);
  expect(entry().live!.status.activeTurnId).toBe("T");
  expect(entry().turnTimes?.T?.start).toBe(2_000_000);
  vi.setSystemTime(2_005_000);
  await send(notice(15, "T", { kind: "turnCompleted", status: "completed" }));
  expect(entry().turnTimes?.T).toEqual({ start: 2_000_000, end: 2_005_000 });
  expect(folds()).toEqual(["かかった時間 5秒"]);
});

// ---------------------------------------------------------------- F1A3-20

const radios = () => Array.from(host.querySelectorAll<HTMLInputElement>(".trial-conversation__request input[type=radio]"));
const progress = () => host.querySelector(".trial-request__progress")?.textContent;
const twoQuestions = (): WireRequest => ({
  itemId: "item-1", requestId: "request-1", type: "question", questions: [0, 1].map(index => ({
    id: "q" + index, header: "項目 " + (index + 1), question: "どれにしますか " + (index + 1), isSecret: false, isOther: true,
    options: [{ label: "甲 " + index, description: "一つ目" }, { label: "乙 " + index, description: "二つ目" }],
  })),
});
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

const reasons: [string, () => void][] = [
  ["checking", () => useTrialConversationStore.setState(s => ({ entries: { ...s.entries, [ref.tabId]: { ...s.entries[ref.tabId], checking: true } } }))],
  ["busy", () => useTrialConversationStore.setState(s => ({ entries: { ...s.entries, [ref.tabId]: { ...s.entries[ref.tabId], busy: true } } }))],
  ["closing", () => useTrialConversationStore.setState(s => ({ entries: { ...s.entries, [ref.tabId]: { ...s.entries[ref.tabId], closing: true } } }))],
  ["accountSwitch", () => useTrialConversationStore.setState({ accountSwitch: "operation-1" })],
  ["not ready", () => useTrialConversationStore.setState({ ready: false })],
  ["activity unknown", () => useTrialConversationStore.setState(s => {
    const live = s.entries[ref.tabId]!.live!;
    return { entries: { ...s.entries, [ref.tabId]: { ...s.entries[ref.tabId], live: { ...live, status: { ...live.status, activity: "unknown" as const } } } } };
  })],
];

for (const [name, change] of reasons) {
  it(`F1A3-20 does not move to the next question when the store says ${name} before the screen is drawn again`, async () => {
    current = status(10, { pending: [twoQuestions()] });
    await open();
    expect(progress()).toBe("1/2");
    vi.useFakeTimers();
    act(() => radios()[0]!.click());
    wait(100);
    // The store changes and the deadline falls in the same turn of the loop, before React draws.
    act(() => {
      change();
      vi.advanceTimersByTime(100);
    });
    expect(progress()).toBe("1/2");
    wait(500);
    expect(progress()).toBe("1/2");
  });
}

it("F1A3-20 moves to the next question when nothing in the store changed (the control)", async () => {
  current = status(10, { pending: [twoQuestions()] });
  await open();
  vi.useFakeTimers();
  act(() => radios()[0]!.click());
  wait(200);
  expect(progress()).toBe("2/2");
});

it("F1A3-20 reads from the store whether the question is asked and can be answered, including a confirmation it needs", async () => {
  current = status(10, { pending: [twoQuestions()] });
  await open();
  expect(currentQuestionState(ref.tabId, "request-1")).toMatchObject({ asked: true, enabled: true });
  expect(currentQuestionState(ref.tabId, "request-2")).toMatchObject({ asked: false, enabled: false });
  act(() => useTrialConversationStore.setState(s => {
    const live = s.entries[ref.tabId]!.live!;
    const pending = live.status.pending.map(request => ({ ...request, needsConfirmation: true }));
    return { entries: { ...s.entries, [ref.tabId]: { ...s.entries[ref.tabId], live: { ...live, status: { ...live.status, pending } } } } };
  }));
  expect(currentQuestionState(ref.tabId, "request-1")).toMatchObject({ asked: true, enabled: false });
});
