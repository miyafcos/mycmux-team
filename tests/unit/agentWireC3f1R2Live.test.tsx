// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation, TrialRequestCard } from "../../src/components/terminal/TrialConversation";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { WireAnswer, WireConversationStatus, WireNotice, WireRequest } from "../../src/lib/agentWireTypes";
import { LauncherCoveredContext } from "../../src/lib/tabAccounts";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { editTrialQuestion, retainTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";

// C3f1 stage review, round 2 (C3D/C3f1-stage-r2-fix-plan.md, screen group), through the real store and the real
// view: F1A2-15 (a time only for a turn whose start and end were heard as notices), F1A2-07 (a row remembers how
// it first came), F1A2-17 and F1B2-01 (what really covers the pane), F1A2-18 and F1B2-14 (the deadline reads the
// store as it is now) and F1B2-15 (a digit outside the panel is left alone).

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
  static all: FakeIntersection[] = [];
  observed = new Set<Element>();
  constructor(public callback: IntersectionObserverCallback) { FakeIntersection.all.push(this); }
  observe(element: Element) { this.observed.add(element); }
  unobserve(element: Element) { this.observed.delete(element); }
  disconnect() { this.observed.clear(); }
  show(element: Element, isIntersecting: boolean) {
    this.callback([{ target: element, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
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
const tool = (name: string) => ({ name: "commandExecution", status: "completed", command: "npm test " + name, cwd: null, output: "out", exitCode: "0", changes: [] });

let host: HTMLDivElement;
let root: Root;
let current: WireConversationStatus;
let callbacks: ((event: { payload: WireNotice }) => void)[];
let stop: () => void;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  FakeIntersection.all = [];
  ref.subscriptionId = "subscription-" + ++subscriptions;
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
    if (args.request.action === "conversation") return { ...current, draft: "", hasHistory: false, verifiedVersion: true };
    return null;
  });
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null, selection: {} });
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
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null });
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function open(covered = false) {
  await act(async () => { stop = retainTrialWindow(); });
  await act(async () => root.render(<LauncherCoveredContext.Provider value={covered}>
    <TrialConversation tab={projection} />
  </LauncherCoveredContext.Provider>));
}

// ---------------------------------------------------------------- F1A2-15

const folds = () => Array.from(host.querySelectorAll("[data-trial-fold^='turn:'] > button"), button => button.textContent);

it("F1A2-15 shows a time only for a turn whose start and end both came as notices, not for one known from a snapshot", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
  current = status(10, {
    snapshotText: [
      { sequence: "1", position: "1", turnId: "T", itemId: "u", role: "user", text: "依頼", completed: true, truncated: false },
      { sequence: "5", position: "5", turnId: "T", itemId: "r", role: "assistant", text: "応答", completed: true, truncated: false },
    ],
    snapshotNotices: [notice(2, "T", { kind: "toolCompleted", itemId: "a", tool: tool("a") }), notice(3, "T", { kind: "toolCompleted", itemId: "b", tool: tool("b") })],
  });
  await open();
  expect(host.querySelector("[data-trial-item]")).not.toBeNull();
  expect(folds()).toEqual(["考え中"]);
  // T was running when the view first asked: it ends a minute later, and no time is written for it.
  vi.setSystemTime(1_060_000);
  await act(async () => callbacks[0]!({ payload: notice(11, "T", { kind: "turnCompleted", status: "completed" }) }));
  expect(folds()).toEqual(["作業の記録"]);
  // T2 starts and ends as notices: its time is written.
  vi.setSystemTime(1_061_000);
  await act(async () => callbacks[0]!({ payload: notice(12, "T2", { kind: "turnStarted" }) }));
  await act(async () => callbacks[0]!({ payload: notice(13, "T2", { kind: "toolCompleted", itemId: "a2", tool: tool("a2") }) }));
  await act(async () => callbacks[0]!({ payload: notice(14, "T2", { kind: "toolCompleted", itemId: "b2", tool: tool("b2") }) }));
  await act(async () => callbacks[0]!({ payload: notice(15, "T2", { kind: "messageCompleted", itemId: "r2", role: "assistant", text: "応答 2" }) }));
  vi.setSystemTime(1_066_000);
  await act(async () => callbacks[0]!({ payload: notice(16, "T2", { kind: "turnCompleted", status: "completed" }) }));
  expect(folds()).toEqual(["作業の記録", "かかった時間 5秒"]);
});

