// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DashboardView } from "../../src/components/dashboard/DashboardView";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import { selectTrialTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { WireConversationStatus } from "../../src/lib/agentWireTypes";
import type { Workspace } from "../../src/types";

// C3f1 stage review, round 1, F1B-01, through the real pane and the real dashboard: opening the dashboard
// covers the pane (the pane's conversation stops shining, the dashboard's own plays), and selecting another
// workspace covers the pane too.

const native = vi.hoisted(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  return { invoke: vi.fn() };
});
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false, invoke: native.invoke, Channel: class {},
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", async original => ({ ...await original<object>(), listen: vi.fn(async () => () => {}) }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(),
  onSavepointPublishProgress: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../src/stores/liveBriefStore", async original => ({ ...await original<object>(),
  connectLiveBriefStore: () => () => {}, syncDashboardEvents: vi.fn(), stopEventPolling: vi.fn(),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  default: () => null, hasMountedTerminal: () => false, hasTerminalBuffer: () => false,
  getTerminalWriteCounter: () => 0,
}));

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

const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const tab: AgentWireTabProjection = { place, tabId: "trial-tab", allocation: "trial-allocation", activity: "turning", hasHistory: false };
const ref = { tabId: tab.tabId, threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
const prefs = { model: null, effort: null, mode: null };
const turning: WireConversationStatus = {
  conversation: ref, cwd: "/fixture", sequence: "10", activity: "turning", activeTurnId: "sample-turn", lastTurn: null,
  pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
  configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null }, tokenUsage: null,
};
const workspace: Workspace = {
  id: place.workspaceId, name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
  panes: [{ id: place.paneId, activeTabId: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter",
    tabs: [{ id: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter", type: "terminal" }] }],
};
let host: HTMLDivElement;
let root: Root;

function CurrentWindow() {
  const pane = useWorkspaceListStore(state => state.workspaces[0]!.panes[0]!);
  const dashboardOpen = useDashboardViewStore(state => state.open);
  return <>
    <div data-pane><TerminalPane pane={pane} workspaceId={workspace.id} /></div>
    {dashboardOpen && <DashboardView onClose={() => {}} />}
  </>;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  FakeIntersection.all = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersection);
  const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media, media: query }));
  window.matchMedia = globalThis.matchMedia;
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  native.invoke.mockImplementation(async (_command, args) => {
    if (args?.request?.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args?.request?.action === "conversation") return { ...turning, draft: "", hasHistory: false, verifiedVersion: true };
    return null;
  });
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useTrialConversationStore.setState({ tabs: [tab], ready: true, entries: {}, selection: {}, closed: null, dashboardTabId: tab.tabId });
  useDashboardViewStore.getState().close();
  selectTrialTab(place, tab.tabId);
  host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<CurrentWindow />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useDashboardViewStore.getState().close();
  vi.unstubAllGlobals();
});

const inPane = () => host.querySelector("[data-pane] [data-trial-conversation] .trial-live-shine") as HTMLElement | null;
const inDashboard = () => host.querySelector(".cmux-dashboard-view [data-trial-conversation] .trial-live-shine") as HTMLElement | null;
const state = (element: Element) => (element as HTMLElement).style.getPropertyValue("--visible-animation-state");
const watched = (element: Element) => FakeIntersection.all.some(observer => observer.observed.has(element));
function show(element: Element) {
  const observer = FakeIntersection.all.find(item => item.observed.has(element))!;
  act(() => observer.show(element, true));
}

it("F1B-01 the pane stops shining under the dashboard while the dashboard's own conversation shines", async () => {
  const pane = inPane()!;
  expect(pane, "the pane draws the turning conversation").not.toBeNull();
  expect(watched(pane)).toBe(true);
  show(pane);
  expect(state(pane)).toBe("running");

  await act(async () => useDashboardViewStore.getState().openView());
  const dashboard = inDashboard()!;
  expect(dashboard, "the dashboard draws the same conversation").not.toBeNull();
  expect(inPane()).toBe(pane);
  expect([watched(pane), state(pane)]).toEqual([false, "paused"]);
  expect(watched(dashboard)).toBe(true);
  show(dashboard);
  expect(state(dashboard)).toBe("running");

  await act(async () => useDashboardViewStore.getState().close());
  expect(watched(pane)).toBe(true);
  show(pane);
  expect(state(pane)).toBe("running");
});

it("F1B-01 the pane stops shining when its workspace is not the selected one, and shines again when it is", async () => {
  const pane = inPane()!;
  show(pane);
  expect(state(pane)).toBe("running");
  await act(async () => useWorkspaceListStore.setState({ activeWorkspaceId: "another-workspace" }));
  expect(inPane()).toBe(pane);
  expect([watched(pane), state(pane)]).toEqual([false, "paused"]);
  await act(async () => useWorkspaceListStore.setState({ activeWorkspaceId: workspace.id }));
  expect(watched(pane)).toBe(true);
  show(pane);
  expect(state(pane)).toBe("running");
});
