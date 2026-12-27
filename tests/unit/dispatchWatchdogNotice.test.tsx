// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AutomationTab } from "../../src/components/settings/tabs/AutomationTab";
import { canonicalPeerWindowTabs } from "../../src/components/dashboard/peerWindowTabs";
import { connectAgentResumeOwnerNavigation } from "../../src/lib/agentResumeOwner";
import { focusController } from "../../src/lib/focusController";
import * as windowContext from "../../src/lib/windowContext";
import { connectDispatchWatchdog, useDispatchWatchdogStore } from "../../src/stores/dispatchWatchdogStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useToastStore } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceStore";

const { invoke, emitTo, listen } = vi.hoisted(() => ({
  invoke: vi.fn(), emitTo: vi.fn(), listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen, emitTo }));

it("turns on all three settings at once and opens a waiting tab in the other window from a single notice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const ts = new Date(Date.now() - 60 * 60_000).toISOString();
  const index = [{
    window_label: "mycmux-w2", pending: false,
    workspaces: [{ id: "second", name: "開発", panes: [{ id: "peer-pane", tabs: [
      { tab_id: "other-tab", session_id: "other", agent_id: "codex", pty_alive: true },
      { tab_id: "peer-tab", session_id: "ask", agent_id: "codex", label: "調査", pty_alive: true },
    ] }] }],
  }];
  invoke.mockImplementation(async (command: string) => {
    if (command === "get_app_settings") return { ailog_mirror_full_text_root: null };
    if (command === "get_awake_ms") return performance.now();
    if (command === "dispatch_claim_watchdog") return true;
    if (command === "dispatch_scan") return [{
      slug: "child", tabSessionId: "ask", ts, hasAsk: true, hasDone: false, hasVerdict: false,
      sessionLogAgeMinutes: 1, liveState: "ASK",
    }];
    if (command === "get_window_tab_index") return index;
  });
  const settings = useSettingsStore.getState();
  const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
  useWorkspaceListStore.setState({ workspaces: [{
    id: "first", name: "作業", gridTemplateId: "1x1", status: "running", createdAt: 0,
    panes: [{
      id: "first-pane", agentId: "codex", sessionId: "local0", activeTabId: "tab0",
      tabs: Array.from({ length: 43 }, (_, i) => ({ id: "tab" + i, sessionId: "local" + i, agentId: "codex" })),
    }],
  }] });
  useSettingsStore.setState({
    dispatchWatchdogEnabled: true, dispatchWatchdogNotify: false, notificationsEnabled: false,
    dispatchWatchdogIntervalMinutes: 7,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const stop = connectDispatchWatchdog();
  let stopReceiver: (() => void) | undefined;
  const changes: boolean[][] = [];
  const unsubscribe = useSettingsStore.subscribe((state) => {
    changes.push([state.dispatchWatchdogEnabled, state.dispatchWatchdogNotify, state.notificationsEnabled]);
  });
  const confirmations = () => useDispatchWatchdogStore.getState().queue[0]?.confirmations;
  try {
    await act(async () => root.render(<AutomationTab />));
    await vi.waitFor(() => expect(confirmations()).toBe(1));
    expect(useToastStore.getState().toasts).toHaveLength(0);
    const button = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="右下のお知らせ"]')!;
    expect(button.getAttribute("aria-checked")).toBe("false");
    await act(async () => button.click());
    expect(changes).toEqual([[true, true, true]]);
    expect(useSettingsStore.getState().dispatchWatchdogIntervalMinutes).toBe(7);
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    const [toast] = useToastStore.getState().toasts;
    expect(toast.message).toBe("開発 の「調査」が判断を待っています");
    expect(toast.action?.label).toBe("開く");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(confirmations()).toBe(3));
    expect(useToastStore.getState().toasts).toEqual([toast]);

    // Deliver the action to the actual receiver with the other window's workspace loaded.
    const [{ workspace }] = canonicalPeerWindowTabs(index, [], "main");
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    vi.spyOn(windowContext, "windowLabel").mockReturnValue("mycmux-w2");
    vi.spyOn(focusController, "request").mockImplementation(() => {});
    stopReceiver = connectAgentResumeOwnerNavigation();
    await vi.waitFor(() => expect(listen).toHaveBeenCalledWith(
      "mycmux://agent-resume-open-owner", expect.any(Function), { target: { kind: "Webview", label: "mycmux-w2" } },
    ));
    emitTo.mockImplementation((label, name, payload) => {
      const receiver = listen.mock.calls.find(([event, , options]) => event === name && options?.target.label === label);
      receiver?.[1]({ payload });
    });
    expect(workspace.panes[0].activeTabId).toBe("other-tab");
    toast.action!.run();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("focus_window", { label: "mycmux-w2" }));
    await vi.waitFor(() => expect(useWorkspaceListStore.getState().workspaces[0].panes[0].activeTabId).toBe("peer-tab"));
  } finally {
    unsubscribe();
    stop();
    stopReceiver?.();
    await act(async () => root.unmount());
    host.remove();
    for (const toast of useToastStore.getState().toasts) useToastStore.getState().dismissToast(toast.id);
    useWorkspaceListStore.setState({ workspaces, activeWorkspaceId });
    useSettingsStore.setState(settings, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
