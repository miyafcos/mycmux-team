// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { LayoutBackupSummary, PaneTabConfig, ResumeTarget, WorkspaceConfig } from "../../src/lib/ipc";
import { createSession, isLayoutLaunchPending, killSession } from "../../src/lib/ipc";
import { restoreWorkspaceConfigs } from "../../src/lib/workspaceRestore";
import { resumeLayoutAfterQuitCancel, stopNewLayoutOperations } from "../../src/lib/layoutQuit";
import {
  connectLayoutRecovery, offerLayoutRecovery, prepareRecoveredLayout, restoreLayoutBackup,
} from "../../src/lib/layoutRecovery";
import { restoreTearoutGroup } from "../../src/lib/tearout/model";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { endGroupingOperation, tryBeginGroupingOperation } from "../../src/stores/groupingRuntimeStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { prepareResumeSessions } from "../../src/lib/resumeQueue";
import { useResumeStore } from "../../src/stores/resumeStore";
import {
  adoptWorkspaceConfigs, buildWindowFragment, dedupeAgentSessionsInConfigs, openResumeAfterLayout,
  serializePersistentWorkspaceSet, subscribePersistedPaneMetadata,
} from "../../src/components/layout/SocketListener";

const invoke = vi.hoisted(() => vi.fn());
const trial = vi.hoisted(() => ({ select: vi.fn(), refresh: vi.fn().mockResolvedValue(true) }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke, Channel: class { id = 1; },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("../../src/stores/trialConversationStore", async original => ({
  ...await original<typeof import("../../src/stores/trialConversationStore")>(),
  refreshTrialWindow: trial.refresh, selectTrialTab: trial.select,
}));

function fixture(): WorkspaceConfig[] {
  return JSON.parse(readFileSync("tests/fixtures/layout-shrink.json", "utf8")).workspaces;
}

const summary: LayoutBackupSummary = {
  id: "10-20", timestampMs: 20, tabCount: 24, workspaceNames: ["Workspace 1"],
};
const message = () => useToastStore.getState().toasts.map(toast => toast.message).join("\n");
const tab = (id: string, kind: PaneTabConfig["agent_kind"] = "codex", account = "one"): PaneTabConfig => ({
  tab_id: id, session_id: "pty-" + id, agent_id: "shell-starter", type: "terminal",
  agent_kind: kind, agent_session_id: "saved-" + id, agent_account_id: account,
});
function row(...tabs: PaneTabConfig[]): WorkspaceConfig {
  return {
    id: "saved", name: "Workspace", grid_template_id: "1x1", created_at: 12,
    panes: [{ pane_id: "pane", agent_id: "shell", label: null, tabs }],
  };
}

describe("restoring a layout from a backup", () => {
  let rows: WorkspaceConfig[];
  let peers: WorkspaceConfig[];
  let closed: boolean;
  let offer: LayoutBackupSummary | null;
  let disconnect: () => void;
  const prepare = vi.fn(prepareResumeSessions);
  const publish = vi.fn(async () => true);
  const records = vi.fn(async (_id: string, _launch: boolean) => "ok");

  function connect() {
    disconnect = connectLayoutRecovery({
      current: () => buildWindowFragment().workspaces,
      ready: () => !closed,
      prepare,
      add: configs => adoptWorkspaceConfigs(configs, true),
      publish,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __resetToastStoreForTests();
    localStorage.removeItem("mycmux.layoutAnswer.v1");
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    offer = summary;
    closed = false;
    rows = fixture().slice(0, 7);
    peers = [];
    records.mockReset().mockResolvedValue("ok");
    invoke.mockImplementation(async (command, args) => {
      if (command === "resume_sessions") return {
        rows: args.targets.map(({ agentSessionId }: ResumeTarget) => ({ agentSessionId, state: "midway", at: 10 })),
        pending: [],
      };
      if (command === "list_layout_backups") return { startup: offer, backups: [offer ?? summary] };
      if (command === "read_layout_backup") return structuredClone(rows);
      if (command === "check_layout_conversation") return records(args.conversationId, args.beforeLaunch);
      if (command === "get_window_fragments") return [{ window_label: "peer", workspaces: peers }];
      if (command === "get_available_memory_mib") return 900;
      if (command === "layout_restore_turn") return true;
      if (command === "list_running_session_ids") return [];
      if (command === "get_session_status_snapshot") return { server_epoch: "test", seq: 1, sessions: [] };
      if (command === "get_session_attachment_contexts") return args.sessionIds.map((session_id: string) => ({
        backend_epoch: "boot", transfer_id: null, transfer_token: null, session_id,
        window_label: "main", window_incarnation: "doc", attachment_epoch: 1, nonce: "value", existing_only: false,
      }));
      if (command === "create_session") return args.attachmentContext;
    });
    connect();
  });

  afterEach(() => {
    disconnect();
    useResumeStore.setState({ panel: null });
    vi.useRealTimers();
    __resetToastStoreForTests();
    delete window.__MYCMUX_AGENT_WIRE_BOOT__;
    delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  });

  const listed = () => invoke.mock.calls.filter(([cmd, args]) => cmd === "resume_sessions" && !args.prepare);
  const displayedIds = () => useResumeStore.getState().panel?.rows.map(item => item.agentSessionId);

  it("waits for the layout decision and does not open the resume list for a disposed listener", async () => {
    adoptWorkspaceConfigs([row(tab("kept"))], true);
    const pending = openResumeAfterLayout(true, () => !closed);
    await vi.waitFor(() => expect(message()).toContain("24 個"));
    expect(displayedIds()).toBeUndefined();
    expect(listed()).toHaveLength(0);
    closed = true;
    disconnect();
    await pending;
    expect(listed()).toHaveLength(0);
  });

  it("prepares the missing conversations before adding tabs and lists them once after publication", async () => {
    rows = [row(tab("restored"))];
    adoptWorkspaceConfigs([row(tab("kept"))], true);
    let prepared!: () => void;
    let published!: () => void;
    prepare.mockImplementationOnce(async configs => {
      await prepareResumeSessions(configs);
      await new Promise<void>(resolve => { prepared = resolve; });
    });
    publish.mockImplementationOnce(() => new Promise<boolean>(resolve => { published = () => resolve(true); }));
    const pending = openResumeAfterLayout(true, () => !closed);
    await vi.waitFor(() => expect(message()).toContain("24 個"));
    const toast = useToastStore.getState().toasts[0];
    toast.actions![0].run();
    useToastStore.getState().dismissToast(toast.id);
    await vi.waitFor(() => expect(prepared).toBeDefined());
    expect(invoke).toHaveBeenCalledWith("resume_sessions", {
      prepare: true, targets: [expect.objectContaining({ agentSessionId: "saved-restored" })],
    });
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
    prepared();
    await vi.waitFor(() => expect(published).toBeDefined());
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(2);
    expect(listed()).toHaveLength(0);
    expect(displayedIds()).toBeUndefined();
    published();
    await pending;
    expect(listed()).toHaveLength(1);
    expect(displayedIds()).toEqual(["saved-kept", "saved-restored"]);
  });

  it("waits through a missing backup, a recheck and a failed restore before listing sessions once", async () => {
    rows = [row(tab("restored"))];
    adoptWorkspaceConfigs([row(tab("kept"))], true);
    invoke.mockResolvedValueOnce({ startup: null, startupUnavailable: summary.id, backups: [] });
    const pending = openResumeAfterLayout(true, () => !closed);
    async function choose(label: string) {
      await vi.waitFor(() => expect(useToastStore.getState().toasts[0]?.actions?.[0].label).toBe(label));
      expect(listed()).toHaveLength(0);
      const toast = useToastStore.getState().toasts[0];
      toast.actions![0].run();
      useToastStore.getState().dismissToast(toast.id);
    }
    await choose("もう一度確認");
    invoke.mockRejectedValueOnce(new Error("Layout backup not found"));
    await choose("戻す");
    await choose("もう一度試す");
    await pending;
    expect(publish).toHaveBeenCalledOnce();
    expect(listed()).toHaveLength(1);
    expect(displayedIds()).toEqual(["saved-kept", "saved-restored"]);
    expect(invoke).toHaveBeenCalledWith("answer_layout_offer", { id: summary.id });
  });

  it.each(["decline", "dismiss"])("lists only tabs still open after the layout decision (%s)", async action => {
    adoptWorkspaceConfigs([row(tab("old"))], true);
    const pending = openResumeAfterLayout(true, () => !closed);
    await vi.waitFor(() => expect(message()).toContain("24 個"));
    useWorkspaceListStore.setState({ workspaces: [] });
    adoptWorkspaceConfigs([row(tab("kept"))], true);
    const toast = useToastStore.getState().toasts[0];
    if (action === "decline") toast.actions![1].run();
    else useToastStore.getState().dismissToast(toast.id);
    await pending;
    expect(prepare).not.toHaveBeenCalled();
    expect(listed()).toHaveLength(1);
    expect(displayedIds()).toEqual(["saved-kept"]);
  });

  it.each(["restore", "decline"])("ignores a login tab opened during the layout offer (%s)", async action => {
    rows = [row(tab("restored"))];
    adoptWorkspaceConfigs([row(tab("kept"))], true);
    const pending = openResumeAfterLayout(true, () => !closed);
    await vi.waitFor(() => expect(message()).toContain("24 個"));
    const ws = useWorkspaceListStore.getState().workspaces[0];
    useWorkspaceLayoutStore.getState().addTabToPaneWithOptions(ws.id, ws.panes[0].id, {
      agentId: "shell", label: "Login", ephemeral: true, activate: true,
    });
    const pane = useWorkspaceListStore.getState().workspaces[0].panes[0];
    expect(pane.tabs.some(t => t.ephemeral && t.id === pane.activeTabId)).toBe(true);
    expect(listed()).toHaveLength(0);
    useToastStore.getState().toasts[0].actions![action === "restore" ? 0 : 1].run();
    await pending;
    expect(listed()).toHaveLength(1);
    expect(displayedIds()).toEqual(action === "restore" ? ["saved-kept", "saved-restored"] : ["saved-kept"]);
  });

  it("opens the resume list immediately when there is no layout to offer", async () => {
    offer = null;
    adoptWorkspaceConfigs([row(tab("kept"))], true);
    await openResumeAfterLayout(true, () => !closed);
    expect(listed()).toHaveLength(1);
    expect(displayedIds()).toEqual(["saved-kept"]);
  });

  it("offers exactly the missing AI tabs, remembers a refusal and leaves settings usable", async () => {
    await offerLayoutRecovery();
    await offerLayoutRecovery();
    expect(message()).toBe("前回のタブ 24 個が開いていません");
    const toast = useToastStore.getState().toasts[0];
    expect(toast.persistent).toBe(true);
    expect(toast.actions?.map(action => action.label)).toEqual(["戻す", "戻さない"]);
    disconnect();
    connect();
    await offerLayoutRecovery();
    expect(message()).toContain("24 個");
    useToastStore.getState().toasts[0].actions![1].run();
    disconnect();
    connect();
    await offerLayoutRecovery();
    expect(message()).toBe("");
    expect(records).not.toHaveBeenCalled();
    await restoreLayoutBackup(summary);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("keeps a combined offer unanswered when a backup disappears after the notice, then retries", async () => {
    offer = { ...summary, id: "10-20.11-21", tabCount: 6 };
    rows = [row(tab("a"), tab("b"), tab("c")), { ...row(tab("d"), tab("e"), tab("f")), id: "other" }];
    await offerLayoutRecovery();
    const toast = useToastStore.getState().toasts[0];
    invoke.mockRejectedValueOnce(new Error("Layout backup not found"));
    toast.actions![0].run();
    useToastStore.getState().dismissToast(toast.id);
    await vi.waitFor(() => expect(message()).toContain("配置を戻せませんでした"));
    expect(message()).not.toContain("設定");
    expect(localStorage.getItem("mycmux.layoutAnswer.v1")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("answer_layout_offer", expect.anything());
    expect(publish).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(0);
    const retry = useToastStore.getState().toasts[0];
    expect(retry.persistent).toBe(true);
    expect(retry.actions?.map(action => action.label)).toEqual(["もう一度試す", "戻さない"]);
    retry.actions![0].run();
    useToastStore.getState().dismissToast(retry.id);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("answer_layout_offer", { id: offer!.id }));
    expect(localStorage.getItem("mycmux.layoutAnswer.v1")).toBe(offer.id);
    expect(publish).toHaveBeenCalledOnce();
    expect(useWorkspaceListStore.getState().workspaces.map(ws => ws.panes[0].tabs.length)).toEqual([3, 3]);
    expect(message()).toBe("");
  });

  it("can recheck a missing startup backup without adding or dismissing part of the offer", async () => {
    invoke.mockResolvedValueOnce({ startup: null, startupUnavailable: summary.id, backups: [] });
    await offerLayoutRecovery();
    expect(message()).toContain("配置を戻せませんでした");
    expect(message()).not.toContain("設定");
    const retry = useToastStore.getState().toasts[0];
    expect(retry.actions?.[0].label).toBe("もう一度確認");
    retry.actions![0].run();
    useToastStore.getState().dismissToast(retry.id);
    await vi.waitFor(() => expect(message()).toBe("前回のタブ 24 個が開いていません"));
    expect(localStorage.getItem("mycmux.layoutAnswer.v1")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("answer_layout_offer", expect.anything());
    expect(publish).not.toHaveBeenCalled();
  });

  it("retries a cached refusal only for the same native offer", async () => {
    await offerLayoutRecovery();
    invoke.mockRejectedValueOnce(new Error("write interrupted"));
    useToastStore.getState().toasts[0].actions![1].run();
    expect(invoke).toHaveBeenCalledWith("answer_layout_offer", { id: summary.id });
    expect(localStorage.getItem("mycmux.layoutAnswer.v1")).toBe(summary.id);
    disconnect();
    connect();
    invoke.mockClear().mockResolvedValueOnce({ startup: null, startupUnavailable: summary.id, backups: [] });
    await offerLayoutRecovery();
    expect(invoke).toHaveBeenCalledWith("answer_layout_offer", { id: summary.id });
    expect(message()).toBe("");
    offer = { ...summary, id: "11-21" };
    await offerLayoutRecovery();
    expect(message()).toContain("24 個");
    expect(invoke).not.toHaveBeenCalledWith("answer_layout_offer", { id: offer.id });
  });

  it("stays quiet without a qualifying close, then warns about Gemini before the choice", async () => {
    offer = null;
    await offerLayoutRecovery();
    expect(message()).toBe("");
    offer = { ...summary, tabCount: 5, hasGemini: true };
    await offerLayoutRecovery();
    expect(message()).toContain("前回のタブ 5 個");
    expect(message()).toContain("Gemini の会話は自動では再開しません");
    expect(records).not.toHaveBeenCalled();
  });

  it("keeps the other window and its selection and appends the seven missing workspaces without a launch", async () => {
    vi.useFakeTimers();
    const other = fixture()[7];
    adoptWorkspaceConfigs([other], true);
    useWorkspaceListStore.setState({ activeWorkspaceId: other.id });
    peers = [other];
    await Promise.all([restoreLayoutBackup(summary, true), restoreLayoutBackup(summary, true)]);
    const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
    expect(activeWorkspaceId).toBe(other.id);
    expect(workspaces).toHaveLength(8);
    expect(workspaces.find(ws => ws.id === other.id)?.panes.flatMap(p => p.tabs)).toHaveLength(3);
    const added = workspaces.filter(ws => ws.id !== other.id);
    expect(added.map(ws => ws.name)).toEqual(rows.map(ws => ws.name));
    const restoredTabs = added.flatMap(ws => ws.panes.flatMap(pane => pane.tabs));
    expect(restoredTabs.filter(tab => tab.type !== "launcher")).toHaveLength(24);
    expect(restoredTabs.filter(tab => tab.type === "launcher")).toHaveLength(5);
    expect(added[0].splitColumns).toEqual(rows[0].split_columns!.map(col => col.map(i => added[0].panes[i].id)));
    expect(added[0].panes[0].tabs[0]).toMatchObject({ id: "tab-1", agentSessionId: "conversation-1" });
    expect(added[0].panes[0].tabs[0].sessionId).not.toBe("pty-1");
    expect(publish).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "create_session")).toBe(false);
    expect(records.mock.calls.every(([, launch]) => !launch)).toBe(true);
    await offerLayoutRecovery();
    expect(message()).toBe("");
  });

  it("keeps a Web-only column and saved launcher alongside the five conversations", async () => {
    rows = [{
      ...row(...Array.from({ length: 5 }, (_, i) => tab("left-" + i)),
        { tab_id: "menu", type: "launcher", agent_id: "shell-starter" }),
      split_columns: [[0], [1]], column_widths: [60, 40],
    }];
    rows[0].panes.push({
      ...row({ tab_id: "web", type: "web", agent_id: "web", preset_id: "sample" }).panes[0], pane_id: "right",
    });
    await restoreLayoutBackup({ ...summary, tabCount: 5 }, true);
    const [restored] = useWorkspaceListStore.getState().workspaces;
    expect(restored.panes).toHaveLength(2);
    expect(restored.splitColumns).toEqual(restored.panes.map(pane => [pane.id]));
    expect(restored.panes[0].tabs.map(t => t.id)).toEqual(["left-0", "left-1", "left-2", "left-3", "left-4", "menu"]);
    expect(restored.panes[1].tabs).toMatchObject([{ type: "web", presetId: "sample" }]);
  });

  it("drops an empty pane, reindexes the split and leaves the original tabs and saved frame untouched", () => {
    const saved = { ...row(tab("a")), detached: true, window_group: { label: "other" },
      window_frame: { x: 0, y: 0, width: 800, height: 500 },
      split_columns: [[1], [2, 0]], column_widths: [40, 60], column_divider_pins: [true] };
    saved.panes.push({ ...row(tab("b")).panes[0], pane_id: "b" }, { ...row(tab("c")).panes[0], pane_id: "c" });
    const other = row({ ...tab("b"), tab_id: "peer" });
    const { configs } = prepareRecoveredLayout([saved], [other]);
    expect(configs[0]).toMatchObject({ name: "Workspace (戻した分)", detached: false, window_group: null, window_frame: null });
    expect(configs[0].id).not.toBe(saved.id);
    expect(configs[0].panes[0].pane_id).not.toBe("pane");
    adoptWorkspaceConfigs(configs, true);
    const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
    const [a, c] = workspaces[0].panes;
    expect(workspaces[0].splitColumns).toEqual([[c.id, a.id]]);
    expect(activeWorkspaceId).toBeNull();
    expect(saved.panes).toHaveLength(3);
    expect(saved.window_group.label).toBe("other");
    expect(prepareRecoveredLayout([saved], [...configs, other]).configs).toEqual([]);
    const legacy = { ...saved, split_columns: null, split_rows: [[1, 2], [0]] };
    adoptWorkspaceConfigs(prepareRecoveredLayout([legacy], [other]).configs, true);
    const second = useWorkspaceListStore.getState().workspaces[1];
    expect(second.splitColumns).toEqual(second.panes.map(pane => [pane.id]));
  });

  it("keeps separate account identities on insertion and the next save, including the four resume services", async () => {
    const tabs = [tab("a", "claude"), tab("b", "claude-codex"), tab("c"), tab("d", "grok"),
      { ...tab("e", "codex", "two"), agent_session_id: "saved-c" }];
    rows = [row(...tabs)];
    await restoreLayoutBackup(summary);
    const restored = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs;
    expect(restored.map(t => [t.agentKind, t.agentAccountId, t.agentSessionId]))
      .toEqual(tabs.map(t => [t.agent_kind, t.agent_account_id, t.agent_session_id]));
    expect(dedupeAgentSessionsInConfigs(rows, null, null, null).conflicts).toHaveLength(0);
    expect(invoke).toHaveBeenCalledWith("check_layout_conversation", expect.objectContaining({
      kind: "codex", conversationId: "saved-c", accountId: "two", sessionId: "pty-e", beforeLaunch: false,
    }));
    const peer = row({ ...tab("c"), tab_id: "another" });
    const remaining = prepareRecoveredLayout(rows, [peer]).configs[0].panes[0].tabs!;
    expect(remaining.map(t => t.tab_id)).toEqual(["a", "b", "d", "e"]);
  });

  it("never adds an unrelated conversation after an unavailable or ambiguous match", async () => {
    rows = [row(tab("a"), tab("b"), tab("c"), tab("d"))];
    records.mockResolvedValueOnce("not_found").mockResolvedValueOnce("ambiguous").mockResolvedValueOnce("account_missing");
    await restoreLayoutBackup(summary);
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.map(tab => tab.id)).toEqual(["d"]);
    expect(rows[0].panes[0].tabs![0].agent_session_id).toBe("saved-a");
    expect(message()).toContain("見つかりません");
    expect(message()).toContain("複数");
    expect(message()).toContain("アカウント");
  });

  it("checks peer tabs again after the record search and yields to the window already restoring", async () => {
    rows = [row(tab("a"))];
    records.mockImplementationOnce(async () => {
      peers = [row({ ...tab("a"), tab_id: "different-tab" })];
      return "ok";
    });
    await restoreLayoutBackup(summary);
    expect(publish).not.toHaveBeenCalled();
    peers = [];
    invoke.mockResolvedValueOnce(structuredClone(rows)).mockResolvedValueOnce("ok").mockResolvedValueOnce(false);
    await restoreLayoutBackup(summary);
    expect(publish).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces).toEqual([]);
  });

  it("publishes the new places before moving a closed trial conversation and never creates a second copy", async () => {
    window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
    window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "document";
    rows = [row()];
    const backup = {
      ...summary, trialTabs: [{ workspaceId: "saved", paneId: "pane", tabId: "trial", order: "8" }],
    };
    offer = backup;
    await restoreLayoutBackup(backup);
    const [workspace] = useWorkspaceListStore.getState().workspaces;
    const place = { workspaceId: workspace.id, paneId: workspace.panes[0].id };
    expect(workspace.panes[0].tabs.map(t => t.type)).toEqual(["launcher"]);
    expect(invoke).toHaveBeenCalledWith("agent_wire_status", { request: expect.objectContaining({
      action: "restoreLayoutTabs", backup: summary.id,
      moves: [{ tab: "trial", order: "8", source: { workspaceId: "saved", paneId: "pane" }, place }],
    }) });
    const index = invoke.mock.calls.findIndex(([cmd]) => cmd === "agent_wire_status");
    expect(publish.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[index]);
    expect(trial.select).toHaveBeenCalledWith(place, "trial");
    offer = null;
    await restoreLayoutBackup(backup);
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
    expect(trial.select).toHaveBeenCalledTimes(1);
    delete window.__MYCMUX_AGENT_WIRE_BOOT__;
    await restoreLayoutBackup(backup);
    expect(trial.select).toHaveBeenCalledTimes(1);
  });

  it("starts only the opened split one session at a time and blocks only the leftover owner", async () => {
    vi.useFakeTimers();
    peers = [{ ...row(...Array.from({ length: 40 }, (_, i) => tab("peer-" + i))), id: "peer" }];
    rows = [{
      ...row(), split_columns: [[0], [1], [2]],
      panes: [tab("a", "claude"), tab("b", "claude"), tab("c", "grok")].map((item, i) => ({
        ...row(item).panes[0], pane_id: "part-" + i,
      })),
    }, { ...row(tab("d"), tab("e")), id: "elsewhere" }];
    records.mockImplementation(async (id, launch) => {
      if (id === "saved-a" && launch) return "running";
      if (id === "saved-c") return "new_grok";
      return "ok";
    });
    await restoreLayoutBackup(summary);
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBeNull();
    const [first, other] = useWorkspaceListStore.getState().workspaces;
    useWorkspaceListStore.getState().setActiveWorkspace(first.id);
    const start = (index: number) => {
      const { sessionId, agentKind, agentSessionId } = first.panes[index].tabs[0];
      return createSession(sessionId, agentKind!, ["--resume", agentSessionId!], 80, 24, vi.fn(), undefined,
        { MYCMUX_RESUME: agentKind!, MYCMUX_SESSION_ID: agentSessionId! }, false, {
          backgroundOnly: true, attachment: { current: () => true, context: Promise.resolve({
            backend_epoch: "boot", transfer_id: null, transfer_token: null, session_id: sessionId,
            window_label: "main", window_incarnation: "doc", attachment_epoch: 1, nonce: "value", existing_only: false,
          }) },
        });
    };
    const starts = () => invoke.mock.calls.filter(([cmd]) => cmd === "create_session").map(([, args]) => args);
    const blocked = expect(start(0)).rejects.toMatchObject({ name: "SessionClosedError" });
    const firstStart = start(1);
    const secondStart = start(2);
    await vi.advanceTimersByTimeAsync(0);
    await blocked;
    await firstStart;
    expect(message()).toContain("タブの外で動いているプロセス");
    expect(starts()).toHaveLength(1);
    expect(starts()[0].args).toEqual(["--resume", "saved-b"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(starts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await secondStart;
    expect(starts()).toHaveLength(2);
    expect(starts()[1].args).toEqual(["--session-id", expect.any(String)]);
    expect(starts()[1].args).not.toContain("saved-c");
    expect(starts()[1].env?.MYCMUX_RESUME).toBeUndefined();
    expect(starts().some(args => args.sessionId === other.panes[0].sessionId)).toBe(false);
    expect(records).not.toHaveBeenCalledWith("saved-d", true);
    expect(records).not.toHaveBeenCalledWith("saved-e", true);
  });

  it("settles quit during the launch gap and resumes every pending hidden tab after cancel", async () => {
    vi.useFakeTimers();
    rows = [row(tab("front"), tab("second"), tab("third"), tab("fourth"))];
    rows[0].panes[0].active_tab_id = "front";
    await restoreLayoutBackup(summary, true);
    const [first] = useWorkspaceListStore.getState().workspaces;
    const started = () => invoke.mock.calls.filter(([cmd]) => cmd === "create_session")
      .map(([, args]) => args.env.MYCMUX_SESSION_ID);
    await vi.advanceTimersByTimeAsync(10_000);
    useWorkspaceListStore.getState().setActiveWorkspace(first.id);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(started()).toEqual(["saved-second"]);

    const settled = vi.fn();
    void stopNewLayoutOperations().then(settled);
    try {
      await vi.advanceTimersByTimeAsync(899);
      expect(settled).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1101);
      expect(started()).toEqual(["saved-second"]);
      expect(records).not.toHaveBeenCalledWith("saved-third", true);
    } finally {
      resumeLayoutAfterQuitCancel();
    }
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(started()).toEqual(["saved-second", "saved-third"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(started()).toHaveLength(2);

    // Once a tab reaches its ownership check the real launch must still be drained.
    let allowStart!: () => void;
    records.mockImplementationOnce(() => new Promise<string>(resolve => { allowStart = () => resolve("ok"); }));
    await vi.advanceTimersByTimeAsync(1);
    expect(records).toHaveBeenCalledWith("saved-fourth", true);
    const drained = vi.fn();
    void stopNewLayoutOperations().then(drained);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(drained).not.toHaveBeenCalled();
      allowStart();
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
      expect(drained).toHaveBeenCalledOnce();
    } finally {
      resumeLayoutAfterQuitCancel();
    }
    expect(started()).toEqual(["saved-second", "saved-third", "saved-fourth"]);
    expect(message()).toBe("");
  });

  it("queues both hidden conversations on first opening a three-tab pane without selecting them", async () => {
    vi.useFakeTimers();
    rows = [row(tab("front"), tab("second"), tab("third")), { ...row(tab("x"), tab("y")), id: "other" }];
    rows[0].panes[0].active_tab_id = "front";
    await restoreLayoutBackup(summary, true);
    const [first, other] = useWorkspaceListStore.getState().workspaces;
    const starts = () => invoke.mock.calls.filter(([cmd]) => cmd === "create_session").map(([, args]) => args);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(starts()).toEqual([]);
    useWorkspaceListStore.getState().setActiveWorkspace(first.id);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(starts()).toMatchObject([{ backgroundOnly: true, env: { MYCMUX_SESSION_ID: "saved-second" } }]);
    await vi.advanceTimersByTimeAsync(999);
    expect(starts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts().map(s => s.env.MYCMUX_SESSION_ID)).toEqual(["saved-second", "saved-third"]);
    expect(useWorkspaceListStore.getState().getWorkspace(first.id)!.panes[0].activeTabId).toBe("front");
    expect(records).not.toHaveBeenCalledWith("saved-y", true);
    useWorkspaceListStore.setState({ activeWorkspaceId: null });
    useWorkspaceListStore.getState().setActiveWorkspace(first.id);
    await vi.advanceTimersByTimeAsync(3000);
    expect(starts()).toHaveLength(2);
    expect(starts().every(s => s.sessionId !== other.panes[0].tabs[1].sessionId)).toBe(true);
  });

  it("keeps the original check on the moved tab through transfer and a second recovery from backup", async () => {
    adoptWorkspaceConfigs([{ ...row(tab("ordinary")), created_at: 90 }], true);
    rows = [row({ ...tab("moved", "grok"), turn_marks: [{ label: "sent", at: 15, lines_from_bottom: 1 }] },
      { tab_id: "menu", type: "launcher", agent_id: "shell-starter" })];
    await restoreLayoutBackup(summary);
    const [target, source] = useWorkspaceListStore.getState().workspaces;
    useWorkspaceLayoutStore.getState().moveTabToPane(
      source.id, source.panes[0].id, "moved", target.id, target.panes[0].id,
    );
    await Promise.resolve();
    const transferred = buildWindowFragment("transfer").workspaces.find(ws => ws.id === target.id)!;
    const moved = transferred.panes[0].tabs!.find(t => t.tab_id === "moved")!;
    const check = { tabId: "moved", sessionId: "pty-moved", conversationId: "saved-moved",
      kind: "grok", accountId: "one", createdAt: 12, hasTurns: true };
    expect(moved.pending_layout_check).toEqual(check);
    expect(transferred.panes[0].tabs!.find(t => t.tab_id === "ordinary")).not.toHaveProperty("pending_layout_check");
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    await Promise.resolve();
    adoptWorkspaceConfigs([structuredClone(transferred)], true);
    expect(isLayoutLaunchPending(moved.session_id!)).toBe(true);

    rows = buildWindowFragment().workspaces;
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    invoke.mockClear();
    await restoreLayoutBackup(summary);
    expect(invoke).toHaveBeenCalledWith("check_layout_conversation", { ...check, beforeLaunch: false });
    const restored = buildWindowFragment().workspaces[0].panes[0].tabs!.find(t => t.tab_id === "moved")!;
    expect(restored.session_id).not.toBe(moved.session_id);
    expect(restored.pending_layout_check).toEqual(check);
  });

  it("drops a stale check when a PTY returns unmarked or with a different tab, account or conversation", async () => {
    rows = [row(tab("original"))];
    await restoreLayoutBackup(summary);
    const transfer = buildWindowFragment("transfer").workspaces[0].panes[0].tabs![0];
    const session = transfer.session_id!;
    expect(transfer.pending_layout_check).toBeDefined();
    for (const change of [{ pending_layout_check: undefined }, { tab_id: "different" },
      { agent_account_id: "two" }, { agent_session_id: "other" }]) {
      useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
      adoptWorkspaceConfigs([row(transfer)], true);
      expect(isLayoutLaunchPending(session)).toBe(true);
      useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
      adoptWorkspaceConfigs([row({ ...transfer, ...change })], true);
      expect(isLayoutLaunchPending(session)).toBe(false);
      expect(buildWindowFragment().workspaces[0].panes[0].tabs![0]).not.toHaveProperty("pending_layout_check");
    }
  });

  it("keeps the check when a move out of the window is cancelled, but not once the tab started elsewhere", async () => {
    // Past the gap that earlier launches left behind.
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(60_000);
    rows = [row(tab("waiting"), { tab_id: "shell", agent_id: "shell" })];
    await restoreLayoutBackup(summary);
    const [source] = useWorkspaceListStore.getState().workspaces;
    const { sessionId } = source.panes[0].tabs[0];
    const saved = () => buildWindowFragment("transfer").workspaces[0];
    const check = saved().panes[0].tabs![0].pending_layout_check;
    expect(check).toBeDefined();
    async function leave() {
      useWorkspaceListStore.getState()._replaceWorkspaces([]);
      await Promise.resolve();
      expect(isLayoutLaunchPending(sessionId)).toBe(false);
    }
    await leave();
    useWorkspaceListStore.getState()._replaceWorkspaces(restoreTearoutGroup([], source, [source.panes[0].id], 0));
    expect(saved().panes[0].tabs![0].pending_layout_check).toEqual(check);
    records.mockResolvedValue("running");
    await expect(createSession(sessionId, "codex", [], 80, 24, vi.fn())).rejects.toMatchObject({ name: "SessionClosedError" });
    expect(records).toHaveBeenLastCalledWith("saved-waiting", true);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "create_session")).toBe(false);

    const started = saved();
    delete started.panes[0].tabs![0].pending_layout_check;
    await leave();
    adoptWorkspaceConfigs([started], true);
    expect(isLayoutLaunchPending(sessionId)).toBe(false);
    expect(saved().panes[0].tabs![0]).not.toHaveProperty("pending_layout_check");
  });

  it("does not bind the old check to a closed tab reopened with the same tab id", async () => {
    rows = [row({ ...tab("closed"), session_id: null })];
    await restoreLayoutBackup(summary);
    expect(buildWindowFragment().workspaces[0].panes[0].tabs![0].pending_layout_check?.sessionId).toBeNull();
    const [ws] = useWorkspaceListStore.getState().workspaces;
    const [old] = ws.panes[0].tabs;
    expect(isLayoutLaunchPending(old.sessionId)).toBe(true);
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    const reopened = useWorkspaceLayoutStore.getState().restoreClosedTab({
      workspaceId: ws.id, paneId: ws.panes[0].id, tabId: old.id, made: { panes: new Set() },
    }, { agentId: old.agentId, agentKind: old.agentKind, agentSessionId: old.agentSessionId, agentAccountId: old.agentAccountId });
    expect(reopened.tabId).toBe(old.id);
    expect(reopened.sessionId).not.toBe(old.sessionId);
    expect(isLayoutLaunchPending(reopened.sessionId)).toBe(false);
    expect(buildWindowFragment().workspaces[0].panes[0].tabs![0]).not.toHaveProperty("pending_layout_check");
  });

  it("rechecks the original PTY after quitting before first launch and forgets it only after success", async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(60_000);
    adoptWorkspaceConfigs([row(tab("ordinary"))], true);
    rows = [row(tab("waiting"), { tab_id: "shell", agent_id: "shell" })];
    await restoreLayoutBackup(summary);
    const [ordinary, recovered] = useWorkspaceListStore.getState().workspaces;
    const original = recovered.panes[0].tabs[0].sessionId;
    expect(original).not.toBe("pty-waiting");
    const save = () => serializePersistentWorkspaceSet({
      sourceWorkspaces: useWorkspaceListStore.getState().workspaces, preferredSelection: {},
    }).configs;
    async function restart() {
      const saved: WorkspaceConfig[] = JSON.parse(JSON.stringify(save()));
      useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
      // Drop the old webview's queue so the test cannot pass on a surviving closure.
      await killSession(original);
      await vi.advanceTimersByTimeAsync(0);
      expect(isLayoutLaunchPending(original)).toBe(false);
      restoreWorkspaceConfigs(dedupeAgentSessionsInConfigs(saved, null, null, null).configs);
    }
    const start = (session: string) => createSession(session, "codex", [], 80, 24, vi.fn(),
      undefined, undefined, false, { backgroundOnly: true });

    await restart();
    expect(records).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "create_session")).toBe(false);
    records.mockResolvedValue("running");
    await expect(start(original)).rejects.toMatchObject({ name: "SessionClosedError" });
    expect(invoke).toHaveBeenCalledWith("check_layout_conversation", {
      kind: "codex", conversationId: "saved-waiting", accountId: "one", sessionId: "pty-waiting",
      tabId: "waiting", createdAt: 12, hasTurns: false, beforeLaunch: true,
    });
    expect(message()).toContain("タブの外で動いているプロセス");
    await start(ordinary.panes[0].tabs[0].sessionId);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "create_session").map(([, args]) => args.sessionId))
      .toEqual([ordinary.panes[0].tabs[0].sessionId]);
    expect(save()[1].panes[0].tabs![1]).not.toHaveProperty("pending_layout_check");
    // A close can be cancelled after stopping sessions while the tab stays open.
    await killSession(original);
    expect(isLayoutLaunchPending(original)).toBe(true);

    await restart();
    records.mockResolvedValue("ok");
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command !== "create_session") return backend(command, args);
      expect(save()[1].panes[0].tabs![0].pending_layout_check?.sessionId).toBe("pty-waiting");
      throw new Error("spawn failed");
    });
    await expect(start(original)).rejects.toThrow("spawn failed");
    invoke.mockImplementation(backend);
    expect(save()[1].panes[0].tabs![0].pending_layout_check?.sessionId).toBe("pty-waiting");
    const dirty = vi.fn();
    const stop = subscribePersistedPaneMetadata(dirty);
    try {
      await start(original);
      expect(dirty).toHaveBeenCalled();
    } finally {
      stop();
    }
    expect(records.mock.calls).toEqual([
      ["saved-waiting", false], ["saved-waiting", true], ["saved-waiting", true], ["saved-waiting", true],
    ]);
    expect(save()[1].panes[0].tabs![0]).not.toHaveProperty("pending_layout_check");
    await restart();
    expect(isLayoutLaunchPending(original)).toBe(false);
  });

  // Last, because it leaves the clock of the launch gap far ahead.
  it("starts no hidden conversation when a rearrangement shows its workspace, only when someone opens it", async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(600_000);
    rows = [row(tab("front"), tab("behind")), { ...row(tab("x")), id: "other" }];
    rows[0].panes[0].active_tab_id = "front";
    await restoreLayoutBackup(summary, true);
    const [first, other] = useWorkspaceListStore.getState().workspaces;
    const starts = () => invoke.mock.calls.filter(([cmd]) => cmd === "create_session").map(([, args]) => args.env.MYCMUX_SESSION_ID);
    const token = tryBeginGroupingOperation("undo")!;
    useWorkspaceListStore.setState({ activeWorkspaceId: first.id });
    endGroupingOperation(token);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(starts()).toEqual([]);

    useWorkspaceListStore.getState().setActiveWorkspace(other.id);
    useWorkspaceListStore.getState().setActiveWorkspace(first.id);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(starts()).toEqual(["saved-behind"]);
  });
});
