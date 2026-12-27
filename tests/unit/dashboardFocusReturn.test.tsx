// @vitest-environment jsdom
import { ipc } from "./fixtures/accountManagementAppShell";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { focusController } from "../../src/lib/focusController";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

it.each(["return", "removed", "launcher", "zoom", "blur", "background", "shortcut", "escape", "chosen", "starting", "no-terminal", "undone"] as const)("returns input to a visible main-window terminal after dashboard %s", async mode => {
  ipc.current = ipc.child = "main";
  const { DashboardView } = await vi.importActual<typeof import("../../src/components/dashboard/DashboardView")>(
    "../../src/components/dashboard/DashboardView",
  );
  function Host() {
    const open = useDashboardViewStore(state => state.open);
    return open ? <DashboardView onClose={useDashboardViewStore.getState().close} /> : null;
  }
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  const foreground = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const panes = ["fallback", "previous"].map(sessionId => {
    const tab = { id: "tab-" + sessionId, agentId: "shell-starter", sessionId };
    return { id: "pane-" + sessionId, activeTabId: tab.id, agentId: tab.agentId, sessionId, tabs: [tab] };
  });
  const workspace = { id: "workspace", name: "Sample", gridTemplateId: "2x1" as const, createdAt: 1, status: "running" as const, panes };
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  const terminals = panes.map(({ sessionId }) => {
    const field = document.body.appendChild(document.createElement("textarea"));
    field.className = "xterm-helper-textarea";
    let first = true;
    focusController.registerTerminal(sessionId, {
      focus: () => {
        if (mode !== "blur" || !first) field.focus();
        first = false;
      },
      containsActiveElement: () => field === document.activeElement,
      isEligible: () => !useDashboardViewStore.getState().open,
    });
    return field;
  });
  try {
    focusController.request("programmatic", { sessionId: "previous", focus: false });
    terminals[1].focus();
    useDashboardViewStore.getState().openView();
    await act(async () => root.render(<StrictMode><Host /></StrictMode>));
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(useUiStore.getState().activePaneId).toBeNull();
    if (mode === "removed") {
      await act(async () => useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes: panes.slice(0, 1) }] }));
    }
    if (mode === "launcher") {
      const launcher = { ...panes[0], tabs: [{ ...panes[0].tabs[0], type: "launcher" as const }] };
      focusController.clearSession(launcher.sessionId);
      await act(async () => useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes: [launcher] }] }));
    }
    if (mode === "zoom") await act(async () => useUiStore.getState().setZoomedPaneId(panes[0].id));
    if (mode === "background") foreground.mockReturnValue(false);
    // Another tab picked, or started, from the dashboard keeps the choice. So does one that is no terminal.
    if (mode === "starting") focusController.clearSession("fallback");
    if (mode === "chosen" || mode === "starting") await act(async () => focusController.request("programmatic", { sessionId: "fallback", focus: false }));
    if (mode === "no-terminal") focusController.clearSession("previous");
    // Undoing a rearrangement from the dashboard goes back to the tab used before it.
    if (mode === "undone") await act(async () => useUiStore.setState({ lastActivePaneId: "fallback" }));
    await act(async () => {
      if (mode === "shortcut") useDashboardViewStore.getState().toggle();
      else if (mode === "escape") document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      else host.querySelector<HTMLButtonElement>(`button[aria-label="${dashboardStrings.backToSession}"]`)!.click();
    });
    const target = ["removed", "zoom", "launcher", "chosen", "starting", "undone"].includes(mode) ? 0 : 1;
    const untyped = ["launcher", "starting", "no-terminal"].includes(mode);
    if (mode === "blur") foreground.mockReturnValue(false);
    else if (mode !== "background" && !untyped) expect(document.activeElement).toBe(terminals[target]);
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(useDashboardViewStore.getState().open).toBe(false);
    expect(ipc.focus).not.toHaveBeenCalled();
    expect(useUiStore.getState().activePaneId).toBe(mode === "background" ? null : panes[target].sessionId);
    if (mode === "blur" || mode === "background" || untyped) expect(terminals).not.toContain(document.activeElement);
    else {
      expect(document.activeElement).toBe(terminals[target]);
      expect(focusController.shouldAcceptTerminalInput(panes[target].sessionId)).toBe(true);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    panes.forEach(({ sessionId }) => focusController.clearSession(sessionId));
    terminals.forEach(field => field.remove());
    useDashboardViewStore.getState().close();
    useUiStore.setState({ activePaneId: null, lastActivePaneId: null, zoomedPaneId: null });
    vi.unstubAllGlobals();
  }
});
