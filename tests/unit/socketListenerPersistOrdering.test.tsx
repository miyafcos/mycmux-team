// @vitest-environment jsdom

import { act, createElement } from "react";
import { listen } from "@tauri-apps/api/event";
import { useToastStore } from "../../src/stores/toastStore";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const orderingMocks = vi.hoisted(() => ({
  claimLeader: vi.fn(),
  getPtyMetadataSnapshot: vi.fn(),
  listRunningSessionIds: vi.fn(async () => [] as string[]),
  getWindowFragments: vi.fn(),
  takePendingAdoption: vi.fn(async (): Promise<unknown[]> => []),
  listPets: vi.fn(),
  loadPersistentData: vi.fn(),
  onCloseRequested: vi.fn(),
  destroy: vi.fn(),
  readAgentSessionMappings: vi.fn(),
  restoreWorkspaceConfigs: vi.fn(),
  savePersistentData: vi.fn(),
  setAppFrontendVisible: vi.fn(),
}));

// Its one-time question is covered by ailogAutoSummaryNotice.test.ts.
vi.mock("../../src/components/ailog/autoSummaryNotice", () => ({ offerAutoSummary: vi.fn() }));
vi.mock("../../src/lib/paneCloseConfirmation", () => ({ confirmPaneClose: vi.fn(async () => true) }));

vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false),
  confirm: vi.fn(async () => false),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    onCloseRequested: orderingMocks.onCloseRequested,
    destroy: orderingMocks.destroy,
  }),
}));

