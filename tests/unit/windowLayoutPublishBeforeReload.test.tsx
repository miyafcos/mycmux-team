// @vitest-environment jsdom

import type { QuitEvent, WindowFragment } from "../../src/lib/ipc";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const orderingMocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload:
    | { replyEvent: string; allowDraftLoss: boolean }
    | QuitEvent
    | { label: string; documentId?: string; requestId?: string; message: string }
  }) => void>(),
  emit: vi.fn(async () => {}),
  claimLeader: vi.fn(),
  getPtyMetadataSnapshot: vi.fn(),
  listRunningSessionIds: vi.fn(async () => [] as string[]),
  getWindowFragments: vi.fn(),
  listPets: vi.fn(),
  loadPersistentData: vi.fn(),
  onCloseRequested: vi.fn(),
  destroy: vi.fn(),
  readAgentSessionMappings: vi.fn(),
  restoreWorkspaceConfigs: vi.fn(),
  savePersistentData: vi.fn(),
  setAppFrontendVisible: vi.fn(),
  publishWindowFragment: vi.fn(async (_fragment: WindowFragment) => {}),
}));

vi.mock("../../src/lib/paneCloseConfirmation", () => ({ confirmPaneClose: vi.fn(async () => true) }));

vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false),
  confirm: vi.fn(async () => false),
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: orderingMocks.emit,
  listen: vi.fn(async (name, handler) => {
    orderingMocks.listeners.set(name, handler);
    return () => { orderingMocks.listeners.delete(name); };
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    onCloseRequested: orderingMocks.onCloseRequested,
    destroy: orderingMocks.destroy,
  }),
}));

vi.mock("../../src/lib/reloadDrafts", () => ({ flushReloadDrafts: vi.fn(async () => true), reloadDraftGeneration: vi.fn(() => 0) }));

vi.mock("../../src/lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/ipc")>();
  return {
    ...actual,
    claimLeader: orderingMocks.claimLeader,
    getAppSettings: vi.fn(async () => ({ schema_version: 1, font_size: 14, theme_id: "default" })),
    setWindowCloseIntent: vi.fn(async () => {}),
    takePendingAdoption: vi.fn(async () => []),
    killSession: vi.fn(async () => {}),
    publishWindowFragment: orderingMocks.publishWindowFragment,
    getPtyMetadataSnapshot: orderingMocks.getPtyMetadataSnapshot,
    listRunningSessionIds: orderingMocks.listRunningSessionIds,
    getWindowFragments: orderingMocks.getWindowFragments,
    listPets: orderingMocks.listPets,
    loadPersistentData: orderingMocks.loadPersistentData,
    readAgentSessionMappings: orderingMocks.readAgentSessionMappings,
    savePersistentData: orderingMocks.savePersistentData,
    setAppFrontendVisible: orderingMocks.setAppFrontendVisible,
  };
});

vi.mock("../../src/lib/workspaceRestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/workspaceRestore")>();
  return {
    ...actual,
    restoreWorkspaceConfigs: orderingMocks.restoreWorkspaceConfigs,
  };
});

import { useWorkspacePersist } from "../../src/components/layout/SocketListener";
import { clearLauncherDraft, setLauncherDraft } from "../../src/lib/launcherDrafts";
import { flushReloadDrafts, reloadDraftGeneration } from "../../src/lib/reloadDrafts";
import { terminalHealthMonitor } from "../../src/lib/terminalStreamHealth";
import { useComposerStore } from "../../src/stores/composerStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import {
  __resetPersistenceCoordinatorForTests,
  getPersistentSchemaState,
  quarantinePersistentWrites,
} from "../../src/lib/workspacePersistenceCoordinator";
import {
  __resetGroupingRuntimeForTests,
} from "../../src/stores/groupingRuntimeStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";

function tab(id: string) {
  return { id, sessionId: `session-${id}`, agentId: "claude-code", type: "terminal" as const };
}

