// @vitest-environment jsdom
import { act, createElement } from "react";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  label: "main",
  handoff: vi.fn(async (_label: string, _event: string, _payload: unknown) => {}),
  takePending: vi.fn(async (): Promise<import("../../src/lib/ipc").WorkspaceConfig[]> => []),
  close: null as null | ((event: { preventDefault: () => void }) => Promise<void>),
  confirm: vi.fn<typeof import("../../src/lib/paneCloseConfirmation").confirmPaneClose>(async () => true),
  intent: vi.fn(async (_closing: boolean, _persist?: true) => {}),
  dispatchIntent: vi.fn<(args: { closing: boolean; sequence?: number }) => Promise<void>>(),
  kill: vi.fn(async (_id: string) => {}),
  destroy: vi.fn(async (_entries?: ClosedPaneEntry[]) => {}),
  save: vi.fn<typeof import("../../src/lib/ipc").savePersistentData>(async () => {}),
  noteLayoutClose: vi.fn<typeof import("../../src/lib/ipc").noteLayoutClose>(async () => {}),
  workspaceCleanup: vi.fn(async (_command: string, _args: unknown) => {}),
  publish: vi.fn(async (_fragment: import("../../src/lib/ipc").WindowFragment) => {}),
  release: vi.fn(async () => 0),
  response: vi.fn(async (_id: string, _result: unknown, _error: string | null) => {}),
  quit: vi.fn(async () => {}),
  quitLastTrialWindow: vi.fn(async (_args: unknown) => false),
  prepared: vi.fn(async () => {}),
  saved: vi.fn(async (_attempt: number) => {}),
  wire: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null),
  fragments: [] as Array<Record<string, unknown>>,
  metadata: vi.fn(async () => ({})),
  getFragments: vi.fn(async (): Promise<Array<Record<string, unknown>>> => []),
  events: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  label: mocks.label,
  outerPosition: async () => ({ x: 0, y: 0 }), scaleFactor: async () => 1,
  onCloseRequested: async (handler: typeof mocks.close) => { mocks.close = handler; return () => {}; },
  destroy: mocks.destroy,
}) }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: mocks.handoff, listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
  mocks.events.set(name, handler); return () => { mocks.events.delete(name); };
} }));
vi.mock("../../src/lib/paneCloseConfirmation", () => ({ confirmPaneClose: mocks.confirm }));
// The production constant is read on import, before a test can set its platform.
vi.mock("../../src/lib/keybindings", async original => {
  const keys = await original<typeof import("../../src/lib/keybindings")>();
  return { ...keys, get IS_MAC() { return keys.isMacPlatform(); } };
});
vi.mock("@tauri-apps/api/core", async (original) => {
  const actual = await original<typeof import("@tauri-apps/api/core")>();
  return {
    ...actual,
    invoke: (command: string, args?: Parameters<typeof actual.invoke>[1]) => {
      if (command === "publish_window_fragment" && (args as { readCloseIntentDocument?: boolean })?.readCloseIntentDocument) {
        return Promise.resolve(0);
      }
      if (command === "quit_last_trial_window") return mocks.quitLastTrialWindow(args);
      if (command.startsWith("agent_wire_")) return mocks.wire(command, args);
      if (command === "note_layout_close" || command === "remove_workspace_scrollback") return mocks.workspaceCleanup(command, args);
      return command === "set_window_close_intent"
        ? mocks.dispatchIntent(args as { closing: boolean; sequence?: number })
        : actual.invoke(command, args);
    },
  };
});
vi.mock("../../src/lib/ipc", async (original) => {
  const actual = await original<typeof import("../../src/lib/ipc")>();
  const settings = { schema_version: 1, theme_id: "default", font_size: 14, line_height: 1.2, font_family: "monospace" };
  return { ...actual,
    claimLeader: async () => true,
    loadPersistentData: async () => ({ supported: true, schemaVersion: 1, data: { schema_version: 1, workspaces: [], settings } }),
    getAppSettings: async () => settings,
    takePendingAdoption: mocks.takePending, getWindowFragments: mocks.getFragments,
    releaseWorkspaces: mocks.release, publishWindowFragment: mocks.publish, sendSocketResponse: mocks.response, getPtyMetadataSnapshot: mocks.metadata,
    listRunningSessionIds: async () => [],
    readAgentSessionMappings: async () => ({}), listPets: async () => [], setAppFrontendVisible: async () => {},
    noteLayoutClose: mocks.noteLayoutClose,
    savePersistentData: mocks.save, setWindowCloseIntent: (closing: boolean, destroy = false, entries?: ClosedPaneEntry[]) =>
      destroy ? mocks.destroy(entries) : mocks.intent(closing),
    killSession: mocks.kill, quitApp: mocks.quit, quitPrepared: mocks.prepared, quitSaved: mocks.saved,
  };
});

const feedback = vi.hoisted(() => ({ send: vi.fn(), status: vi.fn() }));
vi.mock("../../src/components/feedback/feedbackApi", () => ({
  getFeedbackDestinationStatus: feedback.status,
  sendFeedback: feedback.send,
}));
import { FeedbackDialog } from "../../src/components/feedback/FeedbackDialog";
import { registerFeedbackWindowCloseGuard } from "../../src/components/feedback/feedbackWindowClose";

import { cancelAppConfirmations } from "../../src/lib/appConfirmation";
import * as socketListener from "../../src/components/layout/SocketListener";
import { useWorkspacePersist, toConfig, toTransferConfig, __resetWindowCloseStateForTests, WINDOW_CLOSE_TIMEOUT_MS } from "../../src/components/layout/SocketListener";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { WINDOW_REGISTRY_CHANGED_EVENT, type WindowFragment } from "../../src/lib/ipc";
import { resetWindowContextCacheForTests, setWindowRole } from "../../src/lib/windowContext";
import { __resetPersistenceCoordinatorForTests, getPersistentSchemaState } from "../../src/lib/workspacePersistenceCoordinator";
import { __resetGroupingRuntimeForTests } from "../../src/stores/groupingRuntimeStore";
import type { Workspace } from "../../src/types";
import { closePreparedTrialWindow } from "../../src/components/layout/SocketListener";
import { closePaneOperation } from "../../src/lib/paneCloseOperation";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import * as history from "../../src/stores/closedPaneStore";
import { getClosedPaneEntries, popClosedPane, returnClosedPanes, type ClosedPaneEntry } from "../../src/stores/closedPaneStore";
import * as ipc from "../../src/lib/ipc";
import * as core from "@tauri-apps/api/core";
import * as wireProduct from "../../src/lib/agentWireProduct";
import { reopenClosedTrialWindow, reopenTrialRecovery } from "../../src/lib/trialClosedTab";
import { restoreWorkspaceConfigs } from "../../src/lib/workspaceRestore";
import {
  TRIAL_CLOSE_ANSWER_LIMIT_MS, publishTrialWindowFragment, trialClosePresentation, wireTabs, type AgentWireTab, type TrialCloseResult,
} from "../../src/lib/agentWireProduct";
import { closeWorkspaceAfterConfirmation, prepareTrialWorkspaceClose } from "../../src/lib/workspaceClose";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useToastStore } from "../../src/stores/toastStore";
import { dashboardDraftOwner, discardArtifactDraft, getArtifactDraft, putArtifactDraft } from "../../src/stores/artifactDraftStore";
import {
  CLOSING_NOTICE_QUIT, CLOSING_NOTICE_TAB, CLOSING_NOTICE_WINDOW, CLOSING_STILL_RUNNING, beginTrialClose, clearClosingNotice,
  endTrialClose, isTrialCloseRunning, showClosingNotice, showTabClosingNotice, turnAwayTrialClose, useClosingNoticeStore,
} from "../../src/stores/closingNoticeStore";
import { isAccountManagementBlocked, setAppShellClosing } from "../../src/lib/mainDashboardRequests";
import { sampleSeat } from "../helpers/sampleSeat";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";

function trialReceipt(phase: TrialCloseResult["phase"] = "confirm"): TrialCloseResult {
  const targets = wireTabs(useWorkspaceListStore.getState().workspaces, { kind: "window" });
  return { operation: "synthetic-close", phase, trialTabs: [], trialTargets: [],
    targets: targets.map(tab => ({ tab, epoch: "17", result: "untouched", error: null })) };
}

function bootTrial() {
  vi.stubGlobal("__MYCMUX_AGENT_WIRE_BOOT__", { runningEnabled: true, generation: "synthetic-generation" });
  vi.stubGlobal("__MYCMUX_AGENT_WIRE_DOCUMENT__", "synthetic-document");
}

