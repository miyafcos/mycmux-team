// @vitest-environment jsdom

import type { WindowFragment } from "../../src/lib/ipc";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const orderingMocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: { replyEvent: string; allowDraftLoss: boolean } }) => void>(),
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

vi.mock("../../src/lib/reloadDrafts", () => ({ flushReloadDrafts: vi.fn(async () => true), reloadDraftGeneration: () => 0 }));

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
import {
  __resetPersistenceCoordinatorForTests,
  getPersistentSchemaState,
} from "../../src/lib/workspacePersistenceCoordinator";
import {
  __resetGroupingRuntimeForTests,
} from "../../src/stores/groupingRuntimeStore";
import { __resetToastStoreForTests } from "../../src/stores/toastStore";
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

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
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

  it("refuses the reload when native layout publication fails", async () => {
    orderingMocks.publishWindowFragment.mockRejectedValue(new Error("publisher replaced"));
    const prepare = orderingMocks.listeners.get("mycmux://prepare-reload");
    expect(prepare).toBeTypeOf("function");
    prepare!({ payload: { replyEvent: "mycmux://reload-reply-test", allowDraftLoss: true } });
    await flushMicrotasks();
    expect(orderingMocks.emit).toHaveBeenCalledWith("mycmux://reload-reply-test", { layout: false, drafts: true });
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