function workspaceWith(name: string, panes: string[][]): Workspace {
  return {
    id: "workspace-layout",
    name,
    gridTemplateId: "single",
    panes: panes.map((tabIds, index) => ({
      id: `pane-${index}`,
      agentId: "claude-code",
      sessionId: `session-${tabIds[0]}`,
      tabs: tabIds.map(tab),
      activeTabId: tabIds[0],
    })),
    splitColumns: panes.map((_, index) => [`pane-${index}`]),
    columnWidths: panes.map(() => 1),
    rowHeightsPerCol: panes.map(() => [1]),
    status: "running",
    createdAt: 1,
  };
}

function lastPublished() {
  return orderingMocks.publishWindowFragment.mock.lastCall?.[0] as
    { workspaces: { name: string; panes: { tabs: { session_id: string }[] }[] }[] } | undefined;
}

function tabIdsOf(fragment: ReturnType<typeof lastPublished>): string[][] {
  return fragment!.workspaces[0].panes.map(pane => pane.tabs.map(item => item.session_id.replace("session-", "")));
}

async function flushMicrotasks(iterations = 20): Promise<void> {
  await act(async () => {
    for (let index = 0; index < iterations; index += 1) await Promise.resolve();
  });
}

describe("window layout publication before a renderer rebuild", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  const originalWorkspaceState = useWorkspaceListStore.getState();
  const originalUiState = useUiStore.getState();
  const originalComposer = useComposerStore.getState();
  const originalMetadata = usePaneMetadataStore.getState();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(reloadDraftGeneration).mockReturnValue(0);
    orderingMocks.publishWindowFragment.mockReset().mockResolvedValue(undefined);
    __resetGroupingRuntimeForTests();
    __resetPersistenceCoordinatorForTests();
    __resetToastStoreForTests();
    useWorkspaceListStore.setState(originalWorkspaceState, true);
    orderingMocks.claimLeader.mockResolvedValue(true);
    orderingMocks.getPtyMetadataSnapshot.mockResolvedValue({});
    orderingMocks.getWindowFragments.mockResolvedValue([]);
    orderingMocks.listPets.mockResolvedValue([]);
    orderingMocks.loadPersistentData.mockResolvedValue({
      schemaVersion: 1,
      supported: true,
      data: {
        schema_version: 1,
        workspaces: [],
        settings: {
          font_size: 14,
          line_height: 1.2,
          font_family: "monospace",
          theme_id: "default",
        },
      },
    });
    orderingMocks.onCloseRequested.mockResolvedValue(() => {});
    orderingMocks.destroy.mockResolvedValue(undefined);
    orderingMocks.readAgentSessionMappings.mockResolvedValue({});
    orderingMocks.restoreWorkspaceConfigs.mockReturnValue({ activePaneSessionId: null });
    orderingMocks.savePersistentData.mockResolvedValue(undefined);
    orderingMocks.setAppFrontendVisible.mockResolvedValue(undefined);

    const Harness = () => {
      useWorkspacePersist();
      return null;
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(Harness)));
    await vi.waitFor(() => expect(getPersistentSchemaState()).toEqual({
      status: "supported",
      schemaVersion: 1,
    }), { timeout: 10_000 });
    await act(async () => vi.advanceTimersByTimeAsync(600));
    await flushMicrotasks();
    orderingMocks.readAgentSessionMappings.mockClear();
    orderingMocks.getWindowFragments.mockClear();
    orderingMocks.savePersistentData.mockClear();
    useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-a", "tab-b"], ["tab-c"]])] });
    await act(async () => vi.advanceTimersByTimeAsync(600));
    await flushMicrotasks();
    orderingMocks.publishWindowFragment.mockClear();
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    __resetToastStoreForTests();
    useWorkspaceListStore.setState(originalWorkspaceState, true);
    useUiStore.setState(originalUiState, true);
    useComposerStore.setState(originalComposer, true);
    usePaneMetadataStore.setState(originalMetadata, true);
    host?.remove();
    root = null;
    host = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });


  it.each([true, false])("P1-R0918-015: a reload waits for native receipt and restores the moved tab (leader=%s)", async leader => {
    const actual = await vi.importActual<typeof import("../../src/lib/workspaceRestore")>("../../src/lib/workspaceRestore");
    let received: WindowFragment | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    orderingMocks.publishWindowFragment.mockImplementation(async fragment => {
      await gate;
      received = fragment;
    });
    useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-a"], ["tab-c", "tab-b"]])] });
    const prepare = orderingMocks.listeners.get("mycmux://prepare-reload");
    expect(prepare).toBeTypeOf("function");
    prepare!({ payload: { replyEvent: "mycmux://reload-reply-test", allowDraftLoss: false } });
    await flushMicrotasks();
    expect(orderingMocks.emit).not.toHaveBeenCalledWith("mycmux://reload-reply-test", expect.anything());
    expect(received).toBeUndefined();
    // A layout operation already in progress completes during the publication.
    useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-a"], ["tab-b", "tab-c"]])] });
    release();
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("mycmux://reload-reply-test", { layout: true, drafts: true });
    expect(received).toBeDefined();
    expect(document.body.hasAttribute("inert")).toBe(true);

    // Mount the next document against only what the app actually accepted.
    await act(async () => root?.unmount());
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    orderingMocks.claimLeader.mockResolvedValue(leader);
    orderingMocks.getWindowFragments.mockRejectedValueOnce(new Error("transient read")).mockResolvedValue([received]);
    orderingMocks.restoreWorkspaceConfigs.mockImplementation(actual.restoreWorkspaceConfigs);
    root = createRoot(host!);
    await act(async () => root?.render(createElement(() => { useWorkspacePersist(); return null; })));
    await flushMicrotasks();
    expect(useWorkspaceListStore.getState().workspaces[0].panes.map(pane => pane.tabs.map(tab => tab.id)))
      .toEqual([["tab-a"], ["tab-b", "tab-c"]]);
  });

  it("restores only the current window's 45 tabs, selection and original terminal sessions", async () => {
    const actual = await vi.importActual<typeof import("../../src/lib/workspaceRestore")>("../../src/lib/workspaceRestore");
    const ids = Array.from({ length: 45 }, (_, index) => "tab-" + index);
    const own = workspaceWith("Layout", [ids]);
    const pane = own.panes[0];
    pane.tabs.forEach((tab, i) => {
      tab.sessionId = "pty-" + tab.id;
      if (i < 20) {
        tab.agentKind = "claude";
        tab.agentSessionId = "agent-" + i;
      }
    });
    pane.sessionId = pane.tabs[0].sessionId;
    useWorkspaceListStore.setState({ workspaces: [own], activeWorkspaceId: own.id });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    orderingMocks.publishWindowFragment.mockClear();
    useWorkspaceLayoutStore.getState().setActivePaneTab(own.id, pane.id, ids[19]);
    useUiStore.getState().setActivePaneId(pane.tabs[19].sessionId);
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).toHaveBeenCalledTimes(1);
    const fragment = orderingMocks.publishWindowFragment.mock.lastCall![0];
    expect(fragment.active_tab_id).toBe(ids[19]);
    expect(fragment.workspaces[0].panes[0].tabs?.map(tab => tab.tab_id)).toEqual(ids);
    const peer = { ...fragment, window_label: "mycmux-w2",
      workspaces: fragment.workspaces.map(workspace => ({ ...workspace, id: "peer" })) };

    await act(async () => root?.unmount());
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    useUiStore.setState(originalUiState, true);
    orderingMocks.getWindowFragments.mockResolvedValue([peer, fragment]);
    orderingMocks.restoreWorkspaceConfigs.mockImplementation(actual.restoreWorkspaceConfigs);
    root = createRoot(host!);
    await act(async () => root?.render(createElement(() => { useWorkspacePersist(); return null; })));
    await flushMicrotasks();
    expect(orderingMocks.getWindowFragments).toHaveBeenCalledWith(true);
    const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
    expect(workspaces.map(workspace => workspace.id)).toEqual([own.id]);
    expect(activeWorkspaceId).toBe(own.id);
    const restored = workspaces[0].panes[0];
    expect(restored.tabs.map(tab => [tab.id, tab.sessionId])).toEqual(pane.tabs.map(tab => [tab.id, tab.sessionId]));
    expect(restored.activeTabId).toBe(ids[19]);
    expect(useUiStore.getState().activePaneId).toBe(pane.tabs[19].sessionId);
    expect(restored.tabs.slice(0, 20).map(tab => tab.agentSessionId))
      .toEqual(pane.tabs.slice(0, 20).map(tab => tab.agentSessionId));
  });

  it("does not publish an empty replacement when the existing fragment cannot be read", async () => {
    await act(async () => root?.unmount());
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    orderingMocks.getWindowFragments.mockRejectedValue(new Error("native store unavailable"));
    orderingMocks.publishWindowFragment.mockClear();
    root = createRoot(host!);
    await act(async () => root?.render(createElement(() => { useWorkspacePersist(); return null; })));
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(orderingMocks.getWindowFragments.mock.calls.filter(([ownOnly]) => ownOnly)).toHaveLength(2);
    expect(orderingMocks.publishWindowFragment).not.toHaveBeenCalled();
  });

  it("revokes a live receipt if the layout changes before navigation", async () => {
    const prepare = orderingMocks.listeners.get("mycmux://prepare-reload")!;
    const replyEvent = "mycmux://reload-reply-live";
    prepare({ payload: { replyEvent, allowDraftLoss: false } });
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith(replyEvent, { layout: true, drafts: true });
    useWorkspaceListStore.setState({ workspaces: [workspaceWith("Changed", [["tab-b", "tab-a"]])] });
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith(replyEvent, { layout: false, drafts: false, layoutReason: "layout_changed" });
    expect(document.body.hasAttribute("inert")).toBe(false);
  });

  const prepareReload = () => orderingMocks.listeners.get("mycmux://prepare-reload")!({
    payload: { replyEvent: "receipt", allowDraftLoss: false },
  });

  it.each(["cwd", "display name", "draft"] as const)("records a revocation after a change to the %s", async field => {
    prepareReload();
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", { layout: true, drafts: true });
    if (field === "cwd") {
      usePaneMetadataStore.getState().setMetadata("session-tab-a", { cwd: "/private/path" });
    } else if (field === "display name") {
      const workspace = workspaceWith("Layout", [["tab-a", "tab-b"], ["tab-c"]]);
      workspace.panes[0].tabs[0].displayName = "private title";
      useWorkspaceListStore.setState({ workspaces: [workspace] });
    } else {
      vi.mocked(reloadDraftGeneration).mockReturnValue(1);
      useComposerStore.getState().setDraft("session-tab-a", "private text");
    }
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", {
      layout: false, drafts: false,
      ...(field === "draft" ? { draftsReason: "drafts_changed" } : { layoutReason: "layout_changed" }),
    });
    expect(document.body.hasAttribute("inert")).toBe(false);
  });

  it("revokes a live reload receipt after launch-menu input changes", async () => {
    prepareReload();
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", { layout: true, drafts: true });
    try {
      vi.mocked(reloadDraftGeneration).mockReturnValue(1);
      setLauncherDraft("tab-a", "query", "command");
      await flushMicrotasks();
      expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", {
        layout: false, drafts: false, draftsReason: "drafts_changed",
      });
      expect(document.body.hasAttribute("inert")).toBe(false);
    } finally {
      clearLauncherDraft("tab-a");
    }
  });

  it("keeps a live receipt after display-only process and output updates", async () => {
    prepareReload();
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", { layout: true, drafts: true });
    usePaneMetadataStore.getState().setMetadata("session-tab-a", { processTitle: "next", backendLastOutputAt: 42 });
    await flushMicrotasks();
    expect(orderingMocks.emit).not.toHaveBeenCalledWith("receipt", expect.objectContaining({ layout: false }));
    expect(document.body.hasAttribute("inert")).toBe(true);
  });

  it("reports restoration while the new document is still waiting for its layout", async () => {
    await act(async () => root?.unmount());
    let release!: (leader: boolean) => void;
    orderingMocks.claimLeader.mockReturnValueOnce(new Promise<boolean>(resolve => { release = resolve; }));
    root = createRoot(host!);
    await act(async () => root?.render(createElement(() => { useWorkspacePersist(); return null; })));
    prepareReload();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", {
      layout: false, drafts: false, layoutReason: "restoring", draftsReason: "restoring",
    });
    release(true);
    await flushMicrotasks();
  });

  it("reports a quit in progress", () => {
    const quit = orderingMocks.listeners.get("mycmux://prepare-quit")!;
    quit({ payload: { attempt: 1, phase: "apply-update", approvedAttempt: 0 } });
    prepareReload();
    quit({ payload: { attempt: 1, phase: "cancel" } });
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", {
      layout: false, drafts: false, layoutReason: "quitting", draftsReason: "quitting",
    });
  });

  it("reports blocked persistence even if the layout was published", async () => {
    quarantinePersistentWrites({ reason: "unsupportedSchema", diagnostic: "private", requiresUnsavedConfirmation: true });
    prepareReload();
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).toHaveBeenCalled();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", {
      layout: false, drafts: true, layoutReason: "persistence_blocked",
    });
  });

  it("reports a preparation exception without sending its message", async () => {
    vi.mocked(flushReloadDrafts).mockRejectedValueOnce(new Error("private"));
    prepareReload();
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("receipt", {
      layout: false, drafts: false, layoutReason: "failed", draftsReason: "failed",
    });
  });

  it("only forwards numbered holds for this window and handles a silent repeat", () => {
    const held = orderingMocks.listeners.get("mycmux://reload-held")!;
    const release = vi.spyOn(terminalHealthMonitor, "reloadHeld");
    const ticket = { label: "main", documentId: "7", requestId: "2", message: "" };
    held({ payload: { ...ticket, label: "mycmux-w2" } });
    held({ payload: { label: "main", message: "held" } });
    expect(release).not.toHaveBeenCalled();
    const before = useToastStore.getState().toasts;
    held({ payload: ticket });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith("7", "2");
    expect(useToastStore.getState().toasts).toBe(before);
  });

  it("keeps a live page editable after a draft refusal and rejects a concurrent preparation", async () => {
    const prepare = orderingMocks.listeners.get("mycmux://prepare-reload")!;
    vi.mocked(flushReloadDrafts).mockResolvedValueOnce(false);
    prepare({ payload: { replyEvent: "first", allowDraftLoss: false } });
    prepare({ payload: { replyEvent: "second", allowDraftLoss: true } });
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("second", {
      layout: false, drafts: false, layoutReason: "preparing", draftsReason: "preparing",
    });
    expect(orderingMocks.emit).toHaveBeenCalledWith("first", { layout: true, drafts: false, draftsReason: "failed" });
    expect(document.body.hasAttribute("inert")).toBe(false);
  });

  it("refuses the reload when native layout publication fails", async () => {
    orderingMocks.publishWindowFragment.mockRejectedValue(new Error("publisher replaced"));
    const prepare = orderingMocks.listeners.get("mycmux://prepare-reload");
    expect(prepare).toBeTypeOf("function");
    prepare!({ payload: { replyEvent: "mycmux://reload-reply-test", allowDraftLoss: true } });
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("mycmux://reload-reply-test", {
      layout: false, drafts: true, layoutReason: "publish_failed",
    });
    expect(document.body.hasAttribute("inert")).toBe(false);
  });

  it("P1-R0918-015: publishes a tab moved between panes at once, not after the delay", async () => {
    // A rebuild in the gap would restore the last published layout.
    act(() => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-a"], ["tab-c", "tab-b"]])] });
    });
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).toHaveBeenCalledTimes(1);
    expect(tabIdsOf(lastPublished())).toEqual([["tab-a"], ["tab-c", "tab-b"]]);
  });

  it("publishes a created, closed and reordered tab at once, and several changes of one task together", async () => {
    act(() => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-a", "tab-b", "tab-new"], ["tab-c"]])] });
    });
    await flushMicrotasks();
    expect(tabIdsOf(lastPublished())[0]).toEqual(["tab-a", "tab-b", "tab-new"]);
    orderingMocks.publishWindowFragment.mockClear();
    act(() => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-b", "tab-a"], ["tab-c"]])] });
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-b"], ["tab-c"]])] });
    });
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).toHaveBeenCalledTimes(1);
    expect(tabIdsOf(lastPublished())).toEqual([["tab-b"], ["tab-c"]]);
  });

  it("publishes workspace, terminal and background pane selections independently", async () => {
    const publish = orderingMocks.publishWindowFragment;
    useWorkspaceListStore.setState({ activeWorkspaceId: "workspace-layout" });
    await flushMicrotasks();
    expect(publish.mock.lastCall?.[0].active_workspace_id).toBe("workspace-layout");

    await act(async () => vi.advanceTimersByTimeAsync(200));
    useUiStore.getState().setActivePaneId("session-tab-c");
    await flushMicrotasks();
    expect(publish.mock.lastCall?.[0].active_pane_id).toBe("pane-1");

    await act(async () => vi.advanceTimersByTimeAsync(200));
    useWorkspaceLayoutStore.getState().setActivePaneTab("workspace-layout", "pane-0", "tab-b");
    await flushMicrotasks();
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish.mock.lastCall?.[0].workspaces[0].panes[0].active_tab_id).toBe("tab-b");
    expect(publish.mock.lastCall?.[0].active_tab_id).toBe("tab-c");
  });

  it("publishes the latest selection at 200 ms and lets a reorder bypass the wait", async () => {
    const publish = orderingMocks.publishWindowFragment;
    const select = async (id: string) => {
      useWorkspaceLayoutStore.getState().setActivePaneTab("workspace-layout", "pane-0", id);
      useUiStore.getState().setActivePaneId("session-" + id);
      await flushMicrotasks();
    };
    await select("tab-b");
    expect(publish).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    await select("tab-a");
    await act(async () => vi.advanceTimersByTimeAsync(149));
    await select("tab-b");
    expect(publish).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.lastCall?.[0].active_tab_id).toBe("tab-b");

    await select("tab-a");
    useWorkspaceListStore.setState({ workspaces: [workspaceWith("Layout", [["tab-b", "tab-a"], ["tab-c"]])] });
    await flushMicrotasks();
    expect(publish).toHaveBeenCalledTimes(3);
    expect(tabIdsOf(lastPublished())[0]).toEqual(["tab-b", "tab-a"]);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("uses a queued publication for the latest selection during a slow native reply", async () => {
    const publish = orderingMocks.publishWindowFragment;
    let release!: () => void;
    publish.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    useUiStore.getState().setActivePaneId("session-tab-a");
    await flushMicrotasks();
    useUiStore.getState().setActivePaneId("session-tab-c");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    useUiStore.getState().setActivePaneId("session-tab-a");
    await flushMicrotasks();
    release();
    await flushMicrotasks();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.lastCall?.[0].active_tab_id).toBe("tab-a");
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("keeps the delay for a change that is not a change of the tab layout", async () => {
    act(() => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Renamed", [["tab-a", "tab-b"], ["tab-c"]])] });
    });
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(orderingMocks.publishWindowFragment).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(lastPublished()?.workspaces[0].name).toBe("Renamed");
  });

  it("publishes a delayed change when the page hides, and a tab move is not published twice by the delay", async () => {
    act(() => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Renamed", [["tab-a", "tab-b"], ["tab-c"]])] });
    });
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    await flushMicrotasks();
    expect(lastPublished()?.workspaces[0].name).toBe("Renamed");

    orderingMocks.publishWindowFragment.mockClear();
    act(() => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWith("Renamed", [["tab-b"], ["tab-a", "tab-c"]])] });
    });
    await flushMicrotasks();
    expect(orderingMocks.publishWindowFragment).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(orderingMocks.publishWindowFragment).toHaveBeenCalledTimes(1);
  });
});