vi.mock("../../src/lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/ipc")>();
  return {
    ...actual,
    claimLeader: orderingMocks.claimLeader,
    setWindowCloseIntent: vi.fn(async () => {}),
    takePendingAdoption: orderingMocks.takePendingAdoption,
    killSession: vi.fn(async () => {}),
    publishWindowFragment: vi.fn(async () => {}),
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

import { listAgyTabsToContinue, toConfig, useWorkspacePersist } from "../../src/components/layout/SocketListener";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { resolveTabMark } from "../../src/lib/tabMark";
import {
  __resetPersistenceCoordinatorForTests,
  currentPersistenceLeaderGeneration,
  getPersistentSchemaState,
  requestImmediatePersist,
} from "../../src/lib/workspacePersistenceCoordinator";
import {
  hashCanonical,
  persistentLayoutProjection,
  persistentLayoutSignature,
} from "../../src/lib/persistentLayoutProjection";
import {
  __resetGroupingRuntimeForTests,
  markDurabilityPending,
  recordPersistOutcome,
  runLayoutTransition,
  useGroupingRuntimeStore,
} from "../../src/stores/groupingRuntimeStore";
import { __resetToastStoreForTests } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";

const singlePaneGrid: Workspace["gridTemplateId"] = "1x1";

function workspace(name: string): Workspace {
  const tab = {
    id: "tab-ordering",
    sessionId: "session-ordering",
    agentId: "claude-code",
    type: "terminal" as const,
  };
  return {
    id: "workspace-ordering",
    name,
    gridTemplateId: singlePaneGrid,
    panes: [{
      id: "pane-ordering",
      agentId: tab.agentId,
      sessionId: tab.sessionId,
      tabs: [tab],
      activeTabId: tab.id,
    }],
    splitColumns: [["pane-ordering"]],
    columnWidths: [1],
    rowHeightsPerCol: [[1]],
    status: "running",
    createdAt: 1,
  };
}

function workspaceWithDuplicateAndJunkSessions(): Workspace {
  const validAgentSessionId = "11111111-1111-4111-8111-111111111111";
  return {
    id: "workspace-request-parity",
    name: "Request parity",
    gridTemplateId: singlePaneGrid,
    panes: [{
      id: "pane-request-parity",
      agentId: "claude-code",
      sessionId: "session-winner",
      tabs: [
        {
          id: "tab-winner",
          sessionId: "session-winner",
          agentId: "claude-code",
          type: "terminal",
          agentKind: "claude",
          agentSessionId: validAgentSessionId,
          claudeSessionId: validAgentSessionId,
        },
        {
          id: "tab-duplicate",
          sessionId: "session-duplicate",
          agentId: "claude-code",
          type: "terminal",
          agentKind: "claude",
          agentSessionId: validAgentSessionId,
          claudeSessionId: validAgentSessionId,
        },
        {
          id: "tab-junk",
          sessionId: "session-junk",
          agentId: "claude-code",
          type: "terminal",
          agentKind: "claude",
          agentSessionId: "C:/work/agent id",
          claudeSessionId: "C:/work/agent id",
        },
      ],
      activeTabId: "tab-winner",
    }],
    splitColumns: [["pane-request-parity"]],
    columnWidths: [1],
    rowHeightsPerCol: [[1]],
    status: "running",
    createdAt: 1,
  };
}

function trackedPersistDraft(source: Workspace, revision: number) {
  const snapshot = persistentLayoutProjection([source]);
  const signature = persistentLayoutSignature([source]);
  const snapshotDigest = hashCanonical(snapshot);
  markDurabilityPending(
    revision,
    signature,
    snapshotDigest,
    currentPersistenceLeaderGeneration(),
  );
  const pending = useGroupingRuntimeStore.getState().durability;
  if (pending.status !== "pending") throw new Error("durability request was not marked pending");
  return {
    requestId: pending.requestId,
    revision,
    signature,
    snapshot,
    snapshotDigest,
  };
}

async function flushMicrotasks(iterations = 20): Promise<void> {
  await act(async () => {
    for (let index = 0; index < iterations; index += 1) await Promise.resolve();
  });
}

describe("SocketListener persistent write ordering", () => {
  // What the next mount loads from disk.
  let startupWorkspaces: unknown[] = [];
  let publishedWorkspaces: unknown[] = [];
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  const originalWorkspaceState = useWorkspaceListStore.getState();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    __resetGroupingRuntimeForTests();
    __resetPersistenceCoordinatorForTests();
    __resetToastStoreForTests();
    useWorkspaceListStore.setState(originalWorkspaceState, true);
    orderingMocks.claimLeader.mockResolvedValue(true);
    orderingMocks.getPtyMetadataSnapshot.mockResolvedValue({});
    orderingMocks.getWindowFragments.mockResolvedValue([]);
    if (publishedWorkspaces.length) {
      orderingMocks.getWindowFragments.mockResolvedValueOnce([{
        window_label: "main", workspaces: publishedWorkspaces, active_workspace_id: "pair",
      }]);
    }
    orderingMocks.listPets.mockResolvedValue([]);
    orderingMocks.loadPersistentData.mockResolvedValue({
      schemaVersion: 1,
      supported: true,
      data: {
        schema_version: 1,
        workspaces: startupWorkspaces,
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
    if (startupWorkspaces.length || publishedWorkspaces.length) {
      const actual = await vi.importActual<typeof import("../../src/lib/workspaceRestore")>("../../src/lib/workspaceRestore");
      orderingMocks.restoreWorkspaceConfigs.mockImplementationOnce(actual.restoreWorkspaceConfigs);
    }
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

  describe("an agy tab in the loaded layout", () => {
    beforeAll(() => {
      startupWorkspaces = [{
        id: "workspace-agy", name: "agy", grid_template_id: singlePaneGrid, created_at: 1,
        panes: [{ pane_id: "pane-agy", agent_id: "shell-starter", tabs: [{
          tab_id: "tab-agy", session_id: "session-agy", agent_id: "shell-starter",
          type: "terminal", last_process: "agy",
        }] }],
      }];
    });
    afterAll(() => { startupWorkspaces = []; });

    it("says once that the conversation is not resumed and how to continue it", () => {
      const notices = useToastStore.getState().toasts.filter(({ message }) => message.includes("agy --continue"));
      expect(notices).toHaveLength(1);
      expect(notices[0].message).toContain("1 件あります (agy / agy)");
    });

    it("clears the saved Gemini icon and notice only on explicit dismissal", () => {
      const restored = () => useWorkspaceListStore.getState().getWorkspace("workspace-agy")!;
      const notice = useToastStore.getState().toasts.find(({ message }) => message.includes("agy --continue"))!;
      expect(notice.action?.label).toBe("もう出さない");
      expect(resolveTabMark(restored().panes[0].tabs[0])?.kind).toBe("antigravity");
      act(() => notice.action!.run());
      expect(resolveTabMark(restored().panes[0].tabs[0])).toBeNull();
      expect(listAgyTabsToContinue([toConfig(restored())])).toEqual([]);
      expect(useToastStore.getState().toasts).not.toContain(notice);
    });

    it("keeps an automatically selected tab after the toast expires and clears it when visited", async () => {
      const restored = () => useWorkspaceListStore.getState().getWorkspace("workspace-agy")!;
      await act(async () => vi.advanceTimersByTimeAsync(31_000));
      expect(listAgyTabsToContinue([toConfig(restored())])).toHaveLength(1);
      const pane = document.createElement("div");
      pane.dataset.sessionId = restored().panes[0].sessionId;
      host!.appendChild(pane);
      act(() => pane.click());
      expect(listAgyTabsToContinue([toConfig(restored())])).toEqual([]);
      expect(resolveTabMark(restored().panes[0].tabs[0])).toBeNull();
    });
  });

  describe("a published layout with unvisited Gemini tabs", () => {
    const pair = (id: string) => ({
      id, name: id, grid_template_id: singlePaneGrid, created_at: 1,
      panes: [{ pane_id: "pane-" + id, agent_id: "shell-starter", active_tab_id: id + "-a",
        tabs: ["-a", "-b"].map((suffix) => ({
          tab_id: id + suffix, session_id: "session-" + id + suffix,
          agent_id: "shell-starter", type: "terminal", last_process: "agy",
        })),
      }],
    });
    beforeAll(() => { publishedWorkspaces = [pair("pair")]; });
    afterAll(() => { publishedWorkspaces = []; });

    it("keeps automatic selections pending and observes visits after reload and a later handoff", async () => {
      const pending = (id: string) => listAgyTabsToContinue([toConfig(
        useWorkspaceListStore.getState().getWorkspace(id)!,
      )]);
      expect(pending("pair")).toHaveLength(2);
      const actual = await vi.importActual<typeof import("../../src/lib/workspaceRestore")>("../../src/lib/workspaceRestore");
      orderingMocks.restoreWorkspaceConfigs.mockImplementationOnce(actual.restoreWorkspaceConfigs);
      orderingMocks.takePendingAdoption.mockResolvedValueOnce([pair("received")]);
      const event = "mycmux://window-adopt";
      const receive = vi.mocked(listen).mock.calls.find(([name]) => name === event)?.[1];
      act(() => receive!({ event, id: 1, payload: { to_label: "main" } }));
      await flushMicrotasks();
      expect(pending("received")).toHaveLength(2);
      act(() => useWorkspaceLayoutStore.getState().setActivePaneTab("pair", "pane-pair", "pair-b"));
      expect(pending("pair")).toHaveLength(1);
      expect(resolveTabMark(useWorkspaceListStore.getState().getWorkspace("pair")!.panes[0].tabs[1])).toBeNull();

      act(() => useWorkspaceListStore.getState().setActiveWorkspace("received"));
      const received = () => useWorkspaceListStore.getState().getWorkspace("received")!.panes[0];
      const pane = document.createElement("div");
      pane.dataset.sessionId = received().sessionId;
      host!.appendChild(pane);
      act(() => pane.click());
      expect(pending("received")).toHaveLength(1);
      expect(resolveTabMark(received().tabs[0])).toBeNull();
    });
  });

  describe("two restored Gemini tabs in one pane", () => {
    beforeAll(() => {
      startupWorkspaces = [{
        id: "pair", name: "pair", grid_template_id: singlePaneGrid, created_at: 1,
        panes: [{ pane_id: "pane-pair", agent_id: "shell-starter", active_tab_id: "first",
          tabs: ["first", "second"].map((id) => ({
            tab_id: id, session_id: "session-" + id, agent_id: "shell-starter",
            label: id, type: "terminal", last_process: "agy",
          })),
        }],
      }];
    });
    afterAll(() => { startupWorkspaces = []; });

    it("acknowledges only the tab opened by the user and keeps the other one for the next update", () => {
      const restored = () => useWorkspaceListStore.getState().getWorkspace("pair")!;
      expect(listAgyTabsToContinue([toConfig(restored())])).toHaveLength(2);
      act(() => useWorkspaceLayoutStore.getState().setActivePaneTab("pair", "pane-pair", "second"));
      expect(restored().panes[0].tabs.map((tab) => tab.lastProcess)).toEqual(["agy", undefined]);
      expect(listAgyTabsToContinue([toConfig(restored())])).toHaveLength(1);
      act(() => useWorkspaceLayoutStore.getState().setActivePaneTab("pair", "pane-pair", "first"));
      expect(listAgyTabsToContinue([toConfig(restored())])).toEqual([]);
      expect(useToastStore.getState().toasts.some(({ message }) => message.includes("agy --continue"))).toBe(false);
    });
  });

  it.each([
    { label: "empty", extra: { empty_grok: true }, warnings: 0 },
    { label: "missing", extra: { empty_grok: false }, warnings: 1 },
    { label: "unspecified", extra: {}, warnings: 1 },
  ])("only clears a confirmed unused Grok id with $label history", ({ extra, warnings }) => {
    const restored = workspace("Grok");
    Object.assign(restored.panes[0].tabs[0], {
      agentId: "grok", agentKind: "grok", agentSessionId: "11111111-1111-4111-8111-111111111111",
    });
    act(() => useWorkspaceListStore.setState({ workspaces: [restored] }));
    const event = "agent-restore-downgraded";
    const callback = vi.mocked(listen).mock.calls.find(([name]) => name === event)?.[1];
    expect(callback).toBeDefined();
    act(() => callback!({ event, id: 1, payload: {
      session_id: "session-ordering", kind: "grok", reason: "no history", ...extra,
    } }));
    const tab = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0];
    expect(tab.agentSessionId).toBe(warnings ? "11111111-1111-4111-8111-111111111111" : undefined);
    expect(tab.agentKind).toBe(warnings ? "grok" : undefined);
    expect(useToastStore.getState().toasts).toHaveLength(warnings);
    if (warnings) expect(useToastStore.getState().toasts[0].message).toContain("会話の記録が見つかりません");
  });

  it("shows a profile-only restore failure and preserves the saved Claude identity", async () => {
    const restored = workspace("profile");
    const id = "11111111-1111-4111-8111-111111111111";
    Object.assign(restored.panes[0].tabs[0], { agentKind: "claude", agentSessionId: id, claudeSessionId: id });
    act(() => useWorkspaceListStore.setState({ workspaces: [restored] }));
    const callback = vi.mocked(listen).mock.calls.find(([event]) => event === "claude-profile-restore-warning")?.[1];
    expect(callback).toBeDefined();
    act(() => callback!({ event: "claude-profile-restore-warning", id: 1,
      payload: { session_id: "session-ordering", reason: "profiles directory is read-only" } }));
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain("profiles directory is read-only");
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0]).toMatchObject({
      agentKind: "claude", agentSessionId: id, claudeSessionId: id,
    });
  });

  it("serializes a request preflight ahead of a later autosave and preserves the request ACK", async () => {
    const r1 = workspace("R1");
    const r2 = workspace("R2");
    let releaseR1!: (mappings: Record<string, never>) => void;
    orderingMocks.readAgentSessionMappings
      .mockImplementationOnce(() => new Promise((resolve) => { releaseR1 = resolve; }))
      .mockResolvedValue({});

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [r1],
        activeWorkspaceId: r1.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    const snapshot = persistentLayoutProjection([r1]);
    const snapshotDigest = hashCanonical(snapshot);
    const requestOutcome = requestImmediatePersist({
      requestId: "ordering-r1",
      revision: 11,
      signature: persistentLayoutSignature([r1]),
      snapshot,
      snapshotDigest,
    });
    await flushMicrotasks();
    expect(orderingMocks.readAgentSessionMappings).toHaveBeenCalledOnce();

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [r2],
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    expect(orderingMocks.savePersistentData).not.toHaveBeenCalled();

    releaseR1({});
    const outcome = await requestOutcome;
    await flushMicrotasks();

    const savedNames = orderingMocks.savePersistentData.mock.calls.map(
      ([saved]) => saved.workspaces[0]?.name,
    );
    expect(savedNames).toEqual(["R1", "R2"]);
    expect(outcome).toMatchObject({
      status: "saved",
      requestId: "ordering-r1",
      savedRevision: 11,
      savedDigest: snapshotDigest,
    });
    expect(savedNames.at(-1)).toBe("R2");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips a queued autosave after the leading autosave clears dirty", async () => {
    const r1 = workspace("R1");
    const r2 = workspace("R2");
    let releaseLeadingAutosave!: (mappings: Record<string, never>) => void;
    orderingMocks.readAgentSessionMappings
      .mockImplementationOnce(() => new Promise((resolve) => { releaseLeadingAutosave = resolve; }))
      .mockResolvedValue({});

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [r1],
        activeWorkspaceId: r1.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    expect(orderingMocks.readAgentSessionMappings).toHaveBeenCalledOnce();

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [r2],
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    expect(orderingMocks.savePersistentData).not.toHaveBeenCalled();

    releaseLeadingAutosave({});
    await flushMicrotasks();

    expect(orderingMocks.savePersistentData).toHaveBeenCalledOnce();
    expect(orderingMocks.savePersistentData.mock.calls[0][0].workspaces[0]?.name).toBe("R2");
    expect(orderingMocks.readAgentSessionMappings).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("repairs disk after an older frozen request follows a late-bound autosave", async () => {
    const stateA = workspace("A");
    const stateB = workspace("B");
    const stateC = workspace("C");
    let releaseLeadingAutosave!: (mappings: Record<string, never>) => void;
    orderingMocks.readAgentSessionMappings
      .mockImplementationOnce(() => new Promise((resolve) => { releaseLeadingAutosave = resolve; }))
      .mockResolvedValue({});

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [stateA],
        activeWorkspaceId: stateA.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    expect(orderingMocks.readAgentSessionMappings).toHaveBeenCalledOnce();

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [stateB],
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    const snapshot = persistentLayoutProjection([stateB]);
    const snapshotDigest = hashCanonical(snapshot);
    const requestOutcome = requestImmediatePersist({
      requestId: "ordering-frozen-b",
      revision: 12,
      signature: persistentLayoutSignature([stateB]),
      snapshot,
      snapshotDigest,
    });
    await flushMicrotasks();

    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [stateC],
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    expect(orderingMocks.savePersistentData).not.toHaveBeenCalled();

    releaseLeadingAutosave({});
    const outcome = await requestOutcome;
    await flushMicrotasks();
    await act(async () => vi.runAllTimersAsync());
    await flushMicrotasks();

    const savedNames = orderingMocks.savePersistentData.mock.calls.map(
      ([saved]) => saved.workspaces[0]?.name,
    );
    expect(savedNames).toEqual(["C", "B", "C"]);
    expect(outcome).toMatchObject({
      status: "saved",
      requestId: "ordering-frozen-b",
      savedRevision: 12,
      savedDigest: snapshotDigest,
    });
    expect(useWorkspaceListStore.getState().workspaces[0]?.name).toBe("C");
    expect(savedNames.at(-1)).toBe(useWorkspaceListStore.getState().workspaces[0]?.name);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not schedule an extra autosave when live layout still matches the request", async () => {
    const current = workspace("Current");
    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [current],
        activeWorkspaceId: current.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    orderingMocks.readAgentSessionMappings.mockClear();
    orderingMocks.getWindowFragments.mockClear();
    orderingMocks.savePersistentData.mockClear();

    const snapshot = persistentLayoutProjection([current]);
    const snapshotDigest = hashCanonical(snapshot);
    await expect(requestImmediatePersist({
      requestId: "ordering-current-request",
      revision: 13,
      signature: persistentLayoutSignature([current]),
      snapshot,
      snapshotDigest,
    })).resolves.toMatchObject({
      status: "saved",
      requestId: "ordering-current-request",
      savedDigest: snapshotDigest,
    });
    await flushMicrotasks();
    await act(async () => vi.runAllTimersAsync());
    await flushMicrotasks();

    expect(orderingMocks.savePersistentData).toHaveBeenCalledOnce();
    expect(orderingMocks.savePersistentData.mock.calls[0][0].workspaces[0]?.name).toBe("Current");
    expect(orderingMocks.readAgentSessionMappings).not.toHaveBeenCalled();
    expect(orderingMocks.getWindowFragments).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  async function startAutosave() {
    const current = workspace("New layout");
    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [current],
        activeWorkspaceId: current.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    expect(orderingMocks.savePersistentData).toHaveBeenCalledOnce();
  }

  it("stays silent when an autosave retry succeeds within a minute", async () => {
    orderingMocks.savePersistentData.mockRejectedValueOnce(new Error("busy"));
    await startAutosave();
    expect(useToastStore.getState().toasts).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(orderingMocks.savePersistentData).toHaveBeenCalledTimes(2);
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("warns once after a minute and clears the warning on the first successful idle retry", async () => {
    orderingMocks.savePersistentData.mockRejectedValue(new Error("busy"));
    await startAutosave();
    expect(useToastStore.getState().toasts).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(59_999));
    expect(useToastStore.getState().toasts).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const notices = useToastStore.getState().toasts;
    expect(notices.map(toast => toast.message)).toEqual(["配置を保存できていません。自動でやり直しています"]);

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(useToastStore.getState().toasts).toEqual(notices);
    const failures = orderingMocks.savePersistentData.mock.calls.length;
    expect(failures).toBeGreaterThan(1);
    orderingMocks.savePersistentData.mockResolvedValue(undefined);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(orderingMocks.savePersistentData).toHaveBeenCalledTimes(failures + 1);
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not repeat a dismissed save warning as new edits fail", async () => {
    orderingMocks.savePersistentData.mockRejectedValue(new Error("busy"));
    await startAutosave();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(useToastStore.getState().toasts).toHaveLength(1);
    useToastStore.getState().dismissToast(useToastStore.getState().toasts[0].id);
    act(() => useWorkspaceListStore.setState({ workspaces: [workspace("Another edit")] }));
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("retries a failed production request and clears its failed durability state", async () => {
    const current = workspace("Retry current");
    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [current],
        activeWorkspaceId: current.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    vi.clearAllTimers();
    await flushMicrotasks();
    orderingMocks.savePersistentData.mockClear();
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    orderingMocks.savePersistentData
      .mockRejectedValueOnce(new Error("first production save failed"))
      .mockResolvedValue(undefined);

    const outcome = await requestImmediatePersist(trackedPersistDraft(current, 21));
    recordPersistOutcome(outcome);
    expect(outcome).toMatchObject({
      status: "failed",
      retryScheduled: true,
      failureGeneration: 1,
    });
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({
      status: "failed",
      failureGeneration: 1,
    });
    __resetToastStoreForTests();
    expect(vi.getTimerCount()).toBe(2); // One retry and one delayed warning.

    const retryTimerIndex = timerSpy.mock.calls.findLastIndex(([, delay]) => delay === 5_000);
    expect(retryTimerIndex).toBeGreaterThanOrEqual(0);
    clearTimeout(timerSpy.mock.results[retryTimerIndex]?.value as ReturnType<typeof setTimeout>);
    (timerSpy.mock.calls[retryTimerIndex]?.[0] as () => void)();
    await flushMicrotasks(200);

    expect(orderingMocks.savePersistentData).toHaveBeenCalledTimes(2);
    expect(orderingMocks.savePersistentData.mock.calls.map(
      ([saved]) => saved.workspaces[0]?.name,
    )).toEqual(["Retry current", "Retry current"]);
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({ status: "saved" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries only the newest failed generation and supersedes the matching failure", async () => {
    const current = workspace("Newest current");
    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [current],
        activeWorkspaceId: current.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    vi.clearAllTimers();
    await flushMicrotasks();
    orderingMocks.savePersistentData.mockClear();
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    orderingMocks.savePersistentData
      .mockRejectedValueOnce(new Error("older request failed"))
      .mockRejectedValueOnce(new Error("newer request failed"))
      .mockResolvedValue(undefined);

    const olderOutcome = await requestImmediatePersist(trackedPersistDraft(workspace("Older"), 31));
    recordPersistOutcome(olderOutcome);
    expect(olderOutcome).toMatchObject({ status: "failed", failureGeneration: 1 });
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({
      status: "failed",
      failureGeneration: 1,
    });

    const newerOutcome = await requestImmediatePersist(trackedPersistDraft(workspace("Newer"), 32));
    recordPersistOutcome(newerOutcome);
    expect(newerOutcome).toMatchObject({ status: "failed", failureGeneration: 2 });
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({
      status: "failed",
      failureGeneration: 2,
    });
    __resetToastStoreForTests();
    expect(vi.getTimerCount()).toBe(2); // One retry and one delayed warning.

    const retryTimerIndex = timerSpy.mock.calls.findLastIndex(([, delay]) => delay === 5_000);
    expect(retryTimerIndex).toBeGreaterThanOrEqual(0);
    clearTimeout(timerSpy.mock.results[retryTimerIndex]?.value as ReturnType<typeof setTimeout>);
    (timerSpy.mock.calls[retryTimerIndex]?.[0] as () => void)();
    await flushMicrotasks(200);

    expect(orderingMocks.savePersistentData.mock.calls.map(
      ([saved]) => saved.workspaces[0]?.name,
    )).toEqual(["Older", "Newer", "Newest current"]);
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({
      status: "saved",
      requestId: newerOutcome.requestId,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-arms the production retry queue after a transition blocks an attempt", async () => {
    const current = workspace("Re-arm current");
    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [current],
        activeWorkspaceId: current.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    vi.clearAllTimers();
    await flushMicrotasks();
    orderingMocks.savePersistentData.mockClear();
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    orderingMocks.savePersistentData
      .mockRejectedValueOnce(new Error("retry must re-arm"))
      .mockResolvedValue(undefined);

    const outcome = await requestImmediatePersist(trackedPersistDraft(current, 41));
    recordPersistOutcome(outcome);
    expect(outcome).toMatchObject({ status: "failed", failureGeneration: 1 });
    __resetToastStoreForTests();
    expect(vi.getTimerCount()).toBe(2); // One retry and one delayed warning.

    const firstRetryTimerIndex = timerSpy.mock.calls.findLastIndex(([, delay]) => delay === 5_000);
    expect(firstRetryTimerIndex).toBeGreaterThanOrEqual(0);
    clearTimeout(timerSpy.mock.results[firstRetryTimerIndex]?.value as ReturnType<typeof setTimeout>);
    runLayoutTransition("grouping-commit", () => {
      (timerSpy.mock.calls[firstRetryTimerIndex]?.[0] as () => void)();
    });
    await flushMicrotasks();
    expect(orderingMocks.savePersistentData).toHaveBeenCalledOnce();
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({
      status: "failed",
      failureGeneration: 1,
    });
    expect(vi.getTimerCount()).toBe(2); // One retry and one delayed warning.

    const rearmedTimerIndex = timerSpy.mock.calls.findLastIndex(([, delay]) => delay === 15_000);
    expect(rearmedTimerIndex).toBeGreaterThan(firstRetryTimerIndex);
    clearTimeout(timerSpy.mock.results[rearmedTimerIndex]?.value as ReturnType<typeof setTimeout>);
    (timerSpy.mock.calls[rearmedTimerIndex]?.[0] as () => void)();
    await flushMicrotasks(200);

    expect(orderingMocks.savePersistentData).toHaveBeenCalledTimes(2);
    expect(useGroupingRuntimeStore.getState().durability).toMatchObject({ status: "saved" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the production request serializer for duplicate and junk agent sessions", async () => {
    const current = workspaceWithDuplicateAndJunkSessions();
    act(() => {
      useWorkspaceListStore.setState((state) => ({
        workspaces: [current],
        activeWorkspaceId: current.id,
        layoutRevision: state.layoutRevision + 1,
      }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await flushMicrotasks();
    orderingMocks.savePersistentData.mockClear();

    const snapshot = persistentLayoutProjection([current]);
    const snapshotDigest = hashCanonical(snapshot);
    await expect(requestImmediatePersist({
      requestId: "request-production-parity",
      revision: 51,
      signature: persistentLayoutSignature([current]),
      snapshot,
      snapshotDigest,
    })).resolves.toMatchObject({ status: "saved" });
    await flushMicrotasks();
    await act(async () => vi.runAllTimersAsync());
    await flushMicrotasks();

    expect(orderingMocks.savePersistentData).toHaveBeenCalledOnce();
    const savedTabs = orderingMocks.savePersistentData.mock.calls[0][0]
      .workspaces[0]?.panes[0]?.tabs;
    expect(savedTabs?.[0]).toMatchObject({
      tab_id: "tab-winner",
      agent_session_id: "11111111-1111-4111-8111-111111111111",
      claude_session_id: "11111111-1111-4111-8111-111111111111",
    });
    expect(savedTabs?.[1]).toMatchObject({
      tab_id: "tab-duplicate",
      agent_session_id: null,
      claude_session_id: null,
    });
    expect(savedTabs?.[2]).toMatchObject({
      tab_id: "tab-junk",
      agent_session_id: null,
      claude_session_id: null,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
