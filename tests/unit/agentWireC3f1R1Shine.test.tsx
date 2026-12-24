// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { WireConversationStatus } from "../../src/lib/agentWireTypes";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { retainTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";

// C3f1 stage review, round 1, F1B-01: the shine of a conversation that is hidden behind the dashboard or in
// another workspace is neither watched nor played, and it comes back when the conversation does. The
// dashboard hides the workspace's panes with visibility:hidden, and an IntersectionObserver measures
// rectangles, so it keeps saying "intersecting" for them; the conversation has to be told.

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock(import("@tauri-apps/api/core"), async original => ({ ...await original(), invoke: native.invoke, isTauri: () => false }));
vi.mock(import("@tauri-apps/api/event"), async original => ({ ...await original(), listen: native.listen }));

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

const ref = { tabId: "trial-tab", threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const tab: AgentWireTabProjection = { tabId: ref.tabId, allocation: "synthetic-owner", place, activity: "ready", hasHistory: false };
const prefs = { model: null, effort: null, mode: null };
const turning: WireConversationStatus = {
  conversation: ref, cwd: "/fixture", sequence: "10", activity: "turning", activeTurnId: "sample-turn", lastTurn: null,
  pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
  configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null }, tokenUsage: null,
};

let host: HTMLDivElement;
let root: Root;
let stop = () => {};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  FakeIntersection.all = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersection);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  window.matchMedia = globalThis.matchMedia;
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  native.listen.mockImplementation(async () => () => {});
  native.invoke.mockImplementation(async (_name, args) => {
    if (args.request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args.request.action === "closedTab") return null;
    return { ...turning, draft: "", hasHistory: false, verifiedVersion: true };
  });
  useDashboardViewStore.getState().close();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { stop = retainTrialWindow(); });
});

afterEach(async () => {
  stop();
  await act(async () => root.unmount());
  host.remove();
  useDashboardViewStore.getState().close();
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null });
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const draw = (paneVisible: boolean) => act(async () => root.render(<>
  <div data-pane><TrialConversation tab={tab} visible={paneVisible} /></div>
  <div data-dashboard><TrialConversation tab={tab} placement="dashboard" /></div>
</>));
const words = (where: string) => host.querySelector(`[${where}] .trial-live-shine`) as HTMLElement;
const state = (element: Element) => (element as HTMLElement).style.getPropertyValue("--visible-animation-state");
const watched = (element: Element) => FakeIntersection.all.some(observer => observer.observed.has(element));
function show(element: Element) {
  const observer = FakeIntersection.all.find(item => item.observed.has(element))!;
  act(() => observer.show(element, true));
}

it("F1B-01 stops watching and playing the shine of a pane behind the dashboard, and plays it again when the dashboard closes", async () => {
  await draw(true);
  const pane = words("data-pane");
  const dashboard = words("data-dashboard");
  expect(pane.textContent).toBe("考え中");
  expect([watched(pane), watched(dashboard)]).toEqual([true, true]);
  show(pane);
  show(dashboard);
  expect([state(pane), state(dashboard)]).toEqual(["running", "running"]);

  // The dashboard opens: the pane is hidden behind it although the rectangle is still on screen.
  await act(async () => useDashboardViewStore.getState().openView());
  expect(words("data-pane")).toBe(pane);
  expect(state(pane)).toBe("paused");
  expect(watched(pane)).toBe(false);
  // The copy shown in the dashboard is the one on screen: it keeps playing.
  expect(watched(dashboard)).toBe(true);
  expect(state(dashboard)).toBe("running");

  // Back to the panes: the shine is watched again and runs once the observer says it is on screen.
  await act(async () => useDashboardViewStore.getState().close());
  expect(watched(pane)).toBe(true);
  expect(state(pane)).toBe("paused");
  show(pane);
  expect(state(pane)).toBe("running");
});

it("F1B-01 stops the shine of a pane in a workspace that is not shown, and plays it when the workspace comes back", async () => {
  await draw(true);
  const pane = words("data-pane");
  show(pane);
  expect(state(pane)).toBe("running");
  await draw(false);
  expect(state(pane)).toBe("paused");
  expect(watched(pane)).toBe(false);
  await draw(true);
  expect(watched(pane)).toBe(true);
  show(pane);
  expect(state(pane)).toBe("running");
});
