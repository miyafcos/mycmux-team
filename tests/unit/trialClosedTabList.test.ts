// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentWireTabProjection, TrialClosedTab, TrialRecoveryTab } from "../../src/lib/agentWireProduct";
import * as dashboard from "../../src/lib/dashboardHost";
import * as ipc from "../../src/lib/ipc";
import * as peers from "../../src/lib/socketCommandWindows";
import { listTrialClosedEntries, reopenClosedTrialWindow, reopenTrialEntry } from "../../src/lib/trialClosedTab";
import { resetLayoutQuitForTests, stopNewLayoutOperations } from "../../src/lib/layoutQuit";
import { prepareTrialWorkspaceClose } from "../../src/lib/workspaceClose";
import { noteCloseByKey, peekClosedPane, popClosedPane, prepareClosedWindow, withClosedPaneOrder } from "../../src/stores/closedPaneStore";
import { selectedTrialPaneTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useUiStore } from "../../src/stores/uiStore";
import type { PaneTab, Workspace } from "../../src/types";

const native = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<object>(), invoke: native.invoke, isTauri: () => false,
}));
vi.mock("../../src/components/layout/SocketListener", () => ({ saveTrialRecoveredLayout: native.save }));

const here = { workspaceId: "receiver", paneId: "current" };
const there = { workspaceId: "closed", paneId: "gone" };
const terminal = (id: string): PaneTab => ({ id, sessionId: "pty-" + id, agentId: "shell-starter", type: "terminal", label: id });
const workspace: Workspace = {
  id: here.workspaceId, name: "Sample", status: "running", createdAt: 1, gridTemplateId: "1x1",
  panes: [{ id: here.paneId, sessionId: "pty-kept", agentId: "shell-starter", tabs: [terminal("kept")], activeTabId: "kept" }],
  splitColumns: [[here.paneId]],
};
const talk: TrialClosedTab = {
  sourceWindow: "peer", tabId: "sample", agent: "grok", hasSession: true, place: there, order: "9007199254740995",
  display: { closedAt: 15, from: "window", workspaceName: "Other", ordinal: 2 },
};
const recovery: TrialRecoveryTab = {
  sourceWindow: "peer", operation: "partial", order: "9007199254740994", kind: "recovery",
  display: { closedAt: 14, from: "key", workspaceName: "" },
  snapshot: { reopenId: "recovered", place: here, paneIndex: 0, tabIndex: 0, insertIndex: 0, workspaceName: "Sample",
    tab: { agent_id: "shell-starter", tab_id: "stopped", cwd: "/sample", label: "Sample name", agent_kind: "codex" } },
};
const openIds = () => useWorkspaceListStore.getState().workspaces.flatMap(row => row.panes.flatMap(pane => pane.tabs.map(tab => tab.id)));
let saved: (TrialClosedTab | TrialRecoveryTab)[];
let open: AgentWireTabProjection[];
let recoveryBusy = false;

beforeEach(() => {
  resetLayoutQuitForTests();
  while (popClosedPane()) { /* clear old fixtures */ }
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "document";
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, lastActivePaneByWorkspace: {} });
  useUiStore.setState({ activePaneId: "pty-kept" });
  useTrialConversationStore.setState({ ready: true, tabs: [], selection: {}, entries: {}, closed: null, error: undefined });
  saved = [talk, recovery];
  open = [];
  recoveryBusy = false;
  native.save.mockResolvedValue(undefined);
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "agent_wire_close") return { operation: "prepared", phase: "confirm", targets: [], trialTargets: [] };
    if (command !== "agent_wire_status") return;
    const request = args.request;
    switch (request.action) {
      case "placement": return { generation: "boot", revision: "current", tabs: open };
      case "closedTab": return request.all ? [...saved] : saved[0] ?? null;
      case "restoreTab": {
        const current = saved.find(row => row.kind !== "recovery" && row.tabId === request.tab
          && row.order === request.order && row.sourceWindow === request.sourceWindow);
        if (!current || current.kind === "recovery") throw "trial_closed_tab_changed";
        saved = saved.filter(row => row !== current);
        open.push({ tabId: current.tabId, allocation: "held", agent: current.agent, activity: "stopped",
          hasHistory: true, place: request.place });
        return;
      }
      case "claimRecovery":
      case "acknowledgeRecovery": {
        if (recoveryBusy) throw "trial_recovery_busy";
        const target = saved.find(row => row.kind === "recovery" && row.operation === request.operation
          && row.snapshot.reopenId === request.tab && row.order === request.order && row.sourceWindow === request.sourceWindow);
        if (!target) throw "trial_closed_tab_changed";
        if (request.action === "claimRecovery") return target;
        saved = saved.filter(row => row !== target);
        return;
      }
      default: throw new Error("unexpected trial action");
    }
  });
});

afterEach(() => {
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  native.invoke.mockReset();
  native.save.mockReset();
  vi.restoreAllMocks();
  while (popClosedPane()) { /* clear remaining fixtures */ }
  resetLayoutQuitForTests();
});

it("restores a selected older conversation once by its source, id and exact order", async () => {
  const older = { ...talk, tabId: "older", order: "9007199254740993", hasSession: false };
  saved.push(older);
  const rows = await listTrialClosedEntries();
  expect(rows.map(({ name }) => name)).toEqual(["Grok 2", "Sample name", "Grok 2"]);
  expect(rows[0]).toMatchObject({ service: "Grok", from: "window", workspaceName: "Other", closedAt: 15, lostConversation: false });
  expect(rows[1]).toMatchObject({ service: "Codex", from: "key", workspaceName: "Sample", closedAt: 14, lostConversation: true });
  expect(rows[2].lostConversation).toBe(true);
  expect(await reopenTrialEntry(rows[2])).toBe("opened");
  expect(saved).toEqual([talk, recovery]);
  expect(selectedTrialPaneTab(there)?.tabId).toBe(older.tabId);
  expect(useWorkspaceListStore.getState().getWorkspace(there.workspaceId)?.name).toBe("Other");
  expect(selectedTrialPaneTab(here)).toBeUndefined();
  expect(await reopenTrialEntry(rows[2])).toBe("taken");
  expect(open).toHaveLength(1);
});