// ---------------------------------------------------------------- F1A2-07

it("F1A2-07 remembers how many blocks a row had when it came by a snapshot, and gives a row of a notice none", async () => {
  current = status(10, {
    snapshotText: [{ sequence: "1", position: "1", turnId: "T", itemId: "r", role: "assistant", text: "一つ目\n\n二つ目", completed: false, truncated: false }],
  });
  await open();
  const items = () => useTrialConversationStore.getState().entries[ref.tabId]!.live!.items;
  expect(items().map(item => item.restoredBlocks)).toEqual([2]);
  // A row that first comes as a notice after that is not restored, and the restored one keeps its count as it grows.
  await act(async () => callbacks[0]!({ payload: notice(11, "T", { kind: "messageDelta", itemId: "r", text: "\n\n三つ目" }) }));
  await act(async () => callbacks[0]!({ payload: notice(12, "T", { kind: "messageDelta", itemId: "n", text: "新しい" }) }));
  expect(items().map(item => [item.id, item.restoredBlocks ?? 0])).toEqual([[JSON.stringify(["T", "r"]), 2], [JSON.stringify(["T", "n"]), 0]]);
  // The restored message fades only from its third block on; the new one fades from its first.
  const marks = Array.from(host.querySelectorAll("article[data-trial-role='assistant'] [data-trial-markdown]"), item => item.hasAttribute("data-streaming"));
  expect(marks).toEqual([true, true]);
});

// ---------------------------------------------------------------- F1A2-17, F1B2-01, F1A2-18, F1B2-14

const questions = (count: number): WireRequest => ({
  itemId: "item-1", requestId: "request-1", type: "question", questions: Array.from({ length: count }, (_, index) => ({
    id: "q" + index, header: "項目 " + (index + 1), question: "どれにしますか " + (index + 1), isSecret: false, isOther: true,
    options: [{ label: "甲 " + index, description: "一つ目" }, { label: "乙 " + index, description: "二つ目" }],
  })),
});
const radios = () => Array.from(host.querySelectorAll<HTMLInputElement>(".trial-conversation__request input[type=radio]"));
const progress = () => host.querySelector(".trial-request__progress")?.textContent;
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("F1A2-17 cancels the move to the next question when the dashboard covers the pane, and moves again on a new choice after it closes", async () => {
  current = status(10, { pending: [questions(3)] });
  await open();
  expect(progress()).toBe("1/3");
  vi.useFakeTimers();
  act(() => radios()[0]!.click());
  wait(100);
  act(() => useDashboardViewStore.getState().openView());
  wait(500);
  expect(progress()).toBe("1/3");
  // A choice made while it is covered reserves nothing.
  act(() => radios()[1]!.click());
  wait(500);
  expect(progress()).toBe("1/3");
  act(() => useDashboardViewStore.getState().close());
  wait(500);
  expect(progress()).toBe("1/3");
  act(() => radios()[0]!.click());
  wait(200);
  expect(progress()).toBe("2/3");
});

it("F1B2-01 cancels the move when the workspace-creation screen (the launcher cover) covers the pane", async () => {
  current = status(10, { pending: [questions(3)] });
  await open();
  vi.useFakeTimers();
  act(() => radios()[0]!.click());
  wait(100);
  act(() => root.render(<LauncherCoveredContext.Provider value><TrialConversation tab={projection} /></LauncherCoveredContext.Provider>));
  wait(500);
  expect(progress()).toBe("1/3");
  act(() => root.render(<LauncherCoveredContext.Provider value={false}><TrialConversation tab={projection} /></LauncherCoveredContext.Provider>));
  act(() => radios()[1]!.click());
  wait(200);
  expect(progress()).toBe("2/3");
});

