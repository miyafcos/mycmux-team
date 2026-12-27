// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DetachedWorkspace } from "../../src/lib/detachedPane";
const mocks = vi.hoisted(() => ({
  setTitle: vi.fn(async (_title: string) => {}),
  content: vi.fn(),
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null),
}));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => {}), listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  label: "mycmux-w1", setTitle: mocks.setTitle, listen: async () => () => {},
  isMaximized: async () => false, onResized: async () => () => {}, onMoved: async () => () => {},
}) }));
vi.mock("../../src/components/layout/SocketListener", () => ({ closeWindowWorkspacesAndDestroy: vi.fn() }));
vi.mock("../../src/components/workspace/WorkspaceView", () => ({ default: () => {
  mocks.content();
  return <div className="xterm"><textarea /></div>;
} }));
vi.mock("../../src/components/workspace/PaneDragOverlay", () => ({ default: () => null }));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({ default: () => <div className="xterm"><textarea /></div> }));
vi.mock("../../src/components/workspace/BrowserPane", () => ({ default: () => null }));
vi.mock("../../src/components/workspace/WebPaneController", () => ({ default: () => { mocks.content(); return null; }, isChildWebviewPreview: () => false }));
vi.mock("../../src/components/workspace/WebPaneStatusBar", () => ({ default: () => null }));
vi.mock("../../src/lib/tearout/runtime", () => ({ useTearoutStore: vi.fn(), regrabTearoutWindow: vi.fn() }));
vi.mock("../../src/components/dashboard/DashboardView", () => {
  return {
    DashboardView: ({ onClose }: { onClose: () => void }) => <div role="region" className="cmux-dashboard-view">
      <button data-close-dashboard onClick={onClose}>close</button>
    </div>,
  };
});
import NativePaneShell from "../../src/components/layout/NativePaneShell";
import DetachedPaneShell from "../../src/components/layout/DetachedPaneShell";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { requestDashboard } from "../../src/components/layout/openDashboardForTab";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { updateBrowserTabTitle } from "../../src/lib/browserTabTitles";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { openDormantCompletionRecord } from "../../src/lib/dormantCompletion";
import { beginTerminalHistoryRequest, isTerminalHistoryRequestCurrent, cancelTerminalHistoryRequest } from "../../src/components/terminal/terminalHistoryRequests";

let root: Root, host: HTMLDivElement;
const tab = { id: "local-tab", sessionId: "local-session", agentId: "claude", agentKind: "claude" as const,
  agentSessionId: "11111111-1111-4111-8111-111111111111", label: "Local" };