it("only inserts a claimed recovery and acknowledges it after the layout has been saved", async () => {
  const entry = (await listTrialClosedEntries())[1];
  recoveryBusy = true;
  expect(await reopenTrialEntry(entry)).toBe("inUse");
  expect(openIds()).toEqual(["kept"]);
  recoveryBusy = false;
  native.save.mockRejectedValueOnce(new Error("save refused"));
  expect(await reopenTrialEntry(entry)).toBe("saveFailed");
  expect(saved).toEqual([talk, recovery]);
  expect(openIds()).toEqual(["recovered", "kept"]);
  expect(await reopenTrialEntry(entry)).toBe("opened");
  expect(saved).toEqual([talk]);
  expect(openIds()).toEqual(["recovered", "kept"]);
  expect(native.save).toHaveBeenCalledTimes(2);
});

it("opens a closed peer's conversation and terminal in order with two successive shortcuts", async () => {
  saved = [talk];
  const other = terminal("ordinary");
  const former: Workspace = {
    ...workspace, id: there.workspaceId, name: "Other", splitColumns: [[there.paneId]],
    panes: [{ id: there.paneId, agentId: "shell-starter", sessionId: other.sessionId, activeTabId: other.id, tabs: [other] }],
  };
  const commit = prepareClosedWindow([former], former.id, other.sessionId);
  withClosedPaneOrder("9007199254740994", commit);
  expect(peekClosedPane()).toMatchObject({ tabId: other.id, workspaceId: there.workspaceId, from: "window" });
  await Promise.all([reopenClosedTrialWindow(), reopenClosedTrialWindow()]);
  expect(open.map(row => [row.tabId, row.place])).toEqual([[talk.tabId, there]]);
  const restored = useWorkspaceListStore.getState().getWorkspace(there.workspaceId);
  expect(restored?.panes[0].tabs.filter(tab => tab.type === "terminal").map(tab => tab.id)).toEqual([other.id]);
  expect(restored?.panes).toHaveLength(1);
  expect(selectedTrialPaneTab(there)).toBeUndefined();
  expect(peekClosedPane()).toBeNull();
  expect(saved).toEqual([]);
});

it("retries publishing a new home before consuming a conversation and creates the workspace only once", async () => {
  const [row] = await listTrialClosedEntries();
  native.save.mockRejectedValueOnce(new Error("save refused"));
  expect(await reopenTrialEntry(row)).toBe("saveFailed");
  expect(saved).toContain(talk);
  expect(open).toEqual([]);
  expect(await reopenTrialEntry(row)).toBe("opened");
  expect(native.save).toHaveBeenCalledTimes(2);
  expect(open.map(tab => tab.place)).toEqual([there]);
  const workspaces = useWorkspaceListStore.getState().workspaces;
  expect(workspaces.map(item => item.id)).toEqual([here.workspaceId, there.workspaceId]);
  expect(workspaces[1].panes[0].tabs.map(tab => tab.type)).toEqual(["launcher"]);
});

it("asks a regular window by row id when a tearout lost the original workspace", async () => {
  vi.spyOn(dashboard, "isDetachedDashboardHost").mockReturnValue(true);
  const fragments = vi.spyOn(ipc, "getWindowFragments").mockResolvedValue([]);
  const send = vi.spyOn(peers, "requestPeerSocketCommand");
  const [row] = await listTrialClosedEntries();
  expect(await reopenTrialEntry(row)).toBe("failed");
  expect(send).not.toHaveBeenCalled();
  fragments.mockResolvedValue([{ window_label: "mycmux-w8", workspaces: [] }]);
  send.mockRejectedValueOnce(new peers.SocketCommandDeadlineError("closed_tab.trial", "after_dispatch"));
  expect(await reopenTrialEntry(row)).toBe("silent");
  expect(open).toEqual([]);
  expect(saved).toEqual([talk, recovery]);
  send.mockResolvedValueOnce("opened");
  const focus = vi.spyOn(ipc, "focusWindow").mockResolvedValue(undefined);
  expect(await reopenTrialEntry(row)).toBe("opened");
  expect(send).toHaveBeenLastCalledWith("mycmux-w8", "closed_tab.trial", { id: row.id }, expect.anything(), expect.anything());
  expect(focus).toHaveBeenCalledWith("mycmux-w8");
  expect(useWorkspaceListStore.getState().workspaces).toEqual([workspace]);
});

it("preserves the row when quitting or when there is no pane to display it", async () => {
  const entry = (await listTrialClosedEntries())[0];
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
  expect(await reopenTrialEntry(entry)).toBe("failed");
  await stopNewLayoutOperations();
  expect(await reopenTrialEntry(entry)).toBe("busy");
  expect(saved).toEqual([talk, recovery]);
  expect(open).toEqual([]);
});

it("keeps the key as the close source across asynchronous workspace preparation", async () => {
  noteCloseByKey();
  await prepareTrialWorkspaceClose(workspace.id);
  expect(native.invoke).toHaveBeenCalledWith("agent_wire_close", expect.objectContaining({
    request: expect.objectContaining({ action: "prepare", from: "key" }),
  }));
});

it("does not query a disabled trial ledger", async () => {
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  expect(await listTrialClosedEntries()).toEqual([]);
  expect(native.invoke).not.toHaveBeenCalled();
});