function workspace(): Workspace {
  const tabs = ["victim-a", "victim-b"].map((sessionId) => ({ id: sessionId, sessionId, agentId: "shell", type: "terminal" as const }));
  return { id: "victim-ws", name: "Victim", gridTemplateId: "single", status: "running", createdAt: 1,
    panes: [{ id: "victim-pane", agentId: "shell", sessionId: "victim-a", tabs, activeTabId: "victim-a" }],
    splitColumns: [["victim-pane"]], columnWidths: [1], rowHeightsPerCol: [[1]],
  };
}
describe("native close-request path scopes its victims to the closing window", () => {
  let root: Root; let host: HTMLDivElement;
  const original = useWorkspaceListStore.getState();
  const alive = new Set<string>();
  beforeEach(() => {
    vi.clearAllMocks(); mocks.close = null; mocks.events.clear();
    mocks.wire.mockReset().mockResolvedValue(null);
    // Unless quit takes ownership, the renderer must continue its own close. This
    // can happen even with an empty peer list when another window is opening.
    mocks.quitLastTrialWindow.mockReset().mockResolvedValue(false);
    __resetWindowCloseStateForTests();
    mocks.metadata.mockReset().mockResolvedValue({});
    mocks.getFragments.mockReset().mockImplementation(async () => mocks.fragments);
    mocks.save.mockReset().mockResolvedValue(undefined);
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.intent.mockReset().mockResolvedValue(undefined);
    mocks.destroy.mockReset().mockResolvedValue(undefined);
    __resetGroupingRuntimeForTests(); __resetPersistenceCoordinatorForTests();
    setWindowRole(false); resetWindowContextCacheForTests();
    // A close may finish before asking. Never leave a one-shot answer for the next test.
    mocks.confirm.mockReset().mockResolvedValue(true);
    mocks.takePending.mockReset().mockResolvedValue([]);
    alive.clear(); ["victim-a", "victim-b", "keeper-a", "keeper-b"].forEach((id) => alive.add(id));
    mocks.kill.mockImplementation(async (id) => { alive.delete(id); });
    const keeper = workspace();
    keeper.id = "keeper-ws";
    keeper.panes[0].id = "keeper-pane";
    keeper.panes[0].sessionId = "keeper-a";
    keeper.panes[0].activeTabId = "keeper-a";
    keeper.panes[0].tabs = ["keeper-a", "keeper-b"].map((sessionId) => ({
      id: sessionId, sessionId, agentId: "shell", type: "terminal" as const,
    }));
    mocks.fragments = [{ window_label: "mycmux-w9", workspaces: [toTransferConfig(keeper)] }];
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  });
  afterEach(async () => {
    cancelAppConfirmations();
    await act(async () => root.unmount()); host.remove();
    vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    useWorkspaceListStore.setState(original, true); setWindowRole(false);
  });
  async function boot(label: string) {
    mocks.label = label; resetWindowContextCacheForTests();
    const Harness = () => { useWorkspacePersist(); return null; };
    await act(async () => root.render(createElement(Harness)));
    await vi.waitFor(() => expect(getPersistentSchemaState().status).toBe("supported"), { timeout: 10_000 });
    expect(mocks.close).not.toBeNull();
  }
  it("C2BF confirms the window targets that appeared during close publication", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.confirm.mockResolvedValue(false);
    mocks.publish.mockImplementationOnce(async () => {
      const current = workspace();
      current.panes[0].tabs.push({ id: "added", sessionId: "synthetic-added", agentId: "shell", type: "terminal" });
      useWorkspaceListStore.setState({ workspaces: [current] });
    });
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      return (value as { request: { action: string } }).request.action === "prepare" ? trialReceipt() : null;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    const panes = (mocks.confirm.mock.lastCall as unknown as [Workspace["panes"], string] | undefined)?.[0];
    expect(panes?.flatMap(pane => pane.tabs.map(tab => tab.sessionId))).toContain("synthetic-added");
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  it("C2I tells the person why the window stayed open when a trial close is refused", async () => {
    await boot("mycmux-w2");
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      if ((value as { request: { action: string } }).request.action === "prepare") throw new Error("trial_close_conversation_busy");
      return null;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map(toast => [toast.kind, toast.message])).toEqual([[
      "error", "ウィンドウを閉じられませんでした。タブの停止を確認できません。会話の状態を確認してから閉じてください。",
    ]]);
  });

  it.each([
    ["NativePaneShell", "const close = async () =>", "  const themeVars", "close"],
    ["DetachedPaneShell", "const closePane = async () =>", "  return (", "closePane"],
    ["AppShell", "const handleCloseWorkspace = useCallback(", "  const handleCancelSetup", "handleCloseWorkspace"],
  ])("C2BF uses the reserved targets in %s even when a target appeared during preparation", async (file, start, end, handler) => {
    const text = readFileSync("src/components/layout/" + file + ".tsx", "utf8");
    const body = text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));
    const confirm = vi.fn(async (_panes: Workspace["panes"]) => true);
    const finish = vi.fn(async (_plan: TrialCloseResult) => {});
    const cancelled = vi.fn(async (_plan: TrialCloseResult) => {});
    const direct = vi.fn(async (_operation: string) => {});
    const initial = workspace();
    const prepare = async () => {
      const current = workspace();
      current.panes[0].tabs.push({ id: "added", sessionId: "synthetic-added", agentId: "shell", type: "terminal" });
      useWorkspaceListStore.setState({ workspaces: [current] });
      return trialReceipt();
    };
    const dependencies = {
      agentWireTrialBoot: () => true, useWorkspaceListStore,
      prepareTrialWorkspaceClose: prepare, prepareTrialWindowClose: prepare,
      confirmPaneClose: confirm, closeWorkspaceAfterConfirmation: (_id: string, ...args: Parameters<typeof finish>) => finish(...args),
      closePreparedTrialWindow: finish, closeWindowWorkspacesAndDestroy: vi.fn(),
      trialClosePresentation, useCallback: (invoke: unknown) => invoke,
      panes: initial.panes, pane: initial.panes[0], tabs: initial.panes[0].tabs,
      closing: false, setClosing: vi.fn(), setFailed: vi.fn(), setError: vi.fn(),
      tearoutStrings: { failed: "synthetic close failure" }, cancelTrialClose: direct,
      cancelPreparedTrialClose: cancelled,
      getWindowFragments: async () => [], windowLabel: () => "synthetic-window",
      beginLayoutOperation: () => () => {},
      // C3 R0 review Q-2: the torn-out windows say they are closing, as a window's X does.
      showClosingNotice, showTabClosingNotice, clearClosingNotice,
      // Review R3-1: they hold the window's close mark, as its X does.
      beginTrialClose, endTrialClose, turnAwayTrialClose,
    };
    const run = new Function(...Object.keys(dependencies), ts.transpile(
      body + "\nreturn " + handler + ";",
    ))(...Object.values(dependencies));
    await run(initial.id);
    clearClosingNotice();
    expect(confirm.mock.calls[0][0].flatMap(pane => pane.tabs.map(tab => tab.sessionId))).toContain("synthetic-added");
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ operation: "synthetic-close" }), expect.any(Set));
    // C3 R0: the plan a refused confirm prepared again is cancelled through the caller's own plan.
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ operation: "synthetic-close" }));
    expect(direct).not.toHaveBeenCalled();
  });

  it.each(["partial", "complete"] as const)("C2BF keeps the replacement after a %s workspace close reply", async phase => {
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: null });
    usePaneMetadataStore.setState({ metadata: { "replacement-pty": { cwd: "/fixture/replacement" } } });
    bootTrial();
    const prepared = trialReceipt();
    mocks.wire.mockImplementation(async (_command, value) => {
      const { action } = (value as { request: { action: string } }).request;
      if (action === "observe") return prepared;
      if (action === "confirm") {
        const replacement = workspace();
        replacement.panes[0].tabs[0] = { ...replacement.panes[0].tabs[0], sessionId: "replacement-pty" };
        useWorkspaceListStore.setState({ workspaces: [replacement] });
        return { ...prepared, phase, targets: prepared.targets.map((target, index) => ({
          ...target, result: index === 0 || phase === "complete" ? "stopped" : "refused",
        })) };
      }
      return prepared;
    });
    await closeWorkspaceAfterConfirmation("victim-ws", prepared).catch(() => {});
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].tabs[0].sessionId).toBe("replacement-pty");
    expect(usePaneMetadataStore.getState().metadata["replacement-pty"]?.cwd).toBe("/fixture/replacement");
  });

  it.each(["delayed", "failed"])("records five unopened terminals before a %s trial workspace finalize", async outcome => {
    bootTrial();
    const live = workspace();
    const pane = live.panes[0];
    const sessions = Array.from({ length: 5 }, (_, index) => "dormant-" + index);
    pane.tabs = sessions.map((sessionId, index) => ({
      id: "tab-" + index, sessionId, agentId: "shell", type: "terminal",
      agentKind: "codex", agentSessionId: "conversation-" + index,
    }));
    pane.sessionId = sessions[0];
    pane.activeTabId = pane.tabs[0].id;
    pane.tabs.push({ id: "menu", sessionId: "launcher", agentId: "shell", type: "launcher" });
    useWorkspaceListStore.setState({ workspaces: [live], activeWorkspaceId: null });
    vi.spyOn(history, "pushClosedWorkspace").mockReturnValue(0);
    const prepared = trialReceipt();
    for (const target of prepared.targets) target.epoch = null;
    mocks.wire.mockResolvedValueOnce(prepared).mockResolvedValueOnce({
      ...prepared, phase: "complete", trialTabs: ["trial"],
      targets: prepared.targets.map(target => ({ ...target, result: "stopped" })),
    });
    let finish!: () => void;
    const finalize = vi.spyOn(wireProduct, "finalizeTrialClose").mockImplementation(() => new Promise<void>((resolve, reject) => {
      finish = outcome === "failed" ? () => reject(new Error("finalize failed")) : resolve;
    }));
    const closing = closeWorkspaceAfterConfirmation(live.id, prepared);
    await vi.waitFor(() => expect(finalize).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(useWorkspaceListStore.getState().getWorkspace(live.id)).toBeUndefined();
    expect(mocks.workspaceCleanup.mock.calls).toEqual([
      ["note_layout_close", {
        workspaceIds: [live.id], tabs: { workspace: sessions }, trialTabIds: ["trial"],
        snapshot: [expect.objectContaining({ id: live.id, panes: [expect.objectContaining({
          tabs: [...sessions.map(session_id => expect.objectContaining({ session_id })), expect.objectContaining({ type: "launcher" })],
        })] })],
      }],
      ["remove_workspace_scrollback", { workspaceId: live.id, sessionIds: [] }],
    ]);
    expect(mocks.workspaceCleanup.mock.invocationCallOrder[0]).toBeLessThan(finalize.mock.invocationCallOrder[0]);
    finish();
    if (outcome === "failed") await expect(closing).rejects.toThrow("finalize failed");
    else await expect(closing).resolves.toMatchObject({ closed: true, killedSessionIds: [] });
  });

  it("C2FR-003 retains the declared prompt in a saved workspace after a refused stop", async () => {
    const live = workspace();
    const pane = live.panes[0];
    const prompt = "Send the sample request";
    pane.tabs.unshift({
      id: "proposal", sessionId: "proposal-placeholder", agentId: "shell", type: "terminal",
      lifecycle: "declared", declaredTarget: "codex", declaredPrompt: prompt,
    }, { id: "document", sessionId: "document-placeholder", agentId: "shell", type: "browser" });
    useWorkspaceListStore.setState({ workspaces: [live], activeWorkspaceId: null });
    bootTrial();
    const prepared = trialReceipt();
    mocks.wire.mockImplementation(async (_command, value) => {
      const { action } = (value as { request: { action: string } }).request;
      if (action !== "confirm") return prepared;
      return { ...prepared, phase: "partial", targets: prepared.targets.map(target => ({
        ...target, result: target.tab.id === "victim-a" ? "refused" : "untouched",
      })) };
    });
    await expect(closeWorkspaceAfterConfirmation(live.id, prepared)).rejects.toThrow();
    const kept = useWorkspaceListStore.getState().getWorkspace(live.id)!;
    expect(kept.panes[0].tabs.map(tab => tab.id)).toEqual(["proposal", "document", "victim-a", "victim-b"]);
    const saved = toConfig(kept);
    expect(saved.panes[0].tabs?.find(tab => tab.tab_id === "proposal")?.declared_prompt).toBe(prompt);
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    const ids = restoreWorkspaceConfigs([saved]).restoredWorkspaceIds;
    expect(useWorkspaceListStore.getState().getWorkspace(ids[0]!)?.panes[0].tabs
      .find(tab => tab.id === "proposal")?.declaredPrompt).toBe(prompt);
  });

  it("C2FR-004 reopens all 33 confirmed stops in their original tab order", async () => {
    const current = workspace();
    const pane = current.panes[0];
    const place = { workspaceId: current.id, paneId: pane.id };
    pane.tabs = [33, 34].map(index => ({
      id: "survivor-" + index, sessionId: "sample-pty-" + index, cwd: "/fixture/work-" + index,
      type: "terminal" as const, agentId: "shell",
    }));
    pane.sessionId = pane.tabs[0]!.sessionId;
    pane.activeTabId = pane.tabs[0]!.id;
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    bootTrial();
    const save = vi.spyOn(socketListener, "saveTrialRecoveredLayout").mockResolvedValue(undefined);
    const claim = vi.spyOn(wireProduct, "claimTrialRecovery").mockImplementation(async closed => closed);
    const accepted: string[] = [];
    mocks.wire.mockImplementation(async (_command, value) => {
      const { request } = value as { request: { action: string; tab?: string } };
      if (request.action === "acknowledgeRecovery") accepted.push(request.tab!);
      if (request.action === "placement") return { generation: "synthetic-generation", revision: "layout", tabs: [] };
      return null;
    });
    for (let index = 32; index >= 0; index--) {
      await reopenTrialRecovery({
        kind: "recovery", operation: "sample-close", order: "1",
        snapshot: { place, workspaceName: current.name, paneIndex: 0, tabIndex: index, reopenId: "restored-" + index,
          insertIndex: 0, tab: { agent_id: "shell", type: "terminal", cwd: "/fixture/work-" + index } },
      });
    }
    expect(claim).toHaveBeenCalledTimes(33);
    expect(accepted).toHaveLength(33);
    expect(save).toHaveBeenCalledTimes(33);
    expect(useWorkspaceListStore.getState().getWorkspace(current.id)?.panes[0].tabs.map(tab => tab.cwd))
      .toEqual(Array.from({ length: 35 }, (_, index) => "/fixture/work-" + index));
  });

  it("0912-008 keeps a newly edited document when a trial close reports all targets stopped", async () => {
    const drafts = await import("../../src/stores/artifactDraftStore");
    const current = workspace();
    const pane = current.panes[0];
    pane.tabs[0].type = "browser";
    current.panes.push({
      ...pane, id: "stay", sessionId: "keeper-a", activeTabId: "keeper-a",
      tabs: [{ id: "keeper-a", sessionId: "keeper-a", agentId: "shell", type: "terminal" }],
    });
    current.splitColumns = [[pane.id, "stay"]];
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    bootTrial();
    const plan = trialReceipt();
    plan.targets = plan.targets.filter(target => target.tab.place.paneId === pane.id);
    const late = {
      owner: "victim-a", sourcePath: "memo.md", sourceMtimeMs: null, content: "still here",
      dirty: true, revision: 1, editId: Symbol(),
    };
    mocks.wire.mockImplementation(async (_command, value) => {
      const { action } = (value as { request: { action: string } }).request;
      if (action === "placement") return { generation: "synthetic-generation", revision: "layout", tabs: [] };
      if (action !== "confirm") return plan;
      drafts.putArtifactDraft("trial-late", late);
      return { ...plan, phase: "complete", targets: plan.targets.map(target => ({ ...target, result: "stopped" })) };
    });
    try {
      const result = await closePaneOperation({ kind: "pane", workspaceId: current.id, paneId: pane.id }, "ui");
      expect(result.closedTabIds).toEqual(["victim-b"]);
      expect(useWorkspaceListStore.getState().getWorkspace(current.id)?.panes[0].tabs.map(tab => tab.id))
        .toEqual(["victim-a"]);
      expect(drafts.getArtifactDraft("trial-late")).toBe(late);
    } finally {
      drafts.discardArtifactDraft("trial-late");
    }
  });

  it("C2FR-008 includes a stopped trial conversation in pane-close confirmation", async () => {
    const current = workspace();
    const pane = current.panes[0];
    const second = { ...pane, id: "keeper-place", sessionId: pane.tabs[1]!.sessionId,
      tabs: [pane.tabs[1]!], activeTabId: pane.tabs[1]!.id };
    pane.tabs = [pane.tabs[0]!];
    current.panes.push(second);
    current.splitColumns = [[pane.id, second.id]];
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    bootTrial();
    const place = { workspaceId: current.id, paneId: pane.id };
    const trialTab = { tabId: "sample-stopped", allocation: "fixture-allocation", place, activity: "stopped", hasHistory: true };
    const receipt = { ...trialReceipt(), targets: trialReceipt().targets.slice(0, 1),
      trialTabs: [trialTab.tabId], trialTargets: [{ ...trialTab, result: "stopped", error: null }] };
    const actions: string[] = [];
    mocks.confirm.mockResolvedValue(false);
    mocks.wire.mockImplementation(async (_command, value) => {
      const { request } = value as { request: { action: string } };
      actions.push(request.action);
      return request.action === "placement" ? { generation: "synthetic-generation", revision: "layout", tabs: [trialTab] } : receipt;
    });
    expect(await closePaneOperation({ kind: "pane", workspaceId: current.id, paneId: pane.id }, "ui"))
      .toMatchObject({ status: "cancelled" });
    const options = (mocks.confirm.mock.lastCall as unknown as [unknown, string, { targetLabels?: string[] }] | undefined)?.[2];
    expect(options?.targetLabels).toHaveLength(2);
    expect(actions).not.toContain("confirm");
    expect(useWorkspaceListStore.getState().getWorkspace(current.id)?.panes).toHaveLength(2);
  });

  it("names each conversation in a close confirmation by its agent, counted per agent", async () => {
    const current = workspace();
    const pane = current.panes[0];
    const keeper = { ...pane, id: "keeper-place", sessionId: pane.tabs[1]!.sessionId,
      tabs: [pane.tabs[1]!], activeTabId: pane.tabs[1]!.id };
    pane.tabs = [pane.tabs[0]!];
    current.panes.push(keeper);
    current.splitColumns = [[pane.id, keeper.id]];
    pane.tabs[0].label = "Sample";
    pane.tabs[0].agentKind = "claude-codex";
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    bootTrial();
    const place = { workspaceId: current.id, paneId: pane.id };
    // A conversation the placement does not name an agent for is a Codex one.
    const trials = [undefined, "claude", "gemini", "grok", "claude"].map((agent, index) => (
      { tabId: "sample-" + index, allocation: "allocation-" + index, place, activity: "stopped", hasHistory: true, agent }));
    const receipt = { ...trialReceipt(), targets: trialReceipt().targets.slice(0, 1),
      trialTabs: trials.map(tab => tab.tabId), trialTargets: trials.map(
      ({ tabId, allocation }) => ({ tabId, allocation, place, result: "stopped", error: null })) };
    mocks.confirm.mockResolvedValue(false);
    mocks.wire.mockImplementation(async (_command, value) => (value as { request: { action: string } }).request.action
      === "placement" ? { generation: "synthetic-generation", revision: "layout", tabs: trials } : receipt);
    await closePaneOperation({ kind: "pane", workspaceId: current.id, paneId: pane.id }, "ui");
    const options = (mocks.confirm.mock.lastCall as unknown as [unknown, string, { targetLabels?: string[] }])[2];
    expect(options.targetLabels![0]).toBe("Victim / 表示場所 1 / Sample（claude-codex）");
    expect(options.targetLabels!.slice(1).map(label => label.split(" / ").at(-1))).toEqual(
      ["Codex の会話 1", "Claude の会話 1", "Gemini の会話 1", "Grok の会話 1", "Claude の会話 2"]);
  });

  it("C3 R0 no. 4 publishes an empty folder as no folder, so a start does not ask Rust for one", async () => {
    // The state seen on the test machine (12/5, 6 of 14 starts refused with trial_cwd_unavailable):
    // the pane's folder and a hidden tab's observed folder read "", and "" passed every `??`.
    const current = workspace();
    current.panes[0].cwd = "";
    current.panes[0].tabs[0]!.cwd = "/example/start";
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    usePaneMetadataStore.setState({ metadata: { "victim-b": { cwd: "" } } });
    bootTrial();
    mocks.wire.mockResolvedValue(null);
    await publishTrialWindowFragment({ window_label: "main", workspaces: [toConfig(current)] } as WindowFragment, undefined);
    const message = mocks.wire.mock.calls.find(([, value]) => (value as { request: { action: string } })
      ?.request.action === "publish")?.[1] as { request: { layout: WindowFragment } };
    const published = message.request.layout.workspaces[0]!.panes[0]!;
    expect(published.cwd).toBe("/example/start");
    expect(published.tabs!.map(tab => tab.cwd)).toEqual(["/example/start", "/example/start"]);
  });

  it("C3 R0 review R2-3 falls back to the folder the shown tab's process was seen in when the pane's own folders are empty", async () => {
    // The name said "as the saved layout does" and "the pane's process"; the save looks in another order
    // and never at the shown tab's process (review R3-7 no. 1).
    // The pane's folder and its shown tab's folder can both read "" (or blanks); the saved layout then
    // used the observed folder, and the published one must not stay empty.
    const current = workspace();
    current.panes[0].cwd = "  ";
    current.panes[0].activeTabId = "victim-b";
    current.panes[0].tabs[0]!.cwd = "";
    current.panes[0].tabs[1]!.cwd = "";
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    // The pane's own process folder reads "" (another epoch); the shown tab's process was seen in a folder.
    usePaneMetadataStore.setState({ metadata: { "victim-a": { cwd: "" }, "victim-b": { cwd: "/example/observed" } } });
    bootTrial();
    mocks.wire.mockResolvedValue(null);
    const published = async (fragment: WindowFragment) => {
      mocks.wire.mockClear();
      await publishTrialWindowFragment(fragment, undefined);
      const message = mocks.wire.mock.calls.find(([, value]) => (value as { request: { action: string } })
        ?.request.action === "publish")?.[1] as { request: { layout: WindowFragment } };
      return message.request.layout.workspaces[0]!.panes[0]!;
    };
    // The saved layout writes no folder rather than "" (the root of the "" a restore came back with).
    const saved = toConfig(current);
    expect(saved.panes[0]!.cwd ?? null).toBeNull();
    expect(saved.panes[0]!.tabs!.map(tab => tab.cwd ?? null)).toEqual([null, "/example/observed"]);
    const observed = await published({ window_label: "main", workspaces: [saved] } as WindowFragment);
    expect(observed.cwd).toBe("/example/observed");
    expect(observed.tabs!.map(tab => tab.cwd)).toEqual(["/example/observed", "/example/observed"]);
    // Nothing observed: the saved fragment's folder for the pane is the last place to look.
    usePaneMetadataStore.setState({ metadata: {} });
    const fragment = { window_label: "main", workspaces: [{ ...toConfig(current),
      panes: toConfig(current).panes.map(pane => ({ ...pane, cwd: "/example/saved" })) }] } as WindowFragment;
    expect((await published(fragment)).cwd).toBe("/example/saved");
  });

  it("C3 R0 review R3-6 no. 3 uses the pane's process folder, or the shown tab's own folder, when it is the only one", async () => {
    // Each of the two was dropped from the fallback without a test failing.
    const blank = () => {
      const current = workspace();
      current.panes[0].cwd = "  ";
      current.panes[0].activeTabId = "victim-b";
      current.panes[0].tabs[0]!.cwd = "";
      current.panes[0].tabs[1]!.cwd = "";
      return current;
    };
    bootTrial();
    mocks.wire.mockResolvedValue(null);
    const publishedFolder = async () => {
      mocks.wire.mockClear();
      await publishTrialWindowFragment({ window_label: "main", workspaces: [] } as unknown as WindowFragment, undefined);
      const message = mocks.wire.mock.calls.find(([, value]) => (value as { request: { action: string } })
        ?.request.action === "publish")?.[1] as { request: { layout: WindowFragment } };
      return message.request.layout.workspaces[0]!.panes[0]!.cwd;
    };
    useWorkspaceListStore.setState({ workspaces: [blank()], activeWorkspaceId: "victim-ws" });
    usePaneMetadataStore.setState({ metadata: { "victim-a": { cwd: "/example/pane-process" }, "victim-b": { cwd: "" } } });
    expect(await publishedFolder()).toBe("/example/pane-process");
    const shown = blank();
    shown.panes[0].tabs[1]!.cwd = "/example/shown-tab";
    useWorkspaceListStore.setState({ workspaces: [shown], activeWorkspaceId: "victim-ws" });
    usePaneMetadataStore.setState({ metadata: {} });
    expect(await publishedFolder()).toBe("/example/shown-tab");
  });

  it("C2FR-014 publishes the same observed cwd for normal save and partial-close recovery", async () => {
    const current = workspace();
    current.panes[0].tabs[0]!.cwd = "/example/start";
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    usePaneMetadataStore.setState({ metadata: { "victim-a": { cwd: "/example/active" } } });
    bootTrial();
    mocks.wire.mockResolvedValue(null);
    const saved = toConfig(current);
    const ordinary = saved.panes[0].tabs?.[0]?.cwd;
    expect(ordinary).toBe("/example/active");
    await publishTrialWindowFragment({ window_label: "main", workspaces: [saved] } as WindowFragment, undefined);
    const message = mocks.wire.mock.calls.find(([, value]) => (value as { request: { action: string } })
      ?.request.action === "publish")?.[1] as { request: { layout: WindowFragment } };
    const snapshot = message.request.layout.workspaces[0]!.panes[0]!.tabs![0]!;
    expect(snapshot.cwd).toBe(ordinary);
    const prepared = trialReceipt();
    mocks.wire.mockImplementation(async (_command, value) => {
      const { action } = (value as { request: { action: string } }).request;
      if (action === "placement") return { generation: "synthetic-generation", revision: "layout", tabs: [] };
      if (action !== "confirm") return prepared;
      return { ...prepared, phase: "partial", targets: prepared.targets.map((target, index) => ({
        ...target, result: index === 0 ? "stopped" : "refused",
      })) };
    });
    await expect(closeWorkspaceAfterConfirmation(current.id, prepared)).rejects.toThrow();
    const pane = () => useWorkspaceListStore.getState().getWorkspace(current.id)!.panes[0]!;
    expect(pane().tabs.map(tab => tab.id)).toEqual(["victim-b"]);
    const save = vi.spyOn(socketListener, "saveTrialRecoveredLayout").mockResolvedValue(undefined);
    const claim = vi.spyOn(wireProduct, "claimTrialRecovery").mockImplementation(async closed => closed);
    await reopenTrialRecovery({
      kind: "recovery", operation: prepared.operation, order: "1",
      snapshot: { place: { workspaceId: current.id, paneId: pane().id }, workspaceName: current.name,
        paneIndex: 0, tabIndex: 0, insertIndex: 0, reopenId: "recovered-cwd", tab: snapshot },
    });
    expect(claim).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(pane().tabs.find(tab => tab.id === "recovered-cwd")?.cwd).toBe("/example/active");
  });

  it("C2BF cannot run a prepared window close without an acknowledged save", async () => {
    bootTrial();
    const prepared = trialReceipt();
    mocks.wire.mockImplementation(async (_command, value) => {
      const { action } = (value as { request: { action: string } }).request;
      return { ...prepared, phase: action === "confirm" ? "complete" : "confirm" };
    });
    await expect(closePreparedTrialWindow(prepared)).rejects.toThrow("trial_close_save_unconfirmed");
    expect(mocks.wire.mock.calls.some(([, value]) =>
      (value as { request: { action: string } }).request.action === "confirm")).toBe(false);
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  it.each([true, false])("C2BF only stops a saved window with current save outcome %s", async saved => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const steps: string[] = [];
    mocks.save.mockImplementation(async () => {
      steps.push("save");
      if (!saved) throw new Error("synthetic save failed");
    });
    const receipt = trialReceipt();
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      const action = (value as { request: { action: string } }).request.action;
      if (action === "confirm") {
        steps.push("stop");
        return { ...receipt, phase: "complete", targets: receipt.targets.map(row => ({ ...row, result: "stopped" })) };
      }
      return receipt;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(steps).toEqual(saved ? ["save", "stop"] : ["save"]);
    expect(mocks.destroy).toHaveBeenCalledTimes(saved ? 1 : 0);
  });

  function stoppingWire(seen: Array<string | null>, failStop = false) {
    const receipt = trialReceipt();
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      const action = (value as { request: { action: string } }).request.action;
      if (action === "confirm") {
        // What the window shows while Rust puts the conversations away (the wait of about a minute).
        seen.push(useClosingNoticeStore.getState().text);
        if (failStop) throw new Error("trial_close_conversation_busy");
        return { ...receipt, phase: "complete", normalCloseOrder: "18",
          quits: !mocks.fragments.some(row => row.window_label !== mocks.label),
          targets: receipt.targets.map(row => ({ ...row, result: "stopped" })) };
      }
      return receipt;
    });
  }

  it.each(["accepted", "cancelled with no reply"] as const)(
    "leaves the last trial window to native quit when it is %s", async outcome => {
      await boot("mycmux-w2");
      bootTrial();
      mocks.fragments = [];
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      mocks.quitLastTrialWindow.mockImplementationOnce(async () => {
        if (outcome === "accepted") return true;
        const prepare = mocks.events.get("mycmux://prepare-quit")!;
        prepare({ payload: { phase: "prepare", attempt: 1 } });
        prepare({ payload: { phase: "cancel", attempt: 1 } });
        return new Promise<boolean>(() => {});
      });
      await act(async () => {
        const closing = mocks.close!({ preventDefault: vi.fn() });
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS);
        await closing;
      });
      expect(mocks.quitLastTrialWindow).toHaveBeenCalledOnce();
      expect(mocks.wire).not.toHaveBeenCalledWith("agent_wire_close", expect.anything());
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(isTrialCloseRunning()).toBe(false);
    },
  );

  it.each([
    ["rejects", false], ["rejects", true],
    ["does not reply", false], ["does not reply", true],
  ] as const)(
    "confirms and closes the last window when native quit %s (trial conversation: %s)", async (outcome, conversation) => {
      await boot("mycmux-w2");
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      bootTrial();
      mocks.fragments = [];
      mocks.publish.mockImplementation(async fragment => { mocks.fragments = [{ ...fragment }]; });
      const plan = trialReceipt();
      const trial = { tabId: "sample", allocation: "sample-allocation",
        place: { workspaceId: "victim-ws", paneId: "victim-pane" } };
      if (conversation) {
        plan.trialTabs = [trial.tabId];
        plan.trialTargets = [{ ...trial, result: "untouched", error: null }];
      }
      const stop = vi.fn();
      mocks.wire.mockImplementation(async (command, value) => {
        if (command === "agent_wire_status") {
          return { generation: "synthetic-generation", revision: "layout", tabs: conversation ? [trial] : [] };
        }
        if ((value as { request: { action: string } }).request.action !== "confirm") return plan;
        stop();
        return { ...plan, phase: "complete", targets: plan.targets.map(row => ({ ...row, result: "stopped" })),
          trialTargets: plan.trialTargets.map(row => ({ ...row, result: "stopped" })) };
      });
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      if (outcome === "rejects") mocks.quitLastTrialWindow.mockRejectedValueOnce(new Error("unavailable"));
      else mocks.quitLastTrialWindow.mockReturnValueOnce(new Promise(() => {}));
      await act(async () => {
        const closing = mocks.close!({ preventDefault: vi.fn() });
        if (outcome === "does not reply") {
          await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS - 1);
          expect(mocks.quitLastTrialWindow).toHaveBeenCalledOnce();
          expect(mocks.confirm).not.toHaveBeenCalled();
          expect(mocks.destroy).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        }
        await closing;
      });
      expect(mocks.quitLastTrialWindow).toHaveBeenCalledOnce();
      expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(expect.anything(), "window", expect.objectContaining({
        peerWindowCount: 0,
        targetLabels: conversation ? expect.arrayContaining([expect.stringContaining("Codex の会話 1")])
          : [expect.any(String), expect.any(String)],
      }));
      expect(stop).toHaveBeenCalledOnce();
      expect(mocks.save).toHaveBeenCalled();
      expect(mocks.confirm.mock.invocationCallOrder[0]).toBeLessThan(mocks.save.mock.invocationCallOrder.at(-1)!);
      expect(mocks.save.mock.invocationCallOrder.at(-1)!).toBeLessThan(stop.mock.invocationCallOrder[0]);
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(stop.mock.invocationCallOrder[0]).toBeLessThan(mocks.destroy.mock.invocationCallOrder[0]);
      expect(isTrialCloseRunning()).toBe(false);
    },
  );
  it("leaves the last trial window and its tabs to native quit when the handoff succeeds", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.fragments = [];
    mocks.quitLastTrialWindow.mockResolvedValueOnce(true);
    const previous = [...getClosedPaneEntries()];
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.quitLastTrialWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      document: { proof: "synthetic-document" },
    }));
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.wire.mock.calls.some(([command]) => command === "agent_wire_close")).toBe(false);
    expect(mocks.noteLayoutClose).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].tabs.map(tab => tab.id))
      .toEqual(["victim-a", "victim-b"]);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(getClosedPaneEntries()).toEqual(previous);
    expect(isTrialCloseRunning()).toBe(false);
  });

  it.each([
    [true, CLOSING_NOTICE_WINDOW],
    [false, CLOSING_NOTICE_QUIT],
  ] as const)("C3 R0 says what is happening from the agreement until the window is gone (another window: %s)", async (peer, text) => {
    // The window used to look unchanged for the minute the close can take (design §2.2 no. 2). The
    // words follow the confirmation just answered: "mycmux を終了します" when no other window stays.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const others = peer ? mocks.fragments.slice() : [];
    mocks.fragments = others.slice();
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [...others, fragment as unknown as Record<string, unknown>];
    });
    const seen: Array<string | null> = [];
    mocks.confirm.mockImplementation(async () => { seen.push(useClosingNoticeStore.getState().text); return true; });
    stoppingWire(seen);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect((mocks.confirm.mock.lastCall as unknown as [unknown, string, { peerWindowCount?: number }])[2]
      .peerWindowCount).toBe(peer ? 1 : 0);
    expect(mocks.quitLastTrialWindow).toHaveBeenCalledTimes(peer ? 0 : 1);
    // Nothing while the person is asked; the words from the agreement through the stop.
    expect(seen).toEqual([null, text]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    // The window is gone, so the words are never taken down.
    expect(useClosingNoticeStore.getState().text).toBe(text);
  });

  it("C3 R0 takes the closing words down when the window stays open after the person agreed", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const seen: Array<string | null> = [];
    stoppingWire(seen, true);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect((mocks.confirm.mock.lastCall as unknown as [unknown, string, { peerWindowCount?: number }])[2]
      .peerWindowCount).toBe(0);
    expect(seen).toEqual([CLOSING_NOTICE_QUIT]);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(closeToasts().some(message => message.startsWith("ウィンドウを閉じられませんでした。"))).toBe(true);
    expect(useClosingNoticeStore.getState().text).toBeNull();
  });

  it("C3 R0 the X works again after a close that left the window open", async () => {
    // Review Q-1: the mark that turns away a second request while the conversations are put away
    // goes with the words; otherwise every later X would be ignored.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const seen: Array<string | null> = [];
    stoppingWire(seen, true);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.destroy).not.toHaveBeenCalled();
    stoppingWire(seen);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([CLOSING_NOTICE_QUIT, CLOSING_NOTICE_QUIT]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it("C3 R0 a second request to close while the conversations are put away leaves the words and the close alone", async () => {
    // Review Q-1: Alt+F4, the taskbar or a framed window's button can ask again during the wait. That
    // request's own finally took the words down, and it prepared and asked again.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const receipt = trialReceipt();
    const actions: string[] = [];
    const second = vi.fn();
    let asked = false;
    let during: string | null | undefined;
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      const action = (value as { request: { action: string } }).request.action;
      actions.push(action);
      if (action === "confirm") {
        if (!asked) {
          asked = true;
          await mocks.close!({ preventDefault: second });
          during = useClosingNoticeStore.getState().text;
        }
        return { ...receipt, phase: "complete", targets: receipt.targets.map(row => ({ ...row, result: "stopped" })) };
      }
      return receipt;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(second).toHaveBeenCalledOnce();
    expect(during).toBe(CLOSING_NOTICE_QUIT);
    expect(actions.filter(action => action === "prepare")).toHaveLength(1);
    expect(actions.filter(action => action === "confirm")).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(closeToasts()).toEqual([]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_QUIT);
  });

  it("C3 R0 a request to close while the feedback question waits leaves the agreed close alone", async () => {
    // Review R2-1: between the agreement and the words there was no mark. A request that came while the
    // feedback question waited (a send in progress) prepared and asked again, and its own end took the
    // first close's words down.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const actions: string[] = [];
    const receipt = trialReceipt();
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      const action = (value as { request: { action: string } }).request.action;
      actions.push(action);
      if (action === "confirm") {
        return { ...receipt, phase: "complete", targets: receipt.targets.map(row => ({ ...row, result: "stopped" })) };
      }
      return receipt;
    });
    const second = vi.fn();
    let asked = 0;
    const stop = registerFeedbackWindowCloseGuard(async () => {
      asked += 1;
      // The second question is the one after the agreement; the other request comes while it waits.
      if (asked === 2) await mocks.close!({ preventDefault: second });
      return true;
    });
    try {
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    } finally {
      stop();
    }
    expect(second).toHaveBeenCalledOnce();
    expect(asked).toBe(2);
    expect(actions.filter(action => action === "prepare")).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(closeToasts()).toEqual([]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_QUIT);
  });

  it("C3 R0 a request to close after the limit took the words down is told the close is still running", async () => {
    // Review R2-2: the limit lowers the words while a call that does not return keeps the close going.
    // "Close again" was refused as busy, could cancel the same plan, and the first close ending late
    // took down whatever words came after it.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const receipt = trialReceipt();
    const actions: string[] = [];
    const second = vi.fn();
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      const action = (value as { request: { action: string } }).request.action;
      actions.push(action);
      if (action === "confirm") {
        // What the limit does (`closingNoticeStore`), then the person closes again as it said.
        useClosingNoticeStore.setState({ text: null });
        await mocks.close!({ preventDefault: second });
        // Words another close put up after the limit; the first close ending must leave them.
        showTabClosingNotice();
        throw new Error("trial_close_conversation_busy");
      }
      return receipt;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(second).toHaveBeenCalledOnce();
    expect(closeToasts()).toContain(CLOSING_STILL_RUNNING);
    expect(actions.filter(action => action === "prepare")).toHaveLength(1);
    expect(actions.filter(action => action === "confirm")).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(closeToasts().some(message => message.startsWith("ウィンドウを閉じられませんでした。"))).toBe(true);
    expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_TAB);
    clearClosingNotice();
    // The close returned, so the X works again.
    stoppingWire([]);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it("C3 R0 review R3-1 a request to close while a torn-out tab's band × close runs leaves that close alone", async () => {
    // The band × kept a mark of its own, so Alt+F4 or the taskbar prepared, asked and cancelled beside it.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const actions: string[] = [];
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "layout" };
      actions.push((value as { request: { action: string } }).request.action);
      return trialReceipt();
    });
    const band = beginTrialClose();
    const asking = vi.fn();
    await act(async () => mocks.close!({ preventDefault: asking }));
    expect(asking).toHaveBeenCalledOnce();
    // The band × is still asking the person: there is nothing to add.
    expect(closeToasts()).toEqual([]);
    showTabClosingNotice();
    // What the limit does (`closingNoticeStore`).
    useClosingNoticeStore.setState({ text: null });
    const after = vi.fn();
    await act(async () => mocks.close!({ preventDefault: after }));
    expect(after).toHaveBeenCalledOnce();
    expect(closeToasts()).toEqual([CLOSING_STILL_RUNNING]);
    expect(actions).toEqual([]);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(isTrialCloseRunning()).toBe(true);
    // The band × close returned: the X closes the window.
    endTrialClose(band);
    stoppingWire([]);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(isTrialCloseRunning()).toBe(false);
  });

  it.each(["confirm", "placement"] as const)("C3 R0 review R3-2 a close whose %s answer is lost gives up at the answer limit, and the X closes the window again", async question => {
    // A call into Rust that never returned held the close, its mark and its save for good. The placement
    // question is asked when the close prepares.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const said: string[] = [];
    const unsubscribe = useToastStore.subscribe(state => {
      for (const toast of state.toasts) if (!said.includes(toast.message)) said.push(toast.message);
    });
    const receipt = trialReceipt();
    const actions: string[] = [];
    let lost = true;
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") {
        const action = (value as { request: { action: string } }).request.action;
        actions.push(action);
        if (action === "placement" && question === "placement" && lost) return new Promise(() => {});
        return { generation: "synthetic-generation", revision: "layout" };
      }
      const action = (value as { request: { action: string } }).request.action;
      actions.push(action);
      if (action === "confirm" && question === "confirm" && lost) return new Promise(() => {});
      if (action === "confirm") {
        return { ...receipt, phase: "complete", targets: receipt.targets.map(row => ({ ...row, result: "stopped" })) };
      }
      return receipt;
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const first = mocks.close!({ preventDefault: vi.fn() });
      await vi.waitFor(() => expect(actions).toContain(question));
      expect(isTrialCloseRunning()).toBe(true);
      await vi.advanceTimersByTimeAsync(TRIAL_CLOSE_ANSWER_LIMIT_MS);
      await act(async () => { await first; });
      expect(isTrialCloseRunning()).toBe(false);
      expect(useClosingNoticeStore.getState().text).toBeNull();
      expect(mocks.destroy).not.toHaveBeenCalled();
      // A confirm that was sent is cancelled; a close that never prepared has nothing to cancel.
      expect(actions.includes("cancel")).toBe(question === "confirm");
      expect(said.some(message => message.startsWith("ウィンドウを閉じられませんでした。"))).toBe(true);
      expect(said).not.toContain(CLOSING_STILL_RUNNING);
    } finally {
      vi.useRealTimers();
      unsubscribe();
    }
    lost = false;
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it("C3 R0 asks the feedback question before it says the window is closing", async () => {
    // Review Q-13: the question is drawn below the cover, so the words must wait for its answer.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const asked: Array<string | null> = [];
    const stop = registerFeedbackWindowCloseGuard(async () => { asked.push(useClosingNoticeStore.getState().text); return true; });
    try {
      const seen: Array<string | null> = [];
      stoppingWire(seen);
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      // Asked before the stop prompt and again after it; neither time do the words show yet.
      expect(asked).toEqual([null, null]);
      expect(seen).toEqual([CLOSING_NOTICE_QUIT]);
    } finally {
      stop();
    }
  });

  it("C3 R0 takes the words down when an ordinary window's destroy is not answered in time", async () => {
    // Review Q-13: unlike a returned window, an ordinary window whose destroy timed out becomes a
    // normal window again (the X works), so the words go with it.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [fragment as unknown as Record<string, unknown>];
    });
    const seen: Array<string | null> = [];
    stoppingWire(seen);
    mocks.destroy.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      await act(async () => {
        const closing = mocks.close!({ preventDefault: vi.fn() });
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 2);
        await closing;
      });
      expect(seen).toEqual([CLOSING_NOTICE_QUIT]);
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(useClosingNoticeStore.getState().text).toBeNull();
    } finally {
      vi.useRealTimers();
      setAppShellClosing(false);
    }
  });

  // C3 R0 (12/4 test machine `r0m-n1`): renaming a terminal tab while the close dialog was open made
  // Rust accept a new placement revision (its layout keeps labels, cwd and agent fields), so the
  // prepared plan's confirm was refused with trial_close_changed and the window stayed open.
  function revisionedWire(steps: string[]) {
    const state = {
      revision: 0, published: "", prepared: new Map<string, number>(), count: 0, destroyed: new Set<string>(),
      afterPrepare: () => {}, onObserve: (_operation: string) => {},
      // Off: a publication replaces every window's fragment. On: other windows' fragments stay, so
      // a close can count them (C3 R0 check N2).
      keepPeers: false,
    };
    const rows = (tabs: AgentWireTab[]) => JSON.stringify(tabs.map(tab => [tab.id, tab.sessionId, tab.place, tab.kind, tab.declared]).sort());
    mocks.publish.mockImplementation(async fragment => {
      const own = fragment as unknown as Record<string, unknown>;
      mocks.fragments = state.keepPeers
        ? [...mocks.fragments.filter(row => row.window_label !== own.window_label), own]
        : [own];
      const layout = JSON.stringify(fragment.workspaces.flatMap(row => row.panes.flatMap(pane =>
        (pane.tabs ?? []).map(tab => [tab.tab_id, tab.session_id, tab.label ?? null, tab.cwd ?? null]))));
      if (layout !== state.published) { state.revision += 1; state.published = layout; }
    });
    const planned = new Map<string, TrialCloseResult>();
    mocks.wire.mockImplementation(async (command, value) => {
      if (command === "agent_wire_status") return { generation: "synthetic-generation", revision: "r" + state.revision, tabs: [] };
      const request = (value as { request: { action: string; operation?: string; tabs?: AgentWireTab[] } }).request;
      if (request.action === "prepare") {
        // Rust keeps one close at a time (close.rs): a plan left behind refuses the next prepare.
        if (state.prepared.size) throw new Error("trial_close_busy");
        const operation = "synthetic-close-" + (++state.count);
        state.prepared.set(operation, state.revision);
        const plan = { ...trialReceipt(), operation,
          targets: (request.tabs ?? []).map(tab => ({ tab, epoch: "17", result: "untouched" as const, error: null })) };
        planned.set(operation, plan);
        steps.push("prepare");
        state.afterPrepare();
        return plan;
      }
      const plan = planned.get(request.operation!)!;
      if (!state.prepared.has(request.operation!)) {
        // The close's finally still cancels its plan after the window was destroyed (third review m6).
        if (request.action === "cancel" && state.destroyed.has(request.operation!)) steps.push("cancel-after-destroy");
        throw new Error("trial_close_changed");
      }
      if (request.action === "observe") {
        state.onObserve(request.operation!);
        return plan;
      }
      if (request.action === "confirm") {
        if (state.prepared.get(request.operation!) !== state.revision) {
          steps.push("refused");
          throw new Error("trial_close_changed");
        }
        if (rows(request.tabs ?? []) !== rows(plan.targets.map(row => row.tab))) throw new Error("trial_close_targets_changed");
        steps.push("stop");
        return { ...plan, phase: "complete", targets: plan.targets.map(row => ({ ...row, result: "stopped" })) };
      }
      if (request.action === "cancel" || request.action === "finalize") {
        state.prepared.delete(request.operation!);
        steps.push(request.action);
      }
      return plan;
    });
    // Destroying the window drops its plans in Rust (mod.rs), before the close's finally runs.
    mocks.destroy.mockImplementation(async () => {
      for (const operation of state.prepared.keys()) state.destroyed.add(operation);
      state.prepared.clear();
    });
    return state;
  }

  function renameVictim(label: string) {
    const current = workspace();
    current.panes[0].tabs = current.panes[0].tabs.map(tab => tab.id === "victim-a" ? { ...tab, label } : tab);
    useWorkspaceListStore.setState({ workspaces: [current] });
  }

  it("C3 R0 closes the window when a terminal tab is renamed while the close dialog is open", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const steps: string[] = [];
    const state = revisionedWire(steps);
    mocks.confirm.mockImplementation(async () => { renameVictim("renamed-during-dialog"); return true; });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "cancel-after-destroy"]);
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it("C3 R0 keeps the window when the re-prepared close would stop different tabs", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const steps: string[] = [];
    const state = revisionedWire(steps);
    mocks.confirm.mockImplementation(async () => { renameVictim("renamed-during-dialog"); return true; });
    const prepareOnce = mocks.wire.getMockImplementation()!;
    mocks.wire.mockImplementation(async (command, value) => {
      const reply = await prepareOnce(command, value) as TrialCloseResult;
      if ((value as { request?: { action: string } })?.request?.action === "prepare" && state.count > 1) {
        return { ...reply, targets: reply.targets.slice(1) };
      }
      return reply;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(steps).not.toContain("stop");
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual([
      "ウィンドウを閉じられませんでした。閉じる間に、閉じるタブが変わりました。残ったタブを確かめてから、もう一度閉じてください。",
    ]);
  });

  it("C3 R0 closes a workspace whose placement moved during the dialog and finalizes the fresh plan", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: null });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    const prepared = await prepareTrialWorkspaceClose("victim-ws");
    state.revision += 1;
    await closeWorkspaceAfterConfirmation("victim-ws", prepared);
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "finalize"]);
    expect(state.prepared.size).toBe(0);
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")).toBeUndefined();
  });

  it("C3 R0 closes a tab whose placement moved during the dialog and finalizes the fresh plan", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    mocks.confirm.mockImplementation(async () => { state.revision += 1; return true; });
    const result = await closePaneOperation({ kind: "tab", workspaceId: "victim-ws", paneId: "victim-pane", tabId: "victim-b" }, "ui");
    expect(result.status).toBe("closed");
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "finalize"]);
    expect(state.prepared.size).toBe(0);
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")!.panes[0].tabs.map(tab => tab.id)).toEqual(["victim-a"]);
  });

  it("C3 R0 checks the stop against the tabs as they were when the fresh plan was prepared", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const steps: string[] = [];
    const state = revisionedWire(steps);
    // The rename lands after the close took its owners and before Rust saw the confirm.
    state.onObserve = operation => {
      if (operation !== "synthetic-close-1") return;
      renameVictim("renamed-before-confirm");
      state.revision += 1;
    };
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "cancel-after-destroy"]);
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it("C3 R0 checks a tab's stop against the tab as it was when the fresh plan was prepared", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    state.onObserve = operation => {
      if (operation !== "synthetic-close-1") return;
      const next = workspace();
      next.panes[0].tabs = next.panes[0].tabs.map(tab => tab.id === "victim-b" ? { ...tab, label: "renamed-before-confirm" } : tab);
      useWorkspaceListStore.setState({ workspaces: [next] });
      state.revision += 1;
    };
    const result = await closePaneOperation({ kind: "tab", workspaceId: "victim-ws", paneId: "victim-pane", tabId: "victim-b" }, "ui");
    expect(result.status).toBe("closed");
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "finalize"]);
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")!.panes[0].tabs.map(tab => tab.id)).toEqual(["victim-a"]);
  });

  it("C3 R0 checks a workspace's stop against the tabs as they were when the fresh plan was prepared", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: null });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    const prepared = await prepareTrialWorkspaceClose("victim-ws");
    state.onObserve = operation => {
      if (operation !== "synthetic-close-1") return;
      renameVictim("renamed-before-confirm");
      state.revision += 1;
    };
    await closeWorkspaceAfterConfirmation("victim-ws", prepared);
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "finalize"]);
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")).toBeUndefined();
  });

  it("C3 R0 asks the person to wait when the window changes again before every fresh plan's confirm", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const steps: string[] = [];
    const state = revisionedWire(steps);
    state.afterPrepare = () => { state.revision += 1; };
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "refused", "cancel", "prepare", "refused", "cancel"]);
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual([
      "ウィンドウを閉じられませんでした。閉じる準備の間に、このウィンドウのタブが変わりました。少し待ってから、もう一度閉じてください。",
    ]);
  });

  it("C3 R0 does not prepare again once the dialog has been open for the confirmation lifetime", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const steps: string[] = [];
    const state = revisionedWire(steps);
    let now = 5_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    mocks.confirm.mockImplementation(async () => {
      renameVictim("renamed-after-a-long-read");
      now += 180_000;
      return true;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(steps).toEqual(["prepare", "refused", "cancel"]);
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual([
      "ウィンドウを閉じられませんでした。確認の画面を開いてから時間がたちました。もう一度閉じてください。",
    ]);
  });

  it("C3 R0 closes an agent tab renamed while its own close dialog is open", async () => {
    // The tab's name is shown in the dialog, but what the person agreed to stop is the session.
    const agentTab = (label?: string) => {
      const next = workspace();
      next.panes[0].tabs = next.panes[0].tabs.map(tab => tab.id === "victim-b"
        ? { ...tab, agentKind: "claude" as const, ...(label ? { label } : {}) } : tab);
      return next;
    };
    useWorkspaceListStore.setState({ workspaces: [agentTab()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    const { useComposerStore } = await import("../../src/stores/composerStore");
    const editingBlocked = () => useComposerStore.getState().closingSessions.has("victim-b");
    const locks: boolean[] = [];
    state.afterPrepare = () => { locks.push(editingBlocked()); };
    mocks.confirm.mockImplementation(async () => {
      locks.push(editingBlocked());
      useWorkspaceListStore.setState({ workspaces: [agentTab("renamed-during-dialog")] });
      state.revision += 1;
      return true;
    });
    const result = await closePaneOperation({ kind: "tab", workspaceId: "victim-ws", paneId: "victim-pane", tabId: "victim-b" }, "ui");
    expect(result.status).toBe("closed");
    expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "finalize"]);
    // Initial prepare and user confirmation allow editing. A fresh prepare is already terminating.
    expect(locks).toEqual([false, false, true]);
    expect(editingBlocked()).toBe(false);
    expect(state.prepared.size).toBe(0);
  });

  it("C3 R0 still refuses an automatic workspace close once that workspace is shown", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: null });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    let moved = false;
    state.onObserve = () => {
      if (moved) return;
      moved = true;
      state.revision += 1;
      useWorkspaceListStore.setState({ activeWorkspaceId: "victim-ws" });
    };
    await expect(closeWorkspaceAfterConfirmation("victim-ws")).rejects.toThrow("workspace.close refuses the active workspace");
    expect(steps).toEqual(["prepare", "refused", "cancel"]);
    expect(state.prepared.size).toBe(0);
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")).toBeDefined();
  });

  it("C3 R0 closes a window whose workspaces went back to another window, and leaves no plan behind", async () => {
    // The return sets windowClosing itself; the trial close that follows used to refuse it as busy
    // and leave its prepared plan in Rust's single close slot.
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    mocks.release.mockResolvedValue(1);
    useToastStore.setState({ toasts: [] });
    await socketListener.transferWindowWorkspacesAndClose("main");
    expect(steps).toEqual(["prepare", "stop", "cancel-after-destroy"]);
    // An emptied window has nothing to stop, so it closes without asking (check T-e).
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    // The finally's cancel of a plan Rust dropped with the window shows nothing (third review m6).
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("keeps input blocked during transfer but lets a late draft's close question receive input", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const steps: string[] = [];
    const state = revisionedWire(steps);
    const blocked: boolean[] = [];
    mocks.release.mockImplementationOnce(async () => {
      blocked.push(document.body.hasAttribute("inert"));
      return 1;
    });
    const key = "late-dock-draft";
    const draft = {
      owner: "victim-a", sourcePath: "memo.md", sourceMtimeMs: null, content: "still here",
      dirty: true, revision: 1, editId: Symbol(),
    };
    state.afterPrepare = () => putArtifactDraft(key, draft);
    mocks.confirm.mockImplementationOnce(async () => {
      blocked.push(document.body.hasAttribute("inert"));
      return false;
    });
    try {
      await socketListener.transferWindowWorkspacesAndClose("main");
      expect(blocked).toEqual([true, false]);
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(getArtifactDraft(key)).toBe(draft);
      expect(steps).toEqual(["prepare", "cancel"]);
      expect(state.prepared.size).toBe(0);
      expect(document.body.hasAttribute("inert")).toBe(false);
      expect(isAccountManagementBlocked("mycmux-w2")).toBe(false);
    } finally {
      discardArtifactDraft(key);
      setAppShellClosing(false);
    }
  });

  const closeToasts = () => useToastStore.getState().toasts.map(toast => toast.message);

  /** Returns a window's workspaces to another window and fails the close that follows at its save. */
  async function failReturnedWindowClose(steps: string[]) {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const state = revisionedWire(steps);
    mocks.release.mockResolvedValue(1);
    let failSave = true;
    mocks.save.mockImplementation(async () => { if (failSave) throw new Error("synthetic save failed"); });
    await expect(socketListener.transferWindowWorkspacesAndClose("main")).rejects.toThrow();
    failSave = false;
    expect(steps).toEqual(["prepare", "cancel"]);
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(closeToasts()).toEqual([
      "タブは移動しました。このウィンドウを閉じられませんでした。閉じる操作をやり直してください。",
    ]);
    steps.length = 0;
    return state;
  }

  it("C3 R0 keeps a returned window closing when its close fails", async () => {
    const steps: string[] = [];
    await failReturnedWindowClose(steps);
    try {
      // The window stays as the transfer left it (third review T-b): account management stays
      // refused, and workspaces handed to it are not taken in.
      expect(isAccountManagementBlocked("mycmux-w2")).toBe(true);
      mocks.takePending.mockClear();
      await act(async () => {
        mocks.events.get("mycmux://window-adopt")!({ payload: { to_label: "mycmux-w2" } });
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect(mocks.takePending).not.toHaveBeenCalled();
    } finally {
      setAppShellClosing(false);
    }
  });

  it.each([false, true])("C3 R0 asks before a returned window stops tabs that appeared after its close failed (agreed: %s)", async agreed => {
    const steps: string[] = [];
    const state = await failReturnedWindowClose(steps);
    try {
      // The emptied window shows the normal screen, where new work can start; its X must not stop
      // that work without the person agreeing (third review A).
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      // The window that took the workspaces is still open and is counted (check N2).
      state.keepPeers = true;
      mocks.fragments = [...mocks.fragments, { window_label: "main", workspaces: [] }];
      const noticeWhenAsked: Array<string | null> = [];
      mocks.confirm.mockImplementation(async () => {
        noticeWhenAsked.push(useClosingNoticeStore.getState().text);
        return agreed;
      });
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      expect(mocks.confirm).toHaveBeenCalledOnce();
      // The closing words come only after the person agreed, and stay while the window goes
      // (design §2.2 no. 2); a kept window shows none.
      expect(noticeWhenAsked).toEqual([null]);
      expect(useClosingNoticeStore.getState().text).toBe(agreed ? CLOSING_NOTICE_WINDOW : null);
      const [, scope, options] = mocks.confirm.mock.lastCall as unknown as
        [unknown, string, { peerWindowCount?: number; targetLabels?: string[] }];
      expect(scope).toBe("window");
      expect(options.peerWindowCount).toBe(1);
      const shell = getTabDisplayLabel({ agentId: "shell" });
      expect(shell).not.toBe("shell");
      expect(options.targetLabels).toEqual([`Victim / 表示場所 1 / ${shell}`, `Victim / 表示場所 1 / ${shell}`]);
      expect(steps).toEqual(agreed ? ["prepare", "stop", "cancel-after-destroy"] : ["prepare", "cancel"]);
      expect(state.prepared.size).toBe(0);
      expect(mocks.destroy).toHaveBeenCalledTimes(agreed ? 1 : 0);
      if (!agreed) {
        // The person kept the window, so it is a normal window again (check N1): account management
        // is allowed, a workspace handed to it is taken in, and nothing new is shown.
        expect(isAccountManagementBlocked("mycmux-w2")).toBe(false);
        mocks.takePending.mockClear();
        await act(async () => {
          mocks.events.get("mycmux://window-adopt")!({ payload: { to_label: "mycmux-w2" } });
          for (let i = 0; i < 12; i++) await Promise.resolve();
        });
        expect(mocks.takePending).toHaveBeenCalled();
        expect(closeToasts()).toHaveLength(1);
        // Its next X is a normal close. An unreadable window list cannot establish a last window.
        expect(mocks.intent).toHaveBeenLastCalledWith(false);
        mocks.getFragments.mockRejectedValue(new Error("synthetic list failure"));
        mocks.confirm.mockClear();
        mocks.quitLastTrialWindow.mockClear();
        await act(async () => mocks.close!({ preventDefault: vi.fn() }));
        expect(mocks.quitLastTrialWindow).not.toHaveBeenCalled();
        expect(mocks.confirm).not.toHaveBeenCalled();
        expect(mocks.destroy).not.toHaveBeenCalled();
        expect(closeToasts().some(text => text.includes("開いているウィンドウを確認できません"))).toBe(true);
      }
    } finally {
      setAppShellClosing(false);
    }
  });

  it.each([
    ["was closed since", "closed", 0],
    ["cannot be listed", "unreadable", 1],
  ] as const)("C3 R0 a returned window counts the other windows when the one that took its workspaces %s", async (_case, peer, count) => {
    // Counted, not assumed (check N2): with the receiving window closed this is the last window,
    // and the dialog has to say so; only an unreadable list counts as the one other window.
    const steps: string[] = [];
    const state = await failReturnedWindowClose(steps);
    try {
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      state.keepPeers = true;
      if (peer === "unreadable") mocks.getFragments.mockRejectedValue(new Error("synthetic list failure"));
      mocks.confirm.mockResolvedValue(false);
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      const options = (mocks.confirm.mock.lastCall as unknown as [unknown, string, { peerWindowCount?: number }])[2];
      expect(options.peerWindowCount).toBe(count);
      expect(steps).toEqual(["prepare", "cancel"]);
    } finally {
      setAppShellClosing(false);
    }
  });

  it("C3 R0 says why a returned window stayed open when its close fails after the person agreed", async () => {
    // The old text says the tabs moved, which is not what happened to tabs the person just agreed to
    // stop; the reason is shown as on any window's X (check N3).
    const steps: string[] = [];
    await failReturnedWindowClose(steps);
    try {
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      mocks.confirm.mockResolvedValue(true);
      mocks.save.mockImplementation(async () => { throw new Error("synthetic save failed"); });
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      expect(steps).toEqual(["prepare", "cancel"]);
      expect(mocks.destroy).not.toHaveBeenCalled();
      const toasts = closeToasts();
      expect(toasts).toHaveLength(2);
      expect(toasts[1]!.startsWith("ウィンドウを閉じられませんでした。")).toBe(true);
      expect(toasts[1]!).not.toContain("タブは移動しました");
      // The window stayed open with the work the person keeps using, so it is a normal window
      // again, as when they decline (check r4 R4-0-1), without the closing words.
      expect(useClosingNoticeStore.getState().text).toBeNull();
      expect(isAccountManagementBlocked("mycmux-w2")).toBe(false);
      expect(mocks.intent).toHaveBeenLastCalledWith(false);
      mocks.save.mockResolvedValue(undefined);
      mocks.takePending.mockClear();
      await act(async () => {
        mocks.events.get("mycmux://window-adopt")!({ payload: { to_label: "mycmux-w2" } });
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect(mocks.takePending).toHaveBeenCalled();
    } finally {
      setAppShellClosing(false);
    }
  });

  it("C3 R0 says nothing and keeps a returned window closing when its destroy is not answered in time", async () => {
    // A destroy answered late may still close the window, so it is neither called a failure nor made
    // a normal window again (check r4 R4-0-3).
    const steps: string[] = [];
    await failReturnedWindowClose(steps);
    try {
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      mocks.confirm.mockResolvedValue(true);
      mocks.destroy.mockImplementation(() => new Promise(() => {}));
      vi.useFakeTimers();
      await act(async () => {
        const closing = mocks.close!({ preventDefault: vi.fn() });
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 2);
        await closing;
      });
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(closeToasts()).toHaveLength(1);
      expect(isAccountManagementBlocked("mycmux-w2")).toBe(true);
      // The window may still go, so it keeps saying it is closing, in the confirmation's words.
      const peers = (mocks.confirm.mock.lastCall as unknown as [unknown, string, { peerWindowCount: number }])[2].peerWindowCount;
      expect(useClosingNoticeStore.getState().text).toBe(peers > 0 ? CLOSING_NOTICE_WINDOW : CLOSING_NOTICE_QUIT);
    } finally {
      vi.useRealTimers();
      setAppShellClosing(false);
    }
  });

  it("C3 R0 says why and makes a returned window normal when its save is not answered in time after the person agreed", async () => {
    // A step before the destroy that timed out asked for no destroy, so the window stays open with the
    // work the person keeps using; only the destroy's timeout keeps it closing (check r5 R5-0-1).
    const steps: string[] = [];
    await failReturnedWindowClose(steps);
    try {
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      mocks.confirm.mockResolvedValue(true);
      mocks.save.mockImplementation(() => new Promise(() => {}));
      vi.useFakeTimers();
      await act(async () => {
        const closing = mocks.close!({ preventDefault: vi.fn() });
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 2);
        await closing;
      });
      expect(mocks.destroy).not.toHaveBeenCalled();
      const toasts = closeToasts();
      expect(toasts).toHaveLength(2);
      expect(toasts[1]!.startsWith("ウィンドウを閉じられませんでした。")).toBe(true);
      expect(isAccountManagementBlocked("mycmux-w2")).toBe(false);
      expect(mocks.intent).toHaveBeenLastCalledWith(false);
      expect(useClosingNoticeStore.getState().text).toBeNull();
    } finally {
      vi.useRealTimers();
      setAppShellClosing(false);
    }
  });

  it("C3 R0 a returned window that asks another window to save keeps refusing adoptions while it saves", async () => {
    // Only the window that saves the layout lowers its own guard for its save; a window that asks
    // the saving window keeps every guard up (third review E, check T-c).
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const steps: string[] = [];
    revisionedWire(steps);
    mocks.release.mockResolvedValue(1);
    setWindowRole(false);
    const publish = mocks.publish.getMockImplementation()!;
    let adopted = 0;
    mocks.publish.mockImplementation(async fragment => {
      await publish(fragment);
      // Every publication of this close, the save's included, offers this window a workspace.
      mocks.takePending.mockClear();
      mocks.events.get("mycmux://window-adopt")!({ payload: { to_label: "mycmux-w2" } });
      for (let i = 0; i < 12; i++) await Promise.resolve();
      adopted += mocks.takePending.mock.calls.length;
    });
    try {
      // Asking the saving window needs `emit`, which this file's event mock leaves out: the close
      // fails after its save publication, which is the stage under test.
      await socketListener.transferWindowWorkspacesAndClose("main").catch(() => {});
      expect(mocks.publish.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(adopted).toBe(0);
    } finally {
      setAppShellClosing(false);
    }
  });

  it("C3 R0 counts the confirmation lifetime from before the prepare request was sent", async () => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    useToastStore.setState({ toasts: [] });
    const steps: string[] = [];
    const state = revisionedWire(steps);
    let now = 5_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    // Rust takes its Instant while it prepares, after the request left. Counted from before the
    // request, the 1 s round trip and the dialog's 179.5 s are past Rust's 180 s (third review T-a).
    state.afterPrepare = () => { now += 1_000; };
    mocks.confirm.mockImplementation(async () => {
      renameVictim("renamed-after-a-long-read");
      now += 179_500;
      return true;
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(steps).toEqual(["prepare", "refused", "cancel"]);
    expect(state.prepared.size).toBe(0);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual([
      "ウィンドウを閉じられませんでした。確認の画面を開いてから時間がたちました。もう一度閉じてください。",
    ]);
  });

  it.each([
    ["working", "agent", "closed"],
    ["agent", "working", "refused"],
  ] as const)("C3 R0 a trial tab close whose agent went from %s to %s during the dialog is %s", async (from, to, outcome) => {
    // Refused only when the close grew: an agent that finished stops nothing the person did not
    // agree to, one that started working is not what they saw (third review D).
    const agentTab = () => {
      const next = workspace();
      next.panes[0].tabs = next.panes[0].tabs.map(tab => tab.id === "victim-b" ? { ...tab, agentKind: "claude" as const } : tab);
      return next;
    };
    useWorkspaceListStore.setState({ workspaces: [agentTab()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const working = (active: boolean) => {
      usePaneMetadataStore.setState({
        metadata: { "victim-b": { processIsShell: false } } as never,
        volatileMetadata: { "victim-b": { outputActive: active } } as never,
      });
      useSessionAttentionStore.setState({ seatBySession: { "victim-b": sampleSeat(active ? "working" : "ended") } });
    };
    working(from === "working");
    try {
      const steps: string[] = [];
      const state = revisionedWire(steps);
      mocks.confirm.mockImplementation(async () => { working(to === "working"); return true; });
      const result = await closePaneOperation({ kind: "tab", workspaceId: "victim-ws", paneId: "victim-pane", tabId: "victim-b" }, "ui");
      expect(result.status).toBe(outcome);
      expect(steps).toEqual(outcome === "closed" ? ["prepare", "stop", "finalize"] : ["prepare", "cancel"]);
      expect(state.prepared.size).toBe(0);
    } finally {
      usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    }
  });

  it("C3 R0 a trial pane close refuses when another of its tabs became one to stop during the dialog", async () => {
    // The close grew by a session the person did not see as live, so it is refused, not stopped
    // (third review D, check T-d).
    const current = workspace();
    current.panes[0].tabs = current.panes[0].tabs.map(tab => tab.id === "victim-b" ? { ...tab, agentKind: "claude" as const } : tab);
    current.panes.push({ id: "keeper-pane", agentId: "shell", sessionId: "keeper-a", activeTabId: "keeper-a",
      tabs: [{ id: "keeper-a", sessionId: "keeper-a", agentId: "shell", type: "terminal" as const }] });
    current.splitColumns = [["victim-pane", "keeper-pane"]];
    current.rowHeightsPerCol = [[0.5, 0.5]];
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: "victim-ws" });
    bootTrial();
    const live = (both: boolean) => usePaneMetadataStore.setState({
      metadata: { "victim-a": { processIsShell: !both }, "victim-b": { processIsShell: false } } as never,
      volatileMetadata: {} as never,
    });
    live(false);
    try {
      const steps: string[] = [];
      const state = revisionedWire(steps);
      mocks.confirm.mockImplementation(async () => { live(true); return true; });
      const result = await closePaneOperation({ kind: "pane", workspaceId: "victim-ws", paneId: "victim-pane" }, "ui");
      expect(result.status).toBe("refused");
      expect(steps).toEqual(["prepare", "cancel"]);
      expect(state.prepared.size).toBe(0);
    } finally {
      usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    }
  });

  it.each([false, true])("a new-workspace drop creates a normal peer workspace (existing origin: %s)", async (hasOrigin) => {
    if (!hasOrigin) useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    await boot("mycmux-w2");
    const dropRow = document.createElement("button");
    dropRow.dataset.dndNewWorkspaceTarget = "true"; document.body.appendChild(dropRow);
    const oldHit = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dropRow });
    let frame: FrameRequestCallback | undefined;
    const frameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { frame = callback; return 1; });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      for (const phase of ["start", "end"]) {
        await act(async () => {
          mocks.events.get("mycmux://detached-drag")!({ payload: {
            label: "mycmux-w8", workspaceId: "incoming", sessionId: "pty-carried", tabId: "carried",
            screenX: 10, screenY: 10, phase,
          } });
          frame?.(0);
          for (let i = 0; i < 12; i++) await Promise.resolve();
        });
      }
      expect(mocks.handoff).toHaveBeenCalledWith("mycmux-w8", "mycmux://detached-dock-request", {
        toLabel: "mycmux-w2", workspaceId: "incoming",
      });
      const incoming = toTransferConfig(workspace());
      incoming.id = "incoming"; incoming.detached = true;
      incoming.detached_from = { workspace_id: "victim-ws", pane_id: "victim-pane", tab_id: "carried", index: 1 };
      incoming.panes[0].pane_id = "carried-pane";
      incoming.panes[0].tabs = [{ tab_id: "carried", session_id: "pty-carried", agent_id: "shell", type: "terminal" }];
      incoming.panes[0].active_tab_id = "carried";
      mocks.takePending.mockResolvedValueOnce([incoming]);
      await act(async () => {
        mocks.events.get("mycmux://window-adopt")!({ payload: { to_label: "mycmux-w2" } });
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      const owned = useWorkspaceListStore.getState().workspaces;
      expect(owned).toHaveLength(hasOrigin ? 2 : 1);
      const adopted = owned.find((ws) => ws.id === "incoming")!;
      expect(adopted.panes[0].tabs[0].sessionId).toBe("pty-carried");
      expect(adopted).not.toHaveProperty("detached", true);
      expect(mocks.events.has("mycmux://detached-drag")).toBe(true);
      expect(mocks.kill).not.toHaveBeenCalled();
      if (hasOrigin) expect(owned.find((ws) => ws.id === "victim-ws")!.panes[0].tabs).toHaveLength(2);
    } finally {
      frameSpy.mockRestore(); cancelSpy.mockRestore(); dropRow.remove();
      if (oldHit) Object.defineProperty(document, "elementFromPoint", oldHit);
      else Reflect.deleteProperty(document, "elementFromPoint");
    }
  });
  it("reactively enables docking for peer sidebars and excludes detached shells", async () => {
    await boot("mycmux-w2");
    expect(mocks.events.has("mycmux://detached-drag")).toBe(true);
    const detached = { ...workspace(), detached: true };
    detached.panes[0].tabs = detached.panes[0].tabs.slice(0, 1);
    await act(async () => useWorkspaceListStore.setState({ workspaces: [detached] }));
    expect(mocks.events.has("mycmux://detached-drag")).toBe(false);
    await act(async () => useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null }));
    expect(mocks.events.has("mycmux://detached-drag")).toBe(true);
  });
  it("adopts a detached return into the peer's own workspace preserving its PTY", async () => {
    const incoming = toTransferConfig(workspace());
    incoming.id = "incoming";
    incoming.detached = true;
    incoming.detached_from = { workspace_id: "victim-ws", pane_id: "victim-pane", tab_id: "carried", index: 1 };
    incoming.panes[0].pane_id = "carried-pane";
    incoming.panes[0].tabs = [{ tab_id: "carried", session_id: "pty-carried", agent_id: "shell", type: "terminal" }];
    incoming.panes[0].active_tab_id = "carried";
    mocks.takePending.mockResolvedValueOnce([incoming]);
    await boot("mycmux-w2");
    const owned = useWorkspaceListStore.getState().workspaces;
    expect(owned).toHaveLength(1);
    expect(owned[0].id).toBe("victim-ws");
    expect(owned[0].panes[0].tabs.map((tab) => tab.sessionId)).toEqual(["victim-a", "pty-carried", "victim-b"]);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it.each([
    { phase: "apply-update", blocked: false },
    { phase: "apply-update", blocked: true },
    { phase: "prepare", blocked: true },
  ])(
    "saves at $phase and retries only a separate copy after cancellation (blocked: $blocked)",
    async ({ phase, blocked }) => {
      vi.useFakeTimers();
      await boot("main");
      useToastStore.setState({ toasts: [] });
      if (blocked) {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        mocks.save.mockRejectedValue(new Error("busy"));
      }
      renameVictim("before-update");
      await act(async () => vi.advanceTimersByTimeAsync(65_000));
      expect(mocks.save).toHaveBeenCalled();
      const snapshot = mocks.save.mock.lastCall![0];
      const warnings = () => useToastStore.getState().toasts
        .filter(toast => toast.message.includes("配置を保存できていません"));
      expect(warnings()).toHaveLength(blocked ? 1 : 0);
      const prepare = mocks.events.get("mycmux://prepare-quit")!;
      const attempt = 1;
      try {
        await act(async () => { prepare({ payload: { phase, attempt, approvedAttempt: 0 } }); });
        await vi.waitFor(() => expect(mocks.prepared).toHaveBeenCalledOnce());
        await act(async () => { prepare({ payload: { phase: "seal", attempt } }); });
        await vi.waitFor(() => expect(mocks.prepared).toHaveBeenCalledTimes(2));
        mocks.save.mockClear().mockResolvedValue({ savedSeparately: false })
          .mockResolvedValueOnce({ savedSeparately: blocked });
        await act(async () => { mocks.events.get("mycmux://save-and-quit")!({ payload: attempt }); });
        await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledWith(attempt));
        expect(mocks.save).toHaveBeenCalledOnce();
        expect(mocks.save.mock.calls[0][0]).toEqual(snapshot);
        expect(mocks.save.mock.calls[0][2]).toBe(true);
        expect(warnings()).toHaveLength(blocked ? 1 : 0);
      } finally {
        await act(async () => { prepare({ payload: { phase: "cancel", attempt } }); });
      }
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(mocks.save).toHaveBeenCalledTimes(blocked ? 2 : 1);
      if (blocked) {
        expect(mocks.save.mock.calls[1][0]).toEqual(snapshot);
        expect(mocks.save.mock.calls[1][2]).toBeUndefined();
      }
      expect(warnings()).toEqual([]);
    },
  );

  it("retries a separate trial window save even when the leader stays idle", async () => {
    vi.useFakeTimers();
    await boot("main");
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    mocks.publish.mockImplementation(async fragment => { mocks.fragments = [{ ...fragment }]; });
    mocks.save.mockClear().mockResolvedValueOnce({ savedSeparately: true });
    await act(async () => socketListener.saveTrialRecoveredLayout());
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.save.mock.calls[0][2]).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1][2]).toBeUndefined();
  });

  it("acknowledges a quit only after the final save of both windows", async () => {
    await boot("main");
    renameVictim("changed-before-quit");
    const prepare = mocks.events.get("mycmux://prepare-quit")!;
    const save = mocks.events.get("mycmux://save-and-quit")!;
    const attempt = 1;
    try {
      await act(async () => { prepare({ payload: { phase: "prepare", attempt } }); });
      await vi.waitFor(() => expect(mocks.prepared).toHaveBeenCalledOnce());
      await act(async () => { prepare({ payload: { phase: "seal", attempt } }); });
      await vi.waitFor(() => expect(mocks.prepared).toHaveBeenCalledTimes(2));
      mocks.save.mockClear();
      let resolve!: () => void;
      mocks.save.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
      await act(async () => { save({ payload: attempt }); });
      await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
      const [data, , finalSave] = mocks.save.mock.calls[0];
      expect(data.workspaces.map(ws => ws.id).sort()).toEqual(["keeper-ws", "victim-ws"]);
      expect(finalSave).toBe(true);
      expect(mocks.saved).not.toHaveBeenCalled();
      await act(async () => { resolve(); });
      await vi.waitFor(() => expect(mocks.saved).toHaveBeenCalledWith(attempt));
    } finally {
      await act(async () => { prepare({ payload: { phase: "cancel", attempt } }); });
    }
  });

  it.each(["main", "mycmux-w2"])("closing %s confirms its panes and leaves the keeper PTYs alive", async (label) => {
    await boot(label);
    mocks.save.mockClear();
    // The closing words belong to the trial close only (C3 R0 design §2.2 no. 2); this close is
    // unchanged and never shows them. Watched over the whole close: it stops the tabs after the
    // point where a trial close takes the words down.
    const shown: string[] = [];
    const unwatch = useClosingNoticeStore.subscribe(state => { if (state.text !== null) shown.push(state.text); });
    const preventDefault = vi.fn();
    try {
      await act(async () => mocks.close?.({ preventDefault }));
    } finally {
      unwatch();
    }
    expect(shown).toEqual([]);
    expect(preventDefault).toHaveBeenCalledOnce();
    // "window", not "workspace": what the question has to say depends on
    // whether another window stays open, so the scope carries that count.
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: "victim-pane" })]),
      "window",
      expect.objectContaining({ peerWindowCount: expect.any(Number) }),
    );
    expect(mocks.kill.mock.calls.map(([id]) => id)).toEqual(["victim-a", "victim-b"]);
    expect([...alive].sort()).toEqual(["keeper-a", "keeper-b"]);
    expect(mocks.intent).toHaveBeenCalledWith(true);
    expect(mocks.intent.mock.invocationCallOrder[0]).toBeLessThan(mocks.kill.mock.invocationCallOrder[0]);
    expect(mocks.kill.mock.invocationCallOrder[1]).toBeLessThan(mocks.destroy.mock.invocationCallOrder[0]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(mocks.quit).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(preventDefault.mock.invocationCallOrder[0]).toBeLessThan(mocks.confirm.mock.invocationCallOrder[0]);
    expect(mocks.noteLayoutClose).toHaveBeenCalledWith(
      ["victim-ws"], { window: ["victim-a", "victim-b"] }, undefined,
      [expect.objectContaining({ id: "victim-ws", panes: [expect.objectContaining({ pane_id: "victim-pane" })] })],
    );
    expect(mocks.noteLayoutClose.mock.invocationCallOrder[0]).toBeLessThan(mocks.destroy.mock.invocationCallOrder[0]);
    expect(mocks.intent.mock.invocationCallOrder[0]).toBeLessThan(mocks.takePending.mock.invocationCallOrder.at(-1)!);
    if (label === "main") {
      expect(mocks.save).toHaveBeenCalledOnce();
      expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.intent.mock.invocationCallOrder[0]);
      expect(mocks.save.mock.calls[0][0].workspaces.map((ws) => ws.id).sort()).toEqual(["keeper-ws", "victim-ws"]);
      expect(mocks.save.mock.calls[0][2]).toBe(true);
    }
  });
  it.each(["main", "mycmux-w2"])("dispatches socket success and error only while %s owns the role", async (label) => {
    await boot(label);
    const socket = mocks.events.get("socket-request")!;
    await act(async () => { setWindowRole(false); });
    const count = useWorkspaceListStore.getState().workspaces.length;
    await act(async () => { await socket({ payload: { id: "ignored", cmd: "workspace.new", args: { name: "Ignored" } } }); });
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(count);
    expect(mocks.response).not.toHaveBeenCalled();
    await act(async () => { setWindowRole(true); });
    await act(async () => { await socket({ payload: { id: "success", cmd: "workspace.new", args: { name: "Socket" } } }); });
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(count + 1);
    expect(mocks.response).toHaveBeenCalledExactlyOnceWith("success", expect.objectContaining({ name: "Socket" }), null);
    await act(async () => { await socket({ payload: { id: "failure", cmd: "unknown-command", args: {} } }); });
    expect(mocks.response).toHaveBeenLastCalledWith("failure", null, "Unknown socket command: unknown-command");
  });
  it.each(["main", "mycmux-w2"])("publishes %s workspace changes regardless of its role", async (label) => {
    await boot(label);
    await act(async () => { setWindowRole(false); });
    mocks.publish.mockClear();
    await act(async () => useWorkspaceListStore.getState().renameWorkspace("victim-ws", "Changed"));
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalled(), { timeout: 10_000 });
    expect(mocks.publish.mock.calls.at(-1)![0]).toMatchObject({ window_label: label,
      workspaces: [expect.objectContaining({ id: "victim-ws", name: "Changed" })] });
  });
  it("closes already committed incoming PTYs after recording close intent", async () => {
    await boot("mycmux-w2");
    const incoming = toTransferConfig(workspace());
    incoming.id = "incoming";
    incoming.panes[0].pane_id = "incoming-pane";
    incoming.panes[0].tabs = [{ tab_id: "incoming-tab", session_id: "pty-incoming-incoming-pane-incoming-tab", agent_id: "shell", type: "terminal" }];
    incoming.panes[0].active_tab_id = "incoming-tab";
    mocks.takePending.mockClear().mockResolvedValueOnce([incoming]);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.kill.mock.calls.map(([id]) => id).sort()).toEqual(["pty-incoming-incoming-pane-incoming-tab", "victim-a", "victim-b"]);
    expect(mocks.intent.mock.invocationCallOrder[0]).toBeLessThan(mocks.takePending.mock.invocationCallOrder[0]);
    expect(mocks.takePending.mock.invocationCallOrder[0]).toBeLessThan(mocks.kill.mock.invocationCallOrder[0]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(mocks.quit).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });
  it.each([["another window stays open", true], ["the last window closes", false]] as const)(
    "records the tabs as closed only when %s", async (_name, peerStays) => {
      while (popClosedPane()) { /* empty the history */ }
      if (!peerStays) mocks.fragments = [];
      await boot("mycmux-w2");
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(mocks.quitLastTrialWindow).not.toHaveBeenCalled();
      expect(getClosedPaneEntries().map((entry) => [entry.tabId, entry.from]))
        .toEqual(peerStays ? [["victim-b", "window"], ["victim-a", "window"]] : []);
    });
  it.each([["another window stays open", true], ["the last window closes", false]] as const)(
    "records the tabs of a trial window close only when %s", async (_name, peerStays) => {
      while (popClosedPane()) { /* empty the history */ }
      await boot("mycmux-w2");
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      bootTrial();
      const others = peerStays ? mocks.fragments.slice() : [];
      mocks.fragments = others.slice();
      mocks.publish.mockImplementation(async fragment => {
        mocks.fragments = [...others, fragment as unknown as Record<string, unknown>];
      });
      stoppingWire([]);
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(mocks.quitLastTrialWindow).toHaveBeenCalledTimes(peerStays ? 0 : 1);
      // Both cases go to the native commit. Neither publishes a speculative local copy.
      expect(mocks.destroy.mock.calls[0][0]?.map(entry => [entry.tabId, entry.order]))
        .toEqual([["victim-b", "18"], ["victim-a", "18"]]);
      expect(mocks.noteLayoutClose).toHaveBeenCalledTimes(peerStays ? 1 : 0);
      expect(getClosedPaneEntries()).toEqual([]);
    });
  function fillClosedHistory(): readonly ClosedPaneEntry[] {
    while (popClosedPane()) { /* replace the previous history */ }
    returnClosedPanes(Array.from({ length: 60 }, (_, index) => ({
      id: "previous-" + index, from: "button" as const, closedAt: 1 + index, cwd: null,
      label: "Earlier " + index, agentKind: null, agentSessionId: null,
    })));
    expect(getClosedPaneEntries()).toHaveLength(60);
    return getClosedPaneEntries();
  }

  it("restores the front and three background tabs from the surviving window after it opened during confirmation", async () => {
    while (popClosedPane()) { /* empty the history */ }
    await boot("mycmux-w2");
    const closing = workspace();
    usePaneMetadataStore.setState({ metadata: {} });
    closing.panes[0].tabs = ["victim-a", "victim-b", "victim-c", "victim-d"].map(id => ({
      id, sessionId: id, agentId: "shell", type: "terminal" as const, cwd: "/" + id,
      label: id, agentKind: "codex" as const, agentSessionId: "talk-" + id,
    }));
    useWorkspaceListStore.setState({ workspaces: [closing], activeWorkspaceId: closing.id });
    bootTrial();
    const peer = { window_label: "mycmux-w9", workspaces: [] };
    mocks.fragments = [];
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [...mocks.fragments.filter(row => row.window_label !== mocks.label), { ...fragment }];
    });
    mocks.confirm.mockImplementationOnce(async (_panes, _kind, options) => {
      expect(options?.peerWindowCount).toBe(0);
      mocks.fragments.push(peer);
      return true;
    });
    stoppingWire([]);
    const shared: ClosedPaneEntry[] = [];
    mocks.destroy.mockImplementationOnce(async entries => {
      expect(getClosedPaneEntries()).toEqual([]);
      shared.push(...structuredClone(entries ?? []));
    });
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(mocks.quitLastTrialWindow).toHaveBeenCalledOnce();
    expect(mocks.quitLastTrialWindow.mock.invocationCallOrder[0]).toBeLessThan(mocks.confirm.mock.invocationCallOrder[0]);
    expect(mocks.noteLayoutClose).toHaveBeenCalledOnce();
    expect(shared).toHaveLength(4);
    expect(shared.at(-1)?.tabId).toBe("victim-a");
    expect(getClosedPaneEntries()).toEqual([]);

    // Only the surviving window's list and take calls can supply the records.
    mocks.label = peer.window_label;
    resetWindowContextCacheForTests();
    setAppShellClosing(false);
    mocks.fragments = [peer];
    const keeper = workspace();
    keeper.id = "keeper";
    keeper.panes[0].id = "kept-pane";
    keeper.panes[0].tabs = [{ id: "kept", sessionId: "kept", agentId: "shell", type: "terminal" }];
    keeper.panes[0].activeTabId = keeper.panes[0].sessionId = "kept";
    useWorkspaceListStore.setState({ workspaces: [keeper], activeWorkspaceId: keeper.id });
    vi.spyOn(core, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc, "getClosedTabs").mockResolvedValue({ revision: 1, entries: [...shared] });
    vi.spyOn(ipc, "takeClosedTabs").mockImplementation(async ids => {
      const index = shared.findIndex(entry => ids.includes(entry.id));
      return index < 0 ? [] : shared.splice(index, 1);
    });
    mocks.wire.mockImplementation(async (_command, value) => {
      const action = (value as { request?: { action?: string } })?.request?.action;
      return action === "placement" ? { generation: "synthetic-generation", revision: "layout", tabs: [] } : null;
    });
    for (let i = 0; i < 4; i++) await reopenClosedTrialWindow();
    expect(shared).toHaveLength(0);
    const restored = useWorkspaceListStore.getState().getWorkspace(closing.id)?.panes[0];
    expect(restored?.tabs.map(tab => [tab.id, tab.cwd, tab.label, tab.agentSessionId]))
      .toEqual(closing.panes[0].tabs.map(tab => [tab.id, tab.cwd, tab.label, tab.agentSessionId]));
    expect(getClosedPaneEntries()).toEqual([]);
  });

  it("never publishes trial tabs while destruction is pending or after a late rejection", async () => {
    const saved = fillClosedHistory();
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    bootTrial();
    mocks.publish.mockImplementation(async fragment => {
      mocks.fragments = [{ window_label: "mycmux-w9", workspaces: [] }, { ...fragment }];
    });
    stoppingWire([]);
    let refuse!: () => void;
    mocks.destroy.mockReturnValueOnce(new Promise<void>((_resolve, reject) => {
      refuse = () => reject(new Error("destroy refused"));
    }));
    vi.useFakeTimers();
    await act(async () => {
      const pending = mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS + 1);
      await pending;
    });
    expect(mocks.destroy.mock.calls[0][0]?.length).toBe(2);
    expect(getClosedPaneEntries()).toEqual(saved);
    refuse();
    await vi.advanceTimersByTimeAsync(0);
    expect(getClosedPaneEntries()).toEqual(saved);
    expect(mocks.noteLayoutClose).toHaveBeenLastCalledWith(["victim-ws"], { window: [] });
    expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].tabs).toHaveLength(2);
  });

  it.each(["failure", "timeout"])("keeps the window when closing without the tab history is declined after a %s", async reason => {
    await boot("mycmux-w2");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    const saved = vi.spyOn(history, "closedPanesSaved");
    if (reason === "timeout") saved.mockReturnValueOnce(new Promise(() => {}));
    else saved.mockRejectedValueOnce(new Error("closed_tabs_unsent"));
    vi.useFakeTimers();
    await act(async () => {
      const pending = mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS + 1);
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("閉じたタブの控え");
      expect(dialog?.closest("[inert]")).toBeNull();
      expect([...dialog!.querySelectorAll("button")].map(button => button.textContent)).toEqual(["戻る", "保存せずに閉じる"]);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await pending;
    });
    expect(saved).toHaveBeenCalledOnce();
    expect(mocks.intent).not.toHaveBeenCalled();
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(isAccountManagementBlocked()).toBe(false);
    expect(document.body.hasAttribute("inert")).toBe(false);
  });

  it.each(["earlier tab", "closing tabs", "last window with unsaved layout", "trial window"])(
    "closes with one explicit consent when the tab history cannot be saved (%s)", async scenario => {
      await boot("main");
      const last = scenario === "last window with unsaved layout";
      if (last) {
        mocks.fragments = [];
        mocks.save.mockRejectedValueOnce(new Error("write failed"));
      }
      if (scenario === "trial window") {
        bootTrial();
        mocks.publish.mockImplementation(async fragment => {
          mocks.fragments = [{ window_label: "mycmux-w9", workspaces: [] }, { ...fragment }];
        });
        stoppingWire([]);
      }
      const saved = vi.spyOn(history, "closedPanesSaved").mockRejectedValue(new Error("closed_tabs_unsent"));
      if (scenario === "closing tabs") saved.mockResolvedValueOnce(undefined);
      const dialogs = await import("../../src/lib/appConfirmation");
      const answer = vi.spyOn(dialogs, "confirm").mockResolvedValueOnce(true).mockResolvedValue(false);
      let blocked = false;
      mocks.destroy.mockImplementationOnce(async () => { blocked = document.body.hasAttribute("inert"); });

      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      expect(answer).toHaveBeenCalledOnce();
      expect(answer.mock.calls[0][0]).toContain(last ? "ワークスペース" : "閉じたタブの控え");
      expect(answer.mock.calls[0][1]?.cancelLabel).toBe(scenario === "closing tabs" ? "ウィンドウを残す" : "戻る");
      expect(saved).toHaveBeenCalledTimes(2);
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(blocked).toBe(true);
      expect(document.body.hasAttribute("inert")).toBe(false);
    },
  );

  it.each(["a kill fails", "a document is edited during the stop", "the trial stop is refused", "the trial destroy fails"] as const)(
    "records no closed tab for a window that stays open because %s", async reason => {
      const saved = fillClosedHistory();
      await boot("mycmux-w2");
      useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const owner = "victim-a";
      if (reason === "a kill fails") mocks.kill.mockRejectedValueOnce(new Error("kill failed"));
      if (reason === "a document is edited during the stop") {
        mocks.kill.mockImplementationOnce(async () => putArtifactDraft("late-memo", {
          owner, sourcePath: "memo.md", sourceMtimeMs: 1, content: "late", dirty: true, revision: 1, editId: Symbol(),
        }));
      }
      if (reason.includes("trial")) {
        bootTrial();
        mocks.publish.mockImplementation(async fragment => {
          mocks.fragments = [{ window_label: "mycmux-w9", workspaces: [] },
            fragment as unknown as Record<string, unknown>];
        });
        stoppingWire([], reason === "the trial stop is refused");
        if (reason === "the trial destroy fails") mocks.destroy.mockRejectedValueOnce(new Error("destroy failed"));
      }
      try {
        await act(async () => mocks.close!({ preventDefault: vi.fn() }));
        expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
        expect(getClosedPaneEntries()).toEqual(saved);
        if (reason === "the trial destroy fails") {
          expect(mocks.destroy).toHaveBeenCalledOnce();
          expect(mocks.destroy.mock.calls[0][0]?.map(entry => entry.tabId)).toEqual(["victim-b", "victim-a"]);
          expect(mocks.noteLayoutClose).toHaveBeenLastCalledWith(["victim-ws"], { window: [] });
        } else {
          expect(mocks.destroy).not.toHaveBeenCalled();
          if (reason.includes("trial")) expect(mocks.wire.mock.calls.some(([, value]) =>
            (value as { request?: { action?: string } })?.request?.action === "confirm")).toBe(true);
          else expect(mocks.kill).toHaveBeenCalled();
        }
      } finally {
        discardArtifactDraft("late-memo");
      }
    });

  it.each(["Win32", "MacIntel"])("can cancel then close the active terminal with a peer and AI linking off on %s", async platform => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    expect((await import("../../src/lib/keybindings")).IS_MAC).toBe(platform === "MacIntel");
    await boot("main");
    useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "victim-ws" });
    const { useAiSettingsStore } = await import("../../src/stores/aiSettingsStore");
    const before = useAiSettingsStore.getState();
    try {
      before.setAiEnabled(false);
      const close = () => closePaneOperation({
        kind: "tab", workspaceId: "victim-ws", paneId: "victim-pane", tabId: "victim-a",
      }, "ui");
      mocks.confirm.mockResolvedValueOnce(false);
      expect((await close()).status).toBe("cancelled");
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(await close()).toMatchObject({ status: "closed", closedTabIds: ["victim-a"] });
      expect(mocks.confirm).toHaveBeenCalledTimes(2);
      expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("victim-a");
      expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].activeTabId).toBe("victim-b");
      expect([...alive].sort()).toEqual(["keeper-a", "keeper-b", "victim-b"]);
      expect(mocks.wire).not.toHaveBeenCalled();
      expect(mocks.quitLastTrialWindow).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
    } finally {
      useAiSettingsStore.setState(before, true);
    }
  });

  it("cancellation leaves all sessions and both windows untouched", async () => {
    mocks.confirm.mockResolvedValue(false);
    await boot("main");
    await act(async () => mocks.close?.({ preventDefault: vi.fn() }));
    expect(alive.size).toBe(4);
    expect(mocks.intent).not.toHaveBeenCalled();
    expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.destroy).not.toHaveBeenCalled();
  });
  it("leaves the window open and clears close intent when a local kill fails", async () => {
    mocks.kill.mockRejectedValueOnce(new Error("kill failed"));
    await boot("main");
    await act(async () => mocks.close?.({ preventDefault: vi.fn() }));
    expect(mocks.intent.mock.calls.map(([closing]) => closing)).toEqual([true, false]);
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(alive.has("keeper-a")).toBe(true);
    expect(alive.has("keeper-b")).toBe(true);
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
  });
  it("publishes a resumed child's layout after a canceled close arrives late", async () => {
    const realIpc = await vi.importActual<typeof import("../../src/lib/ipc")>("../../src/lib/ipc");
    let deliverClose!: () => void;
    let lastIntent = 0;
    let backendClosing = false;
    mocks.dispatchIntent.mockImplementation(async ({ closing, sequence }) => {
      if (closing) await new Promise<void>((resolve) => { deliverClose = resolve; });
      const order = sequence ?? lastIntent + 1;
      if (order <= lastIntent) throw new Error("stale close intent");
      lastIntent = order;
      backendClosing = closing;
    });
    mocks.intent.mockImplementation(realIpc.setWindowCloseIntent);
    let published: WindowFragment | undefined;
    mocks.publish.mockImplementation(async (fragment) => {
      if (fragment.window_label !== "mycmux-w2") return;
      if (backendClosing) throw new Error("window is closing");
      published = fragment;
    });

    await boot("mycmux-w2");
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.kill.mockRejectedValueOnce(new Error("kill failed"));

    await act(async () => {
      const closing = mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS);
      await closing;
    });
    expect(mocks.intent.mock.calls.map(([closing]) => closing)).toEqual([true, false]);
    expect(mocks.kill).toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(backendClosing).toBe(false);

    await act(async () => deliverClose());
    await act(async () => {
      useWorkspaceListStore.getState().renameWorkspace("victim-ws", "Resumed layout");
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(published?.workspaces.find((ws) => ws.id === "victim-ws")?.name).toBe("Resumed layout");

    await act(async () => root.unmount());
    __resetWindowCloseStateForTests();
    __resetGroupingRuntimeForTests();
    __resetPersistenceCoordinatorForTests();
    setWindowRole(false);
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    mocks.getFragments.mockResolvedValue([{ ...published! }]);
    mocks.save.mockClear();
    root = createRoot(host);
    await boot("main");
    await act(async () => {
      mocks.events.get(WINDOW_REGISTRY_CHANGED_EVENT)!({ payload: undefined });
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mocks.save.mock.lastCall?.[0].workspaces).toEqual([
      expect.objectContaining({ id: "victim-ws", name: "Resumed layout" }),
    ]);
  });

  it("close-r2 saves after a non-timeout metadata failure following confirmation", async () => {
    await boot("main");
    const failure = new Error("metadata unavailable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.metadata.mockResolvedValueOnce({}).mockRejectedValueOnce(failure);
    mocks.save.mockClear();
    const closing = mocks.close!({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(mocks.destroy.mock.calls.length || document.querySelector('[role="dialog"]')).toBeTruthy());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await closing;
    expect(mocks.confirm.mock.invocationCallOrder[0]).toBeLessThan(mocks.metadata.mock.invocationCallOrder.at(-1)!);
    expect(warn).toHaveBeenCalledWith("[persist] Failed to flush pty metadata snapshot:", failure);
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.intent.mock.invocationCallOrder[0]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it.each(["metadata", "fragments"] as const)(
    "close-r2 explains a pre-confirmation %s timeout only in a normal window",
    async step => {
      await boot("main");
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const pending = new Promise<never>(() => {});
      if (step === "metadata") mocks.metadata.mockReturnValue(pending);
      else mocks.getFragments.mockReturnValue(pending);
      for (const trial of [false, true]) {
        if (trial) bootTrial();
        useToastStore.setState({ toasts: [] });
        const closing = mocks.close!({ preventDefault: vi.fn() });
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS - 1);
        expect(useToastStore.getState().toasts).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await closing;
        expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual(trial ? [] : [
          "ウィンドウの状態を確認できなかったため、閉じませんでした。もう一度 × を押してください。",
        ]);
        expect(mocks.confirm).not.toHaveBeenCalled();
        expect(mocks.intent).not.toHaveBeenCalled();
        expect(mocks.kill).not.toHaveBeenCalled();
        expect(mocks.destroy).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["metadata", "fragments"] as const)(
    "COR-003 cancels before confirmation on a hung %s and permits another close",
    async step => {
      await boot("main");
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let reply!: () => void;
      if (step === "metadata") mocks.metadata.mockReturnValueOnce(new Promise(resolve => { reply = () => resolve({}); }));
      else mocks.getFragments.mockReturnValueOnce(new Promise(resolve => { reply = () => resolve(mocks.fragments); }));
      mocks.save.mockClear();
      const first = mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS - 1);
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.intent).not.toHaveBeenCalled();
      await mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(2);
      await first;
      reply();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
      expect(mocks.intent).not.toHaveBeenCalled();
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(alive.size).toBe(4);
      expect(useWorkspaceListStore.getState().workspaces[0].id).toBe("victim-ws");
      mocks.confirm.mockResolvedValueOnce(false);
      await mocks.close!({ preventDefault: vi.fn() });
      expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(expect.any(Array), "window", { peerWindowCount: 1 });
      expect(mocks.intent).not.toHaveBeenCalled();
      await mocks.close!({ preventDefault: vi.fn() });
      expect(mocks.destroy).toHaveBeenCalledOnce();
    },
  );

  it.each(["metadata timeout", "save timeout", "save rejection", "fragment rejection"] as const)(
    "COR-003 returns to the window on Escape after %s and ignores a late response",
    async step => {
      await boot("main");
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let reply!: () => void;
      const late = new Promise<void>(resolve => { reply = resolve; });
      if (step === "metadata timeout") mocks.metadata.mockResolvedValueOnce({}).mockReturnValueOnce(late.then(() => ({})));
      if (step === "save timeout") mocks.save.mockReturnValueOnce(late);
      if (step === "save rejection") mocks.save.mockRejectedValueOnce(new Error("write failed"));
      if (step === "fragment rejection") mocks.getFragments.mockResolvedValueOnce(mocks.fragments).mockRejectedValueOnce(new Error("read failed"));
      const close = mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS - 1);
      if (step.endsWith("timeout")) expect(document.querySelector('[role="dialog"]')).toBeNull();
      await vi.advanceTimersByTimeAsync(2);
      expect(mocks.confirm).toHaveBeenCalledOnce();
      expect(mocks.intent).not.toHaveBeenCalled();
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("保存");
      expect([...dialog!.querySelectorAll("button")].map(button => button.textContent)).toEqual(["戻る", "保存せずに閉じる"]);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await close;
      reply();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(alive.size).toBe(4);
      await mocks.close!({ preventDefault: vi.fn() });
      expect(mocks.confirm).toHaveBeenCalledTimes(2);
      expect(mocks.destroy).toHaveBeenCalledOnce();
    },
  );

  it.each(["timeout", "rejection"])("COR-003 requires explicit consent to close after a save %s", async failure => {
    await boot("main");
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    if (failure === "timeout") mocks.save.mockReturnValueOnce(new Promise(() => {}));
    else mocks.save.mockRejectedValueOnce(new Error("write failed"));
    const closing = mocks.close!({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 3);
    expect(mocks.intent).not.toHaveBeenCalled();
    expect(mocks.kill).not.toHaveBeenCalled();
    const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find(button => button.textContent === "保存せずに閉じる");
    expect(button).toBeDefined();
    button!.click();
    await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS + 1);
    await closing;
    expect(mocks.intent).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect([...alive].sort()).toEqual(["keeper-a", "keeper-b"]);
  });

  it(
    "destroys the window after a hung kill and accepts a second close request",
    async () => {
      await boot("main");
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const pending = new Promise<never>(() => {});
      mocks.kill.mockReturnValue(pending);
      const first = mocks.close!({ preventDefault: vi.fn() });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS - 1);
        expect(mocks.destroy).not.toHaveBeenCalled();
        expect(mocks.kill).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 10);
        await first;
      });
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(mocks.kill.mock.calls.map(([id]) => id)).toEqual(["victim-a", "victim-b"]);
      expect(useWorkspaceListStore.getState().workspaces).toEqual([]);
      expect(warn).toHaveBeenCalledWith("[window-close] Timed out:", expect.any(String));
      const second = mocks.close!({ preventDefault: vi.fn() });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 10);
        await second;
      });
      expect(mocks.destroy).toHaveBeenCalledTimes(2);
      expect(alive.has("keeper-a")).toBe(true);
      expect(alive.has("keeper-b")).toBe(true);
    },
  );

  it("L3 drop 84 destroys the child after the local sessions stop without a close write", async () => {
    await boot("mycmux-w2");
    mocks.intent.mockImplementation(async (_closing, persist) => {
      if (persist) throw new Error("close write failed");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await act(async () => mocks.close!({ preventDefault: vi.fn() }));

    expect(mocks.kill.mock.calls.map(([id]) => id)).toEqual(["victim-a", "victim-b"]);
    expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(mocks.kill.mock.invocationCallOrder[1]).toBeLessThan(mocks.destroy.mock.invocationCallOrder[0]);
    expect(mocks.intent.mock.calls).toEqual([[true]]);
    expect(useWorkspaceListStore.getState().workspaces).toEqual([]);
    expect([...alive].sort()).toEqual(["keeper-a", "keeper-b"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["publish", "intent", "adoption", "destroy"] as const)(
    "bounds a hung %s during destruction and releases the close guards",
    async (hungStep) => {
      const pending = new Promise<never>(() => {});
      if (hungStep === "publish") mocks.publish.mockReturnValue(pending);
      await boot("mycmux-w2");
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      if (hungStep === "intent") mocks.intent.mockReturnValue(pending);
      if (hungStep === "adoption") mocks.takePending.mockReturnValue(pending);
      if (hungStep === "destroy") mocks.destroy.mockReturnValue(pending);
      const first = mocks.close!({ preventDefault: vi.fn() });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 10);
        await first;
      });
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(useWorkspaceListStore.getState().workspaces).toEqual([]);
      if (hungStep === "destroy") expect(mocks.intent.mock.calls.map(([closing]) => closing)).toEqual([true]);
      const second = mocks.close!({ preventDefault: vi.fn() });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 10);
        await second;
      });
      expect(mocks.destroy).toHaveBeenCalledTimes(2);
    },
  );

  it("does not apply metadata that arrives after its close deadline", async () => {
    await boot("main");
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let resolveMetadata!: (value: Record<string, unknown>) => void;
    mocks.metadata.mockReturnValue(new Promise((resolve) => { resolveMetadata = resolve; }));
    const closing = mocks.close!({ preventDefault: vi.fn() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 10);
      await closing;
    });
    const { usePaneMetadataStore } = await import("../../src/stores/paneMetadataStore");
    const metadataBeforeLateReply = usePaneMetadataStore.getState().metadata;
    resolveMetadata({ "victim-a": { session_id: "victim-a", process_name: "cmd.exe", cwd: "late" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(usePaneMetadataStore.getState().metadata).toBe(metadataBeforeLateReply);
  });


  describe("0912 close while stopping terminals", () => {
    const key = "closing-memo";
    const draft = {
      owner: "victim-a", sourcePath: "memo.md", sourceMtimeMs: 1, content: "first",
      dirty: true, revision: 1, editId: Symbol(),
    };
    const late = { ...draft, content: "first and second", revision: 2, editId: Symbol() };

    function editMemo({ dirty = true, partial = false } = {}) {
      const current = workspace();
      const tabs = current.panes[0].tabs;
      tabs[0] = { ...tabs[0], type: "browser", sourcePath: draft.sourcePath, sourceKind: "markdown", isDirty: dirty };
      if (partial) tabs.push({ id: "refused", sessionId: "refused", agentId: "shell", type: "terminal" });
      useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
      putArtifactDraft(key, dirty ? draft : { ...draft, dirty: false });
      return tabs[0];
    }

    function trialStop(onStop: () => void, phase: "complete" | "partial" = "complete") {
      bootTrial();
      const plan = trialReceipt();
      const actions: string[] = [];
      mocks.wire.mockImplementation(async (_command, value) => {
        const { action } = (value as { request: { action: string } }).request;
        actions.push(action);
        if (action === "placement") return { generation: "synthetic-generation", revision: "layout", tabs: [] };
        if (action !== "confirm") return plan;
        onStop();
        // Exercise partial cleanup even if the reply also marks the document stopped.
        return { ...plan, phase, targets: plan.targets.map(row => ({
          ...row, epoch: row.tab.kind === "browser" ? null : row.epoch,
          result: row.tab.id === "refused" ? "refused" : "stopped",
        })) };
      });
      return { plan, actions };
    }

    afterEach(() => {
      discardArtifactDraft(key);
      discardArtifactDraft("dashboard-memo");
    });

    it.each(["complete", "partial"] as const)("releases images only for removed tabs on a %s trial workspace close", async phase => {
      const { useComposerStore } = await import("../../src/stores/composerStore");
      const partial = phase === "partial";
      editMemo({ partial });
      const { plan } = trialStop(() => { if (partial) putArtifactDraft(key, late); }, phase);
      const images = [new File(["data"], "draft.png", { type: "image/png" })];
      const before = useComposerStore.getState().dashboardImagesBySession;
      try {
        useComposerStore.setState({ dashboardImagesBySession: {
          "victim-a": images, "victim-b": images, ...(partial ? { refused: images } : {}),
        } });
        const result = await closeWorkspaceAfterConfirmation("victim-ws", plan, new Set([draft.editId]));
        expect(result.closed).toBe(!partial);
        expect(useComposerStore.getState().dashboardImagesBySession).toEqual(
          partial ? { "victim-a": images, refused: images } : {},
        );
      } finally {
        useComposerStore.setState({ dashboardImagesBySession: before });
      }
    });

    it.each(["complete", "partial"] as const)("009 keeps a newer edit in the same tab on a %s workspace reply", async phase => {
      const tab = editMemo({ partial: phase === "partial" });
      const { plan, actions } = trialStop(() => putArtifactDraft(key, late), phase);
      const approved = new Set([draft.editId]);
      useToastStore.setState({ toasts: [] });
      const result = await closeWorkspaceAfterConfirmation("victim-ws", plan, approved);
      const pane = useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0];
      expect(pane?.tabs[0]).toBe(tab);
      expect(pane?.tabs.map(t => t.id)).toEqual(phase === "complete" ? [tab.id] : [tab.id, "refused"]);
      expect(pane?.activeTabId).toBe(tab.id);
      expect(getArtifactDraft(key)).toBe(late);
      expect(result.closed).toBe(false);
      expect(actions).toContain("cancel");
      expect(actions).not.toContain("finalize");
      expect(useToastStore.getState().toasts).toContainEqual(expect.objectContaining({
        kind: "warning", message: expect.stringContaining("資料"),
      }));
    });

    it("009 closes the whole workspace when only the approved edit's snapshot arrives late", async () => {
      editMemo();
      const { plan, actions } = trialStop(() => putArtifactDraft(key, { ...draft, content: "snapshot" }));
      const result = await closeWorkspaceAfterConfirmation("victim-ws", plan, new Set([draft.editId]));
      expect(result.closed).toBe(true);
      expect(actions).toContain("finalize");
      expect(useWorkspaceListStore.getState().workspaces).toHaveLength(0);
      expect(getArtifactDraft(key)).toBeUndefined();
    });

    it("009 gives CLI workspace close no permission to discard an edit made during the stop", async () => {
      const tab = editMemo({ dirty: false });
      useWorkspaceListStore.setState({ activeWorkspaceId: null });
      trialStop(() => putArtifactDraft(key, late));
      await expect(closeWorkspaceAfterConfirmation("victim-ws", undefined, "cli")).rejects.toThrow("unsaved_artifact_draft");
      expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].tabs).toEqual([tab]);
      expect(getArtifactDraft(key)).toBe(late);
    });

    function inputBlocked() {
      return document.body.hasAttribute("inert")
        && !window.dispatchEvent(new KeyboardEvent("keydown", { key: "x", cancelable: true }));
    }

    function expectInputRestored() {
      expect(document.body.hasAttribute("inert")).toBe(false);
      expect(window.dispatchEvent(new KeyboardEvent("keydown", { key: "x", cancelable: true }))).toBe(true);
      expect(window.dispatchEvent(new KeyboardEvent("keyup", { key: "x", cancelable: true }))).toBe(true);
    }

    async function confirmWindow(label: string) {
      await boot(label);
      const dialogs = await import("../../src/lib/appConfirmation");
      const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
      mocks.confirm.mockImplementation(real.confirmPaneClose);
      return vi.spyOn(dialogs, "confirm").mockResolvedValue(true);
    }

    it.each([
      ["main", "success"], ["main", "timeout"], ["mycmux-w2", "first edit"], ["mycmux-w2", "dashboard"],
    ])("013 protects late edits while %s awaits a terminal stop (%s)", async (label, step) => {
      const answer = await confirmWindow(label);
      const tab = editMemo({ dirty: step !== "first edit" });
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let stopped!: () => void;
      const pending = new Promise<void>(resolve => { stopped = resolve; });
      mocks.kill.mockImplementation(id => id === "victim-b" ? pending : Promise.resolve());
      const closing = mocks.close!({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.kill).toHaveBeenCalledWith("victim-b");
      const blocked = inputBlocked();
      const updated = step === "dashboard" ? { ...late, owner: dashboardDraftOwner } : late;
      const updatedKey = step === "dashboard" ? "dashboard-memo" : key;
      putArtifactDraft(updatedKey, updated);
      if (step === "timeout") await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS);
      else stopped();
      await closing;
      expect(getArtifactDraft(updatedKey)).toBe(updated);
      if (step === "dashboard") expect(getArtifactDraft(key)).toBe(draft);
      expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].tabs[0]).toBe(tab);
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(mocks.intent.mock.calls).toEqual([[true], [false]]);
      expect(answer).toHaveBeenCalledOnce();
      expect(blocked).toBe(true);
      expectInputRestored();
    });

    it.each(["complete", "partial"] as const)("013 keeps a trial window's late edit on a %s reply", async phase => {
      const answer = await confirmWindow("mycmux-w2");
      const tab = editMemo({ partial: phase === "partial" });
      mocks.publish.mockImplementation(async fragment => { mocks.fragments = [{ ...fragment }]; });
      let blocked = false;
      const { actions } = trialStop(() => {
        blocked = inputBlocked();
        putArtifactDraft(key, late);
      }, phase);
      await mocks.close!({ preventDefault: vi.fn() });
      expect(actions).toContain("confirm");
      expect(mocks.destroy).not.toHaveBeenCalled();
      const tabs = useWorkspaceListStore.getState().getWorkspace("victim-ws")?.panes[0].tabs;
      expect(tabs?.[0]).toBe(tab);
      expect(tabs?.map(t => t.id)).toEqual(phase === "complete" ? [tab.id] : [tab.id, "refused"]);
      expect(getArtifactDraft(key)).toBe(late);
      expect(actions).toContain("cancel");
      const cancelled = mocks.wire.mock.calls.map(([, value]) =>
        (value as { request?: { action?: string; removedTabIds?: string[] } })?.request)
        .find(request => request?.action === "cancel");
      expect(cancelled?.removedTabIds).toEqual(["victim-b"]);
      expect(useClosingNoticeStore.getState().text).toBeNull();
      expect(answer).toHaveBeenCalledOnce();
      expect(blocked).toBe(true);
      expectInputRestored();
    });

    it.each([false, true])("013 releases input and accepts a retry after a failed stop (trial %s)", async trial => {
      const answer = await confirmWindow("main");
      editMemo();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let blocked = false;
      const fail = () => {
        blocked = inputBlocked();
        throw new Error("stop failed");
      };
      if (trial) {
        mocks.publish.mockImplementation(async fragment => { mocks.fragments = [{ ...fragment }]; });
        trialStop(fail);
      } else {
        mocks.kill.mockImplementationOnce(async () => fail());
      }
      await mocks.close!({ preventDefault: vi.fn() });
      expect(blocked).toBe(true);
      expectInputRestored();
      answer.mockResolvedValueOnce(false);
      await mocks.close!({ preventDefault: vi.fn() });
      expect(answer).toHaveBeenCalledTimes(2);
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(getArtifactDraft(key)).toBe(draft);
      expectInputRestored();
    });

    it.each([false, true])("013 holds input through destroy for an approved snapshot (trial %s)", async trial => {
      const answer = await confirmWindow("main");
      editMemo();
      const snapshot = () => putArtifactDraft(key, { ...draft, content: "snapshot" });
      if (trial) {
        mocks.publish.mockImplementation(async fragment => { mocks.fragments = [{ ...fragment }]; });
        trialStop(snapshot);
      } else {
        mocks.kill.mockImplementationOnce(async () => snapshot());
      }
      let blocked = false;
      mocks.destroy.mockImplementationOnce(async () => { blocked = inputBlocked(); });
      await mocks.close!({ preventDefault: vi.fn() });
      expect(answer).toHaveBeenCalledOnce();
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(blocked).toBe(true);
      expectInputRestored();
    });
  });

  describe("editor R2 close approval", () => {
    const draft = { owner: "victim-a", sourcePath: "/test/a.md", sourceMtimeMs: 3,
      dirty: true, content: "keep me", revision: 1 };
    const key = "victim-draft";
    beforeEach(async () => {
      const drafts = await import("../../src/stores/artifactDraftStore");
      drafts.putArtifactDraft(key, draft);
    });
    afterEach(async () => {
      const drafts = await import("../../src/stores/artifactDraftStore");
      drafts.discardArtifactDrafts([draft.owner]);
    });

    it("asks in the workspace question once and only covers that revision", async () => {
      const dialogs = await import("../../src/lib/appConfirmation");
      const drafts = await import("../../src/stores/artifactDraftStore");
      const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
      const answer = vi.spyOn(dialogs, "confirm").mockImplementation(async text => text.includes("保存していない資料の変更は失われます。"));
      const approvedDrafts = new Set<symbol>();
      expect(await real.confirmPaneClose(workspace().panes, "workspace", { approvedDrafts })).toBe(true);
      expect(answer).toHaveBeenCalledTimes(1);
      drafts.putArtifactDraft(key, { ...draft, revision: 2 });
      expect((await closeWorkspaceAfterConfirmation("victim-ws", undefined, approvedDrafts)).closed).toBe(false);
      expect(answer).toHaveBeenCalledTimes(2);
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(await real.confirmPaneClose(workspace().panes, "workspace", { approvedDrafts })).toBe(true);
      expect((await closeWorkspaceAfterConfirmation("victim-ws", undefined, approvedDrafts)).closed).toBe(true);
      expect(answer).toHaveBeenCalledTimes(3);
    });

    it("returns false when a new draft cancels the destructive half", async () => {
      const dialogs = await import("../../src/lib/appConfirmation");
      vi.spyOn(dialogs, "confirm").mockResolvedValue(false);
      const closed = await socketListener.closeWindowWorkspacesAndDestroy();
      expect(closed).toBe(false);
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
    });

    it("resumes autosave when a revision edited during final save is kept", async () => {
      const dialogs = await import("../../src/lib/appConfirmation");
      const drafts = await import("../../src/stores/artifactDraftStore");
      const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
      await boot("main");
      vi.useFakeTimers();
      mocks.confirm.mockImplementation(real.confirmPaneClose);
      const answer = vi.spyOn(dialogs, "confirm").mockImplementation(async text =>
        text.includes("保存していない資料の変更は失われます。"));
      mocks.save.mockImplementationOnce(async () => {
        drafts.putArtifactDraft(key, { ...draft, content: "new edit", revision: 2 });
        useWorkspaceListStore.getState().renameWorkspace("victim-ws", "Changed while closing");
      });
      await mocks.close!({ preventDefault: vi.fn() });
      expect(answer).toHaveBeenCalledTimes(2);
      expect(answer.mock.calls[1][0]).toContain("a.md");
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(drafts.getArtifactDraft(key)?.content).toBe("new edit");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.save.mock.lastCall?.[0].workspaces).toContainEqual(
        expect.objectContaining({ id: "victim-ws", name: "Changed while closing" }));
    });

    it("keeps the draft when the separate save-failure question is declined", async () => {
      const dialogs = await import("../../src/lib/appConfirmation");
      const drafts = await import("../../src/stores/artifactDraftStore");
      const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
      await boot("main");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      mocks.confirm.mockImplementation(real.confirmPaneClose);
      const answer = vi.spyOn(dialogs, "confirm").mockImplementation(async text =>
        text.includes("保存していない資料の変更は失われます。"));
      mocks.save.mockRejectedValueOnce(new Error("save failed"));
      await mocks.close!({ preventDefault: vi.fn() });
      expect(answer).toHaveBeenCalledTimes(2);
      expect(answer.mock.calls[1][0]).toContain("保存を確認できませんでした");
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(drafts.getArtifactDraft(key)).toBe(draft);
    });

    it("forgets approved drafts at workspace removal even if destroy times out", async () => {
      const dialogs = await import("../../src/lib/appConfirmation");
      const drafts = await import("../../src/stores/artifactDraftStore");
      vi.spyOn(dialogs, "confirm").mockResolvedValue(true);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.useFakeTimers();
      mocks.destroy.mockReturnValueOnce(new Promise(() => {}));
      const closing = socketListener.closeWindowWorkspacesAndDestroy().catch(error => error);
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 3);
      await closing;
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(document.body.hasAttribute("inert")).toBe(false);
      expect(useWorkspaceListStore.getState().getWorkspace("victim-ws")).toBeUndefined();
      expect(drafts.getArtifactDraft(key)).toBeUndefined();
    });
  });

  it.each(["saved", "save failure", "save timeout", "prepare timeout"] as const)(
    "editor R2 asks once about the hidden draft and window on %s",
    async step => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const drafts = await import("../../src/stores/artifactDraftStore");
      const dialogs = await import("../../src/lib/appConfirmation");
      const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
      await boot("main");
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const owner = drafts.dashboardDraftOwner;
      const key = drafts.artifactDraftKey(owner, "/test/hidden.md");
      const draft = { owner, sourcePath: "/test/hidden.md", sourceMtimeMs: 3,
        dirty: true, content: "unwritten", revision: 1 };
      drafts.putArtifactDraft(key, draft);
      const answer = vi.spyOn(dialogs, "confirm").mockImplementation(async text =>
        text.includes("保存していない資料の変更は失われます。") || text.includes("保存を確認できませんでした"));
      mocks.confirm.mockImplementation(real.confirmPaneClose);
      if (step === "prepare timeout") mocks.getFragments.mockReturnValueOnce(new Promise(() => {}));
      if (step === "save failure") mocks.save.mockRejectedValueOnce(new Error("save failed"));
      if (step === "save timeout") mocks.save.mockReturnValueOnce(new Promise(() => {}));
      try {
        const closing = mocks.close!({ preventDefault: vi.fn() });
        // A timed-out save can also outlast the pending-write wait before destroy.
        await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_TIMEOUT_MS * 3);
        await closing;
        if (step === "prepare timeout") {
          expect(answer).not.toHaveBeenCalled();
          expect(mocks.kill).not.toHaveBeenCalled();
          expect(mocks.destroy).not.toHaveBeenCalled();
          expect(drafts.getArtifactDraft(key)).toBe(draft);
          answer.mockResolvedValueOnce(false);
          await mocks.close!({ preventDefault: vi.fn() });
          expect(mocks.destroy).not.toHaveBeenCalled();
          expect(drafts.getArtifactDraft(key)).toBe(draft);
        } else {
          expect(mocks.destroy).toHaveBeenCalledOnce();
        }
        const saveFailed = step === "save failure" || step === "save timeout";
        expect(answer).toHaveBeenCalledTimes(saveFailed ? 2 : 1);
        const [message, options] = answer.mock.calls[0];
        expect(message).toContain("hidden.md");
        expect(message).toContain("保存していない資料の変更は失われます。");
        expect(options).toMatchObject({ okLabel: "破棄して閉じる", cancelLabel: "戻る" });
        expect(message).toContain("タブ");
        if (saveFailed) {
          const [warning, buttons] = answer.mock.calls[1];
          expect(warning).toContain("保存を確認できませんでした");
          expect(warning).not.toContain("hidden.md");
          expect(buttons).toMatchObject({ okLabel: "保存せずに閉じる", cancelLabel: "戻る" });
        }
      } finally {
        drafts.discardArtifactDrafts([owner]);
      }
    },
  );

  it("can cancel a window close for a hidden dashboard artifact before killing anything", async () => {
    const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
    mocks.confirm.mockImplementationOnce(real.confirmPaneClose);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { artifactDraftKey, dashboardDraftOwner, discardArtifactDrafts, getArtifactDraft, putArtifactDraft } =
      await import("../../src/stores/artifactDraftStore");
    const dialogs = await import("../../src/lib/appConfirmation");
    const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(false);
    await boot("mycmux-w2");
    const key = artifactDraftKey(dashboardDraftOwner, "/test/hidden.md");
    const draft = { owner: dashboardDraftOwner, sourcePath: "/test/hidden.md", sourceMtimeMs: 3,
      dirty: true, content: "work in progress", revision: 1 };
    putArtifactDraft(key, draft);
    try {
      await act(async () => mocks.close!({ preventDefault: vi.fn() }));
      expect(answer).toHaveBeenCalledWith(expect.stringContaining("hidden.md"), expect.anything());
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(getArtifactDraft(key)).toBe(draft);
    } finally {
      discardArtifactDrafts([dashboardDraftOwner]);
    }
  });

  it("waits for the feedback copy-or-discard choice before an OS close can destroy the window", async () => {
    await boot("mycmux-w2");
    feedback.status.mockResolvedValue({ configured: true });
    feedback.send.mockRejectedValue(new Error("synthetic request failure"));
    const key = "mycmux.feedback.draft.v2.os-close";
    const saved = JSON.stringify({ category: "bug", feature: "dashboard", problem: "保存済みの本文",
      want: "希望する変更", urgency: "soon", sender: "北斗 太郎", failed: true, savedAt: 1 });
    localStorage.setItem(key, saved);
    const setItem = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
      if (name.startsWith("mycmux.feedback.draft.")) throw new DOMException("disk full", "QuotaExceededError");
      setItem.call(this, name, value);
    });
    const clipboard = vi.fn(async (_text: string) => {});
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
    const form = createRoot(document.createElement("div"));
    let close!: Promise<void>;
    try {
      await act(async () => form.render(createElement(FeedbackDialog, {
        initialImages: [], captureMessage: "", onClose: () => form.render(null),
      })));
      const body = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="困っていること"]')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(body, "保存できなかった本文");
      await act(async () => { body.dispatchEvent(new Event("input", { bubbles: true })); });
      const getButton = (label: string) => [...document.querySelectorAll("button")].find(button => button.textContent === label);
      await act(async () => getButton("送る")!.click());
      expect(feedback.send).toHaveBeenCalledOnce();
      const preventDefault = vi.fn();
      await act(async () => { close = mocks.close!({ preventDefault }); });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(mocks.destroy).not.toHaveBeenCalled();
      expect(mocks.kill).not.toHaveBeenCalled();
      const copy = getButton("本文をコピー");
      expect(copy).toBeDefined();
      await act(async () => copy!.click());
      expect(clipboard).toHaveBeenCalledWith("保存できなかった本文\n\n希望する変更");
      expect(body.value).toBe("保存できなかった本文");
      expect(mocks.destroy).not.toHaveBeenCalled();
      await act(async () => { getButton("未保存の本文を破棄して閉じる")!.click(); await close; });
      expect(mocks.destroy).toHaveBeenCalledOnce();
      expect(localStorage.getItem(key)).toBe(saved);
      expect(feedback.send).toHaveBeenCalledOnce();
    } finally {
      await act(async () => { form.unmount(); await close; });
      quota.mockRestore();
      localStorage.removeItem(key);
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("waits for a human answer beyond the IPC deadline and never destroys on a negative answer", async () => {
    await boot("main");
    vi.useFakeTimers();
    let decide!: (value: boolean) => void;
    mocks.confirm.mockReturnValueOnce(new Promise((resolve) => { decide = resolve; }));
    const pending = mocks.close!({ preventDefault: vi.fn() });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(mocks.kill).not.toHaveBeenCalled();
    await act(async () => { decide(false); await pending; });
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
  });
  it("coalesces repeated close requests while confirmation is pending", async () => {
    let decide!: (confirmed: boolean) => void;
    mocks.confirm.mockReturnValueOnce(new Promise((resolve) => { decide = resolve; }));
    await boot("main");
    const first = mocks.close?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const secondPrevent = vi.fn();
    await mocks.close?.({ preventDefault: secondPrevent });
    expect(secondPrevent).toHaveBeenCalledOnce();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    await act(async () => { decide(false); await first; });
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
  });
  it("counts an agent tab as running while its foreground process is a shell", async () => {
    await boot("main");
    const current = workspace();
    const rows = [
      { sessionId: "claude-pty", process_name: "bash.exe", agent_active: true },
      { sessionId: "codex-pty", process_name: "pwsh.exe", agent_active: true },
      { sessionId: "agy-pty", process_name: "cmd.exe", agent_active: false, live_agent_kind: "antigravity" },
      { sessionId: "shell-pty", process_name: "bash.exe", agent_active: false },
    ];
    current.panes[0].tabs = rows.map(({ sessionId }) => ({
      id: sessionId, sessionId, agentId: "shell", type: "terminal" as const, label: sessionId,
    }));
    current.panes[0].sessionId = current.panes[0].activeTabId = "claude-pty";
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    mocks.metadata.mockResolvedValue(Object.fromEntries(rows.map(({ sessionId, ...meta }) =>
      [sessionId, { session_id: sessionId, cwd: "/fixture", ...meta }])));
    const dialogs = await import("../../src/lib/appConfirmation");
    const real = await vi.importActual<typeof import("../../src/lib/paneCloseConfirmation")>("../../src/lib/paneCloseConfirmation");
    mocks.confirm.mockImplementation(real.confirmPaneClose);
    const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(false);
    await act(async () => mocks.close!({ preventDefault: vi.fn() }));
    expect(answer).toHaveBeenCalledOnce();
    const message = answer.mock.calls[0][0];
    expect(message).toContain("稼働中のタブが 3 個あります");
    expect(answer.mock.calls[0][1]?.closingTabs).toEqual(rows.map(row => expect.stringContaining(row.sessionId)));
    expect(message).not.toContain("claude-pty");
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

});
