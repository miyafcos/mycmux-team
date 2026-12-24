// @vitest-environment jsdom
// One terminal and one conversation view in the same pane. Only the terminal owns a PTY.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DashboardView } from "../../src/components/dashboard/DashboardView";
import { LiveTailList } from "../../src/components/layout/LiveTailList";
import { loadLiveTailTargets } from "../../src/lib/liveTail/targets";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { DEFAULT_JEV_SETTINGS } from "../../src/stores/jevSettingsStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import { acpStatus, cleanup, projectionOf, ref } from "./agentWireC3aS6Fixtures";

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
  getPtyMetadataSnapshot: async () => ({}), getWindowFragments: async () => [],
  onSavepointPublishProgress: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../src/stores/liveBriefStore", async original => ({ ...await original<object>(),
  connectLiveBriefStore: () => () => {}, syncDashboardEvents: vi.fn(), stopEventPolling: vi.fn(),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  default: () => null, hasMountedTerminal: () => false, hasTerminalBuffer: () => false, getTerminalWriteCounter: () => 0,
}));

it("counts only the terminal in the sidebar and dashboard even when the same thread is selected in the conversation view", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  const tab = projectionOf("codex", "view-tab");
  const terminal = { id: "terminal-tab", sessionId: "terminal-pty", agentSessionId: ref(tab.tabId).threadId,
    label: "Terminal", agentId: "codex", agentKind: "codex", type: "terminal" } as const;
  const workspace: Workspace = {
    id: tab.place.workspaceId, name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
    panes: [{ id: tab.place.paneId, activeTabId: terminal.id, sessionId: terminal.sessionId,
      agentId: terminal.agentId, tabs: [terminal] }],
  };
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "get_jev_settings") return DEFAULT_JEV_SETTINGS;
    if (args?.request?.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args?.request?.action === "conversation") return acpStatus(tab.tabId);
    return null;
  });
  useWorkspaceListStore.setState(state => ({
    workspaces: [workspace], activeWorkspaceId: workspace.id, layoutRevision: state.layoutRevision + 1,
  }));
  usePaneMetadataStore.setState({ lastLogAt: { [terminal.sessionId]: Date.now() } });
  useTrialConversationStore.setState({ tabs: [tab], dashboardTabId: undefined, ready: true, entries: {}, selection: {}, closed: null });
  useDashboardViewStore.setState({ open: true, selectedTabId: terminal.id, chatColumnTabIds: [terminal.id],
    activeChatColumn: 0, sessionListCollapsed: false, minimapCollapsed: false, pinnedChatColumnTabIds: [] });
  const host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  const root = createRoot(host);
  const ids = (attr: string) => Array.from(host.querySelectorAll("[" + attr + "]"), node => node.getAttribute(attr));
  const checkLists = async () => {
    const targets = await loadLiveTailTargets();
    expect(targets.map(target => [target.tabId, target.sessionId])).toEqual([[terminal.id, terminal.sessionId]]);
    expect(ids("data-live-tail-tab")).toEqual([terminal.id]);
    expect(ids("data-dashboard-row")).toEqual([terminal.id]);
    expect(ids("data-dashboard-chat-column")).toEqual([terminal.id]);
    expect(ids("data-minimap-tab")).toEqual([terminal.id]);
    expect(ids("data-dashboard-trial-tab")).toEqual([tab.tabId]);
  };
  try {
    const targets = await loadLiveTailTargets();
    await act(async () => root.render(<>
      <LiveTailList workspace={workspace} targets={targets} entries={{}} />
      <DashboardView onClose={useDashboardViewStore.getState().close} />
    </>));
    await checkLists();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-dashboard-trial-tab]")!.click());
    expect(ids("data-trial-conversation")).toEqual([tab.tabId]);
    expect(useTrialConversationStore.getState().entries[tab.tabId]?.live?.status.conversation.threadId).toBe(terminal.agentSessionId);
    await checkLists();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useDashboardViewStore.getState().close();
    useWorkspaceListStore.setState(state => ({ workspaces: [], activeWorkspaceId: null, layoutRevision: state.layoutRevision + 1 }));
    usePaneMetadataStore.setState({ lastLogAt: {} });
    await cleanup();
    vi.unstubAllGlobals();
  }
});