const workspace: DetachedWorkspace = { id: "ws", name: "Fixture", gridTemplateId: "1x1", status: "running", createdAt: 0, detached: true,
  panes: [{ id: "pane", sessionId: tab.sessionId, agentId: "claude", activeTabId: tab.id, tabs: [tab] }] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); mocks.invoke.mockReset().mockResolvedValue(null);
  Object.defineProperty(navigator, "platform", { configurable: true, value: "Win32" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  useKeybindingStore.getState().resetAll();
  useDashboardViewStore.setState({ open: false, chatColumnIdFilter: null, selectedTabId: "main-selection", pinnedChatColumnTabIds: ["saved"] });
  localStorage.setItem("mycmux:dashboard-chat-column-pins", '["saved"]');
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useUiStore.setState({ activePaneId: tab.sessionId, lastActivePaneId: tab.sessionId });
  useSessionAttentionStore.setState({ dormantCompletionsBySession: { [tab.sessionId]: {
    tabIds: [tab.id], attention: { sessionId: tab.sessionId, attentionId: "done", kind: "done", detail: null,
      sessionRevision: 1, uiState: "idle", stateSince: 1, occurrenceOrder: 1 },
    receipt: { ptySessionId: tab.sessionId, agentKind: "claude", agentSessionId: tab.agentSessionId, ptyGeneration: 1, savedAt: 1, bytes: 10 },
  } } });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); cancelTerminalHistoryRequest(tab.sessionId);
  usePaneMetadataStore.setState({ volatileMetadata: {} });
  vi.unstubAllGlobals();
});
it("closes and clears a native dashboard when the final tab returns without unmounting the shell", async () => {
  await act(async () => root.render(<NativePaneShell />));
  await act(async () => requestDashboard({ tabId: tab.id }));
  await act(async () => useDashboardViewStore.getState().toggleChatColumnPin(tab.id));
  expect(host.querySelector("[role=region]")).not.toBeNull();
  await act(async () => useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null }));
  expect(host.querySelector("[data-native-pane-shell]")).not.toBeNull();
  expect(host.querySelector("[role=region]")).toBeNull();
  expect(useDashboardViewStore.getState()).toMatchObject({ open: false, chatColumnTabIds: [], pinnedChatColumnTabIds: [] });
  expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["saved"]');
});
describe.each(["native", "legacy"] as const)("%s detached dashboard lifecycle", shell => {
  it("updates the band and OS title only when the browser's displayed title changes", async () => {
    const web = { ...tab, type: "web" as const, presetId: "browser", label: "ブラウザ" };
    const detached = { ...workspace, panes: [{ ...workspace.panes[0], tabs: [web] }] };
    useWorkspaceListStore.setState({ workspaces: [detached] });
    await act(async () => root.render(shell === "native" ? <NativePaneShell /> : <DetachedPaneShell workspace={detached} />));
    for (const title of ["操作の手引き", "次のページ"]) {
      await act(async () => updateBrowserTabTitle(web.id, title));
      expect(host.querySelector("span[title]")?.textContent).toBe(title);
      expect(document.title).toBe(title);
      expect(mocks.setTitle).toHaveBeenLastCalledWith(title);
    }
    mocks.content.mockClear();
    mocks.setTitle.mockClear();
    await act(async () => {
      usePaneMetadataStore.getState().setVolatileMetadata("other", { browserTitle: "別のページ" });
      usePaneMetadataStore.getState().setVolatileMetadata(web.sessionId, { processTitle: "changed" });
    });
    expect(mocks.content).not.toHaveBeenCalled();
    expect(mocks.setTitle).not.toHaveBeenCalled();
  });

  it("signals each dashboard visibility change once after the terminal style commits", async () => {
    const states: string[] = [];
    const record = () => states.push(host.querySelector<HTMLElement>("[data-detached-terminal]")!.style.visibility);
    window.addEventListener("mycmux:workspace-visibility-change", record);
    try {
      await act(async () => root.render(shell === "native" ? <NativePaneShell /> : <DetachedPaneShell workspace={workspace} />));
      expect(states).toEqual([]);
      await act(async () => requestDashboard({ tabId: tab.id }));
      await act(async () => useDashboardViewStore.getState().toggleChatColumnPin(tab.id));
      await act(async () => useDashboardViewStore.getState().close());
      expect(states).toEqual(["hidden", "visible"]);
    } finally {
      window.removeEventListener("mycmux:workspace-visibility-change", record);
    }
  });

  it.each(["band", "shortcut", "menu", "history", "dormant"] as const)("opens visibly from %s and restores terminal history and shortcuts after close", async source => {
    await act(async () => root.render(shell === "native" ? <NativePaneShell /> : <DetachedPaneShell workspace={workspace} />));
    const input = host.querySelector<HTMLTextAreaElement>(".xterm textarea")!; input.focus();
    expect(isTerminalHistoryRequestCurrent(beginTerminalHistoryRequest(tab.sessionId))).toBe(true);
    await act(async () => {
      if (source === "band") host.querySelector<HTMLButtonElement>(`button[aria-label="${dashboardStrings.buttonTitle}"]`)!.click();
      else if (source === "shortcut") input.dispatchEvent(new KeyboardEvent("keydown", { key: "G", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      else if (source === "dormant") expect(openDormantCompletionRecord(tab, true)).toBe(true);
      else await requestDashboard({ tabId: tab.id, sessionId: tab.sessionId, ...(source === "history" ? { turn: "latest" as const } : {}) });
    });
    expect(useDashboardViewStore.getState()).toMatchObject({ open: true, selectedTabId: tab.id });
    expect(host.querySelector("[role=region]")).not.toBeNull();
    expect(host.querySelector<HTMLElement>("[data-detached-terminal]")!.style.visibility).toBe("hidden");
    expect(input.closest("[inert]")).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".xterm textarea")).toBe(input);
    expect(isTerminalHistoryRequestCurrent(beginTerminalHistoryRequest(tab.sessionId))).toBe(false);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "open_main_dashboard" || command === "focus_window")).toBe(false);
    if (source === "history" || source === "dormant") expect(useDashboardViewStore.getState().userTurnRequests[tab.id]?.kind).toBe("latest");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close-dashboard]")!.click());
    expect(useDashboardViewStore.getState().open).toBe(false); expect(host.querySelector("[role=region]")).toBeNull();
    expect(host.querySelector<HTMLElement>("[data-detached-terminal]")!.style.visibility).toBe("visible");
    expect(input.closest("[inert]")).toBeNull();
    input.focus(); expect(isTerminalHistoryRequestCurrent(beginTerminalHistoryRequest(tab.sessionId))).toBe(true);
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "G", ctrlKey: true, shiftKey: true, bubbles: true })));
    expect(useDashboardViewStore.getState().open).toBe(true); expect(host.querySelector("[role=region]")).not.toBeNull();
    expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["saved"]');
    await act(async () => root.render(null));
    expect(useDashboardViewStore.getState()).toMatchObject({ open: false, selectedTabId: "main-selection", pinnedChatColumnTabIds: ["saved"] });
    expect(host.querySelector(".cmux-detached-dashboard-host")).toBeNull();
  });
});
