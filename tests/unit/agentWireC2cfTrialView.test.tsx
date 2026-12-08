// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DashboardView } from "../../src/components/dashboard/DashboardView";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import { paneToolbarStrings, terminalPaneStrings } from "../../src/components/workspace/terminalPaneStrings";
import { selectTrialTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { Workspace } from "../../src/types";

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

const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const tab: AgentWireTabProjection = { place, tabId: "trial-tab", allocation: "trial-allocation", activity: "stopped", hasHistory: true };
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
    <TerminalPane pane={pane} workspaceId={workspace.id} />
    {dashboardOpen && <DashboardView onClose={() => {}} />}
  </>;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  native.invoke.mockImplementation(async (_command, args) => {
    if (args?.request?.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args?.request?.action === "conversation") return { tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true };
    return null;
  });
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useTrialConversationStore.setState({ tabs: [tab], ready: true, entries: {}, selection: {}, closed: null });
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
  vi.unstubAllGlobals();
});

it("C2CR-004 opens the dashboard on the trial tab selected in the pane menu", async () => {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="' + terminalPaneStrings.paneActions + '"]')!;
  await act(async () => trigger.click());
  const options = Array.from(host.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
  const action = options.find(item => item.textContent?.trim() === paneToolbarStrings.openInDashboard)!;
  expect(action).toBeTruthy();
  await act(async () => action.click());
  expect(host.querySelector('[data-dashboard-trial-tab="trial-tab"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(useDashboardViewStore.getState().chatColumnTabIds).not.toContain("ordinary-tab");
});

it("C2CR-005 displays a newly activated ordinary tab in a pane that showed a trial", async () => {
  expect(host.querySelector("[data-trial-conversation]")).not.toBeNull();
  await act(async () => useWorkspaceLayoutStore.getState().addTabToPane(place.workspaceId, place.paneId, "shell-starter"));
  expect(host.querySelector("[data-trial-conversation]")).toBeNull();
  expect(host.querySelector<HTMLElement>("[data-agent-tab-content]")?.style.display).not.toBe("none");
  expect(useWorkspaceListStore.getState().workspaces[0]!.panes[0]!.activeTabId).not.toBe("ordinary-tab");
});