it("F1A2-17 lets the conversation placed in the dashboard move on even though the launcher cover is on", async () => {
  current = status(10, { pending: [questions(3)] });
  await act(async () => { stop = retainTrialWindow(); });
  await act(async () => root.render(<LauncherCoveredContext.Provider value>
    <TrialConversation tab={projection} placement="dashboard" />
  </LauncherCoveredContext.Provider>));
  vi.useFakeTimers();
  act(() => radios()[0]!.click());
  wait(200);
  expect(progress()).toBe("2/3");
});

it("F1B2-01 stops the shine of the pane while it is covered by the launcher cover, and plays it again after", async () => {
  current = status(10);
  await open();
  const shine = () => host.querySelector<HTMLElement>(".trial-live-shine")!;
  const watched = (element: Element) => FakeIntersection.all.some(observer => observer.observed.has(element));
  const element = shine();
  const state = () => element.style.getPropertyValue("--visible-animation-state");
  const intersect = () => act(() => FakeIntersection.all.find(observer => observer.observed.has(element))!.show(element, true));
  expect(watched(element)).toBe(true);
  intersect();
  expect(state()).toBe("running");
  await act(async () => root.render(<LauncherCoveredContext.Provider value><TrialConversation tab={projection} /></LauncherCoveredContext.Provider>));
  expect(shine()).toBe(element);
  expect([watched(element), state()]).toEqual([false, "paused"]);
  await act(async () => root.render(<LauncherCoveredContext.Provider value={false}><TrialConversation tab={projection} /></LauncherCoveredContext.Provider>));
  expect(watched(element)).toBe(true);
  intersect();
  expect(state()).toBe("running");
});

it("F1A2-18 and F1B2-14 do not move on with an answer that the shared store has already changed, even before the screen is drawn again", async () => {
  current = status(10, { pending: [questions(3)] });
  await open();
  vi.useFakeTimers();
  act(() => radios()[0]!.click());
  wait(100);
  // The answer changes in the store and the deadline falls in the same turn of the loop, before React draws.
  act(() => {
    editTrialQuestion(ref.tabId, ref, "request-1", "q0", { other: false, text: "乙 0" });
    vi.advanceTimersByTime(100);
  });
  expect(progress()).toBe("1/3");
  wait(500);
  expect(progress()).toBe("1/3");
  expect(radios().map(item => item.checked)).toEqual([false, true]);
});

// ---------------------------------------------------------------- F1B2-15

it("F1B2-15 leaves a digit key alone when the focus is on a page element outside the panel", () => {
  const answers: WireAnswer[] = [];
  vi.useFakeTimers();
  const outside = document.createElement("div");
  outside.tabIndex = 0;
  document.body.append(outside);
  try {
    act(() => root.render(<TrialRequestCard request={questions(3)} verified disabled={false} onAnswer={answer => answers.push(answer)} />));
    act(() => outside.focus());
    expect(document.activeElement).toBe(outside);
    const event = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
    act(() => { outside.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(radios().map(item => item.checked)).toEqual([false, false]);
    wait(300);
    expect(progress()).toBe("1/3");
    expect(radios().map(item => item.checked)).toEqual([false, false]);
    // Inside the panel the same key does choose (the check that the key is live at all).
    const panel = host.querySelector(".trial-conversation__request")!;
    const inside = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
    act(() => { panel.dispatchEvent(inside); });
    expect([inside.defaultPrevented, radios().map(item => item.checked)]).toEqual([true, [true, false]]);
  } finally {
    outside.remove();
  }
});
