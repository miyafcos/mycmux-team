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
  destroy: vi.fn(async () => {}),
  save: vi.fn(async (_data: import("../../src/lib/ipc").PersistentData) => {}),
  publish: vi.fn(async (_fragment: import("../../src/lib/ipc").WindowFragment) => {}),
  release: vi.fn(async () => 0),
  response: vi.fn(async (_id: string, _result: unknown, _error: string | null) => {}),
  quit: vi.fn(async () => {}),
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
vi.mock("@tauri-apps/api/core", async (original) => {
  const actual = await original<typeof import("@tauri-apps/api/core")>();
  return {
    ...actual,
    invoke: (command: string, args?: Parameters<typeof actual.invoke>[1]) => {
      if (command === "publish_window_fragment" && (args as { readCloseIntentDocument?: boolean })?.readCloseIntentDocument) {
        return Promise.resolve(0);
      }
      if (command.startsWith("agent_wire_")) return mocks.wire(command, args);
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
    savePersistentData: mocks.save, setWindowCloseIntent: (closing: boolean, destroy = false) => destroy ? mocks.destroy() : mocks.intent(closing),
    killSession: mocks.kill, quitApp: mocks.quit,
  };
});

const feedback = vi.hoisted(() => ({ send: vi.fn(), status: vi.fn() }));
vi.mock("../../src/components/feedback/feedbackApi", () => ({
  getFeedbackDestinationStatus: feedback.status,
  sendFeedback: feedback.send,
}));
import { FeedbackDialog } from "../../src/components/feedback/FeedbackDialog";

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
import { reopenTrialRecovery } from "../../src/lib/trialClosedTab";
import { restoreWorkspaceConfigs } from "../../src/lib/workspaceRestore";
import { publishTrialWindowFragment, trialClosePresentation, wireTabs, type TrialCloseResult } from "../../src/lib/agentWireProduct";
import { closeWorkspaceAfterConfirmation } from "../../src/lib/workspaceClose";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useToastStore } from "../../src/stores/toastStore";
import { dashboardDraftOwner, discardArtifactDraft, getArtifactDraft, putArtifactDraft } from "../../src/stores/artifactDraftStore";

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
    __resetWindowCloseStateForTests();
    mocks.metadata.mockReset().mockResolvedValue({});
    mocks.getFragments.mockReset().mockImplementation(async () => mocks.fragments);
    mocks.save.mockReset().mockResolvedValue(undefined);
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.intent.mockReset().mockResolvedValue(undefined);
    mocks.destroy.mockReset().mockResolvedValue(undefined);
    __resetGroupingRuntimeForTests(); __resetPersistenceCoordinatorForTests();
    setWindowRole(false); resetWindowContextCacheForTests();
    mocks.confirm.mockResolvedValue(true);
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
      "error", "窓を閉じませんでした。タブの停止を確認できません。会話の状態を確認してから閉じてください。",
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
      tearoutStrings: { failed: "synthetic close failure" }, cancelTrialClose: async () => {},
      getWindowFragments: async () => [], windowLabel: () => "synthetic-window",
      beginLayoutOperation: () => () => {},
    };
    const run = new Function(...Object.keys(dependencies), ts.transpile(
      body + "\nreturn " + handler + ";",
    ))(...Object.values(dependencies));
    await run(initial.id);
    expect(confirm.mock.calls[0][0].flatMap(pane => pane.tabs.map(tab => tab.sessionId))).toContain("synthetic-added");
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ operation: "synthetic-close" }), expect.any(Set));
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
    await reopenTrialRecovery({
      kind: "recovery", operation: prepared.operation, order: "1",
      snapshot: { place: { workspaceId: current.id, paneId: pane().id }, workspaceName: current.name,
        paneIndex: 0, tabIndex: 0, insertIndex: 0, reopenId: "recovered-cwd", tab: snapshot },
    });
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
  it.each(["main", "mycmux-w2"])("closing %s confirms its panes and leaves the keeper PTYs alive", async (label) => {
    await boot(label);
    mocks.save.mockClear();
    const preventDefault = vi.fn();
    await act(async () => mocks.close?.({ preventDefault }));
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
    expect(mocks.intent.mock.invocationCallOrder[0]).toBeLessThan(mocks.takePending.mock.invocationCallOrder.at(-1)!);
    if (label === "main") {
      expect(mocks.save).toHaveBeenCalledOnce();
      expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.intent.mock.invocationCallOrder[0]);
      expect(mocks.save.mock.calls[0][0].workspaces.map((ws) => ws.id).sort()).toEqual(["keeper-ws", "victim-ws"]);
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

});
