// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DormancyRecordReceipt, PtyMetadataSnapshot, SessionAttentionKind } from "../../src/lib/ipc";
import { sampleSeat } from "../helpers/sampleSeat";
import type { SeatKind } from "../../src/lib/seat";
import type { Workspace } from "../../src/types";
import { PEER_COMMAND_TIMEOUT_MS, type PeerSocketCommandRequest } from "../../src/lib/socketCommandWindows";

const mocks = vi.hoisted(() => ({ memory: vi.fn(), work: vi.fn(), fragments: vi.fn(), metadata: vi.fn(), scrollback: vi.fn(),
  windows: vi.fn(), request: vi.fn(), listen: vi.fn(), label: "main", prepare: vi.fn(),
  save: vi.fn(), kill: vi.fn(), lines: vi.fn(), evict: vi.fn(), live: new Map(),
  emit: vi.fn(), heard: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock("../../src/lib/socketCommandWindows", async (original) => ({
  ...await original<typeof import("../../src/lib/socketCommandWindows")>(),
  requestPeerSocketCommand: mocks.request, listenForPeerSocketCommandEvent: mocks.listen,
}));
vi.mock("../../src/lib/windowContext", async (original) => ({
  ...await original<typeof import("../../src/lib/windowContext")>(), windowLabel: () => mocks.label,
}));
vi.mock("../../src/lib/liveWindows", () => ({ liveWindowLabels: mocks.windows }));
vi.mock("@tauri-apps/api/event", async (original) => ({ ...await original<typeof import("@tauri-apps/api/event")>(), emit: mocks.emit,
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => { mocks.heard.set(name, handler); return () => {}; } }));
vi.mock("../../src/lib/ipc", async (original) => ({ ...await original<typeof import("../../src/lib/ipc")>(),
  getAgentDormancyWork: mocks.work, getAvailableMemoryMiB: mocks.memory, getWindowFragments: mocks.fragments, getPtyMetadataSnapshot: mocks.metadata,
  getSessionScrollback: mocks.scrollback, saveAgentDormancyRecord: mocks.save, killSession: mocks.kill }));
vi.mock("../../src/lib/livebrief", async (original) => ({
  ...await original<typeof import("../../src/lib/livebrief")>(), preparePaneMessage: mocks.prepare,
}));
vi.mock("../../src/components/terminal/headlessBuffer", () => ({ getHeadlessBufferLines: mocks.lines }));
vi.mock("../../src/components/terminal/terminalCache", async (original) => ({ ...await original<typeof import("../../src/components/terminal/terminalCache")>(), liveTerms: mocks.live, evictTerminalCache: mocks.evict }));
vi.mock("../../src/lib/agentDormancy", async (original) => ({ ...await original<typeof import("../../src/lib/agentDormancy")>(),
  fingerprintDormancySemanticState: async (lines: string[]) => lines.join("\n") }));
import { PEER_DRAFT_EVENT, useAgentDormancy } from "../../src/hooks/useAgentDormancy";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore, isAttentionUnseen } from "../../src/stores/sessionAttentionStore";
import { useAgentDormancyStore } from "../../src/stores/agentDormancyStore";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useSavepointDragStore } from "../../src/stores/savepointDragStore";
import { useComposerStore } from "../../src/stores/composerStore";
import {
  DEFAULT_DORMANCY_PRESSURE_SETTINGS, markSessionFrontendActivity, clearSessionFrontendActivity,
  sessionDormant,
} from "../../src/lib/agentDormancy";
import { AutomationTab } from "../../src/components/settings/tabs/AutomationTab";
import { finishedRecord, startFinishedChildWatch } from "../../src/lib/finishedChildWatch";
import { mountDetachedDashboardHost } from "../../src/lib/dashboardHost";
import { beginTearoutOperation, endTearoutOperation } from "../../src/lib/tearout/operation";
import { useToastStore, __resetToastStoreForTests } from "../../src/stores/toastStore";

const SID = "11111111-1111-4111-8111-111111111111";
const START = 100_000_000;
const receipt: DormancyRecordReceipt = { ptySessionId: "pty", agentKind: "claude", agentSessionId: SID, ptyGeneration: 7, savedAt: START, bytes: 200 };
const snapshot: PtyMetadataSnapshot = { pty: { session_id: "pty", cwd: "example", process_status: "idle",
  process_status_at: START - 1000, process_name: "claude", agent_active: true, agent_kind: "claude", agent_session_id: SID } };
function workspaces(): Workspace[] {
  return ["visible", "background"].map((id) => {
    const tab = id === "background" ? { id: "tab", sessionId: "pty", agentId: "claude", agentKind: "claude" as const, agentSessionId: SID }
      : { id: "shell-tab", sessionId: "shell", agentId: "shell" };
    return { id, name: id, gridTemplateId: "1x1", status: "running", createdAt: 1,
      panes: [{ id: `${id}-pane`, agentId: tab.agentId, sessionId: tab.sessionId, tabs: [tab], activeTabId: tab.id }] };
  });
}
let host: HTMLDivElement;
let root: Root;
let revision: number;
const originalSettings = useSettingsStore.getState();
// The status as the backend sends it: the seat, and the older fields answered from it.
function seatOf(kind: SeatKind, extra: Record<string, unknown> = {}) {
  return { ...sampleSeat(kind, { since: START, unread: kind === "ended" }), ...extra };
}
function statusSeat(kind: SessionAttentionKind, working: boolean, since = START) {
  if (working) return sampleSeat("working");
  if (kind === "approval" || kind === "input") return sampleSeat("needs_answer", {
    ask: { kind, since, blocking: true, count: 1 }, work: { count: null, shown: null, kinds: [] },
  });
  if (kind === "done") return sampleSeat("ended", { unread: true, turn_ended_at: since });
  return sampleSeat(kind === "rate_limited" ? "limit" : kind === "error" ? "error" : "idle");
}
function attention(kind: SessionAttentionKind, working = false, seat?: unknown) {
  revision++;
  useSessionAttentionStore.getState().applyChanged({ v: 2, kind: "event", event: "status.changed", server_epoch: "server", seq: revision,
    session_id: "pty", session_revision: revision, status: { session_epoch: 7, lifecycle: "alive", seat: seat ?? statusSeat(kind, working),
      ui_state: working ? "working" : kind === "done" ? "done" : kind === "none" ? "idle" : "waiting",
      attention: { kind, attention_id: kind === "none" ? null : `${kind}-id`, detail: null, state_since: START } } });
}
function Harness() { useAgentDormancy(true); return null; }
async function start(timeOnly = false) {
  if (timeOnly) useSettingsStore.setState({ dormancyPressureSettings: { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS, enabled: false } });
  await act(async () => { root.render(<Harness />); await vi.advanceTimersByTimeAsync(0); });
}
async function advance(minutes: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(minutes * 60_000); });
}
async function approve() {
  await act(async () => { useAgentDormancyStore.getState().approve("pty"); await vi.advanceTimersByTimeAsync(0); });
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(START); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); vi.resetAllMocks(); mocks.live.clear(); revision = 0;
  mocks.windows.mockResolvedValue(["main"]);
  mocks.label = "main";
  mocks.listen.mockResolvedValue(() => {});
  mocks.request.mockResolvedValue([]);
  mocks.work.mockResolvedValue("clear"); mocks.memory.mockResolvedValue(1500); mocks.fragments.mockResolvedValue([]);
  mocks.metadata.mockResolvedValue(snapshot); mocks.scrollback.mockResolvedValue({ data: "stable", startOffset: 0, endOffset: 10 });
  mocks.lines.mockResolvedValue(["Saved reply", "❯ "]); mocks.save.mockResolvedValue(receipt); mocks.kill.mockResolvedValue(undefined);
  mocks.emit.mockResolvedValue(undefined); mocks.heard.clear();
  useWorkspaceListStore.setState({ workspaces: workspaces(), activeWorkspaceId: "visible" });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useSessionAttentionStore.getState().resetForTests(); useAskQuestionStore.getState().resetForTests();
  useAgentDormancyStore.setState({ sampled: false, proposals: [], approvals: {} }); useSavepointDragStore.setState({ item: null });
  useSettingsStore.setState({ dormancyPressureMode: null,
    dormancyPressureSettings: { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS }, dormancyAllowUnreadCompletion: true });
  attention("none");
  clearSessionFrontendActivity("pty"); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); useSettingsStore.setState(originalSettings);
  clearSessionFrontendActivity("pty"); vi.useRealTimers(); vi.unstubAllGlobals();
});

describe("dormancy sweep approval and final checks", () => {
  it("stops a candidate without confirmation after choosing automatic dormancy", async () => {
    await act(async () => { root.render(<><Harness /><AutomationTab /></>); });
    const select = async (label: string) => {
      // The idle row above offers "しない" too, so look inside the memory row's own buttons.
      const buttons = host.querySelectorAll('[aria-label="メモリ不足のとき"] button');
      const button = Array.from(buttons).find(item => item.textContent === label) as HTMLButtonElement;
      await act(async () => button.click());
      expect(button.getAttribute("aria-pressed")).toBe("true");
    };
    await select("しない");
    await advance(20);
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
    await select("知らせる");
    await advance(20);
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ sessionId: "pty" }]);
    expect(mocks.kill).not.toHaveBeenCalled();
    await select("自動で止める");
    await advance(20);
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
  });
  it("passes each snapshot request time through all five dormancy observations", async () => {
    const fetched: { value: { data: string; startOffset: number; endOffset: number }; requestedAt: number }[] = [];
    mocks.scrollback.mockImplementation(async () => {
      const requestedAt = Date.now();
      const value = { data: "stable", startOffset: 0, endOffset: 10 };
      fetched.push({ value, requestedAt });
      vi.setSystemTime(requestedAt + 20);
      return value;
    });
    await start(true); await advance(50);
    const before = fetched.length;
    await advance(10);
    expect(mocks.kill).toHaveBeenCalledWith("pty");
    expect(fetched.length - before).toBe(5);
    expect(mocks.lines).toHaveBeenCalledTimes(fetched.length);
    for (const [i, call] of mocks.lines.mock.calls.entries()) {
      expect(call[1]).toBe(fetched[i].value);
      expect(call[3]).toBe(fetched[i].requestedAt);
    }
  });
  it("shows detached leader proposals without a dashboard action", async () => {
    useSettingsStore.setState({ notificationsEnabled: true, toastSystemEnabled: true });
    __resetToastStoreForTests();
    const notify = vi.spyOn(useToastStore.getState(), "pushToast");
    const release = mountDetachedDashboardHost();
    try {
      await start(); await advance(70);
      expect(useAgentDormancyStore.getState().proposals).toHaveLength(1);
      const toast = notify.mock.calls.find(([message]) => message.includes("休止候補"));
      expect(toast).toBeDefined();
      expect(toast?.[2]).toBeUndefined(); expect(toast?.[3]).toBeUndefined();
    } finally { release(); notify.mockRestore(); __resetToastStoreForTests(); }
  });
  it("only proposes under pressure, even after the normal sixty-minute timeout", async () => {
    await start(); await advance(70);
    expect(useAgentDormancyStore.getState().proposals).toEqual([expect.objectContaining({ sessionId: "pty", stage: "pressure", label: expect.any(String) })]);
    expect(mocks.kill).not.toHaveBeenCalled();
    await approve(); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("an unavailable memory sample keeps the original time-only timeout", async () => {
    mocks.memory.mockRejectedValue(new Error("unavailable")); await start(); await advance(50);
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(0); expect(mocks.kill).not.toHaveBeenCalled();
    await advance(10); expect(mocks.kill).toHaveBeenCalledWith("pty");
    // What a sleeping tab is doing is the backend's to say.
    expect(usePaneMetadataStore.getState().metadata.pty).toEqual(expect.not.objectContaining({ agentStatus: expect.anything() }));
    expect(usePaneMetadataStore.getState().metadata.pty?.processIsShell).toBe(true);
  });
  it.each(["approval", "input", "error", "rate_limited"] as const)("strong pressure protects %s", async (kind) => {
    mocks.memory.mockResolvedValue(512); attention(kind); await start(); await advance(70);
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(0); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("keeps an idle seat eligible for dormancy after a failed first question read", async () => {
    useAskQuestionStore.getState().clearScreen("pty", "read_failure");
    await start(); await advance(70);
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ sessionId: "pty" }]);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("canonical work protects an apparently idle process", async () => {
    attention("none", true); await start(); await advance(70); expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(0);
  });
  it.each(["permission", "output", "conversation", "frontend input"])("invalidates approval when %s changes", async (change) => {
    await start(); await advance(20);
    if (change === "permission") attention("approval");
    if (change === "output") mocks.lines.mockResolvedValue(["New output", "❯ "]);
    if (change === "conversation") mocks.metadata.mockResolvedValue({ pty: { ...snapshot.pty, agent_session_id: "other" } });
    if (change === "frontend input") markSessionFrontendActivity("pty");
    await approve(); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("keeps an approval when the sweep cannot read the process list", async () => {
    await start(); await advance(20);
    mocks.metadata.mockRejectedValueOnce(new Error("unavailable"));
    await approve();
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().approvals.pty).toBeDefined();
    await advance(10);
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it("a permission request arriving during the very last output read prevents termination", async () => {
    await start(true); await advance(50);
    let reads = 0;
    mocks.scrollback.mockImplementation(async () => {
      if (++reads === 5) attention("approval");
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    await advance(10); expect(reads).toBe(5); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("changing the visible workspace during the last read prevents termination", async () => {
    await start(true); await advance(50);
    let reads = 0;
    mocks.scrollback.mockImplementation(async () => {
      if (++reads === 5) useWorkspaceListStore.setState({ activeWorkspaceId: "background" });
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    await advance(10); expect(mocks.kill).not.toHaveBeenCalled();
  });
});

describe("completed process save ordering", () => {
  it("waits for the durable record, persists unread attention, then stops the process", async () => {
    attention("done"); let completeSave!: (value: DormancyRecordReceipt) => void;
    mocks.save.mockReturnValue(new Promise((resolve) => { completeSave = resolve; }));
    mocks.kill.mockImplementation(async () => {
      const state = useSessionAttentionStore.getState();
      expect(state.dormantCompletionsBySession.pty.receipt).toEqual(receipt);
      expect(isAttentionUnseen("tab", state.attentionBySession.pty, state.seenAttentionByTab)).toBe(true);
    });
    await start(true); await advance(60);
    expect(mocks.save).toHaveBeenCalledWith("pty", "claude", SID); expect(mocks.kill).not.toHaveBeenCalled();
    await act(async () => { completeSave(receipt); await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.kill).toHaveBeenCalledOnce();
    expect(useSessionAttentionStore.getState().seenAttentionByTab.has("tab")).toBe(false);
  });
  it("a failed transcript save keeps the process and its unread completion", async () => {
    attention("done"); mocks.save.mockRejectedValue(new Error("disk unavailable")); await start(true); await advance(60);
    expect(mocks.kill).not.toHaveBeenCalled();
    const state = useSessionAttentionStore.getState();
    expect(isAttentionUnseen("tab", state.attentionBySession.pty, state.seenAttentionByTab)).toBe(true);
  });
  it("a mismatched or empty receipt never authorizes termination", async () => {
    attention("done"); mocks.save.mockResolvedValue({ ...receipt, agentSessionId: "other", bytes: 0 });
    await start(true); await advance(60); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("a failed unread-notification write keeps the process after the transcript is saved", async () => {
    attention("done"); await start(true); await advance(50);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await advance(10); expect(mocks.save).toHaveBeenCalledOnce(); expect(mocks.kill).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
  it("a permission request appearing while the record is saved stays protected", async () => {
    attention("done"); mocks.save.mockImplementation(async () => { attention("approval"); return receipt; });
    await start(true); await advance(60); expect(mocks.kill).not.toHaveBeenCalled();
    expect(useSessionAttentionStore.getState().attentionBySession.pty.kind).toBe("approval");
  });
  it("the unread-completion opt-out prevents both saving and termination", async () => {
    useSettingsStore.setState({ dormancyAllowUnreadCompletion: false }); attention("done");
    await start(true); await advance(70); expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled();
  });
});

describe("what the backend says about the conversation itself", () => {
  it.each(["limit", "error", "cut"] as const)("keeps a %s conversation that arrives as a finished reply", async (kind) => {
    attention("done", false, seatOf(kind));
    await start(); await advance(90);
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
  });
  it.each([
    ["work is left", "done", seatOf("ended", { work: { count: 1 } })],
    ["the work left is not known", "done", seatOf("ended", { work: { count: null } })],
    ["it cannot be read", "none", seatOf("unknown")],
    ["a question the reply did not wait for is open", "done", seatOf("needs_answer", { ask: { kind: "input", since: START, blocking: false } })],
    ["it is going to continue by itself", "done", seatOf("ended", { scheduled: true })],
  ] as const)("keeps a conversation when %s", async (_why, kind, seat) => {
    attention(kind, false, seat);
    await start(true); await advance(90);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("stops a finished conversation with nothing left, after saving the unread reply", async () => {
    attention("done", false, seatOf("ended", { unread: true }));
    await start(true); await advance(60);
    expect(mocks.save).toHaveBeenCalled(); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
});

it("storage_r2 reports low disk space in the dormancy toast and keeps unread work", async () => {
  __resetToastStoreForTests();
  try {
    attention("done");
    mocks.save.mockRejectedValue("控えの保存先に十分な空き容量がないため、休止を見送りました。保存後に 3 GiB 以上の空きが必要です。");
    await start(true); await advance(60);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain("空きが少ないため、休止を見送りました。");
    const state = useSessionAttentionStore.getState();
    expect(isAttentionUnseen("tab", state.attentionBySession.pty, state.seenAttentionByTab)).toBe(true);
  } finally { __resetToastStoreForTests(); }
});

describe("conversations that handed work to other tabs", () => {
  const CHILD = "child-pty";
  const childTab = { id: "child", sessionId: CHILD, agentId: "codex", delegatedByTabId: "tab", delegatedByAgentSessionId: SID };
  const childProcess = { session_id: CHILD, cwd: "example", process_status: "idle" as const, process_status_at: START - 1000,
    process_name: "codex", agent_active: true, agent_kind: "codex", agent_session_id: "child-conversation" };
  function child(kind: SessionAttentionKind, working = false, since = Date.now(), seat?: unknown) {
    revision++;
    useSessionAttentionStore.getState().applyChanged({ v: 2, kind: "event", event: "status.changed", server_epoch: "server", seq: revision,
      session_id: CHILD, session_revision: revision, status: { session_epoch: 1, lifecycle: "alive", seat: seat ?? statusSeat(kind, working, since),
        ui_state: working ? "working" : kind === "done" ? "done" : kind === "none" ? "idle" : "waiting",
        attention: { kind, attention_id: kind === "none" ? null : `${kind}-${revision}`, detail: null, state_since: since } } });
  }
  function withLocalChild() {
    const all = workspaces();
    all[0].panes.push({ id: "child-pane", agentId: "codex", sessionId: CHILD, tabs: [childTab], activeTabId: "child" });
    useWorkspaceListStore.setState({ workspaces: all, activeWorkspaceId: "visible" });
  }
  beforeEach(() => { mocks.metadata.mockResolvedValue({ ...snapshot, [CHILD]: childProcess }); });

  it("counts from the last child reply even if the entire turn fell between sweeps", async () => {
    withLocalChild(); child("done");
    await start(true); await advance(51);
    child("none", true);
    await advance(4); child("done");
    await advance(55);
    expect(mocks.kill).not.toHaveBeenCalled();
    await advance(10);
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it("revokes approval when the child finishes another turn during the final read", async () => {
    withLocalChild(); child("done");
    await start(); await advance(20);
    let reads = 0;
    mocks.scrollback.mockImplementation(async () => {
      if (++reads === 5) child("done");
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    await approve();
    expect(reads).toBe(5);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("keeps the parent while its child works, however long, then counts the idle time again", async () => {
    withLocalChild(); child("none", true);
    await start(true); await advance(7 * 60);
    expect(mocks.kill).not.toHaveBeenCalled();
    child("none"); await advance(60);
    expect(mocks.kill).not.toHaveBeenCalled();
    await advance(10); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it.each(["input", "approval"] as const)("waits six hours for a child that asks for %s", async (kind) => {
    withLocalChild(); child(kind);
    await start(true); await advance(6 * 60 - 10);
    expect(mocks.kill).not.toHaveBeenCalled();
    await advance(90); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it.each(["since", "turn_ended_at"] as const)("waits six hours from the later %s for an ended child's command, then restarts the parent's timer", async (later) => {
    withLocalChild();
    const earlier = START - 2 * 60 * 60_000;
    child("done", false, START, seatOf("ended", {
      since: later === "since" ? START : earlier,
      turn_ended_at: later === "turn_ended_at" ? START : earlier,
      work: { count: 1, shown: 0, kinds: [{ kind: "command", count: 1 }] },
    }));
    await start(true); await advance(6 * 60 - 10);
    expect(mocks.scrollback).not.toHaveBeenCalledWith("pty");
    await advance(10);
    expect(mocks.scrollback).toHaveBeenCalledWith("pty");
    await advance(50);
    expect(mocks.kill).not.toHaveBeenCalled();
    await advance(10);
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it("sees a child in another window", async () => {
    mocks.fragments.mockResolvedValue([{ window_label: "w1", workspaces: [{ id: "remote", name: "remote", grid_template_id: "1x1",
      panes: [{ agent_id: "codex", tabs: [{ tab_id: "child", session_id: CHILD, agent_id: "codex", pty_alive: true,
        delegated_by_tab_id: "tab", delegated_by_agent_session_id: SID }] }] }] }]);
    child("none", true);
    await start(true); await advance(90);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("waits six hours for a child whose open question arrives as a finished reply", async () => {
    withLocalChild();
    child("done", false, START, seatOf("needs_answer", { ask: { kind: "input", since: Date.now(), blocking: false } }));
    await start(true); await advance(6 * 60 - 10);
    expect(mocks.kill).not.toHaveBeenCalled();
    await advance(90); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it.each([
    ["cannot be read", seatOf("unknown")],
    ["keeps running behind its question", seatOf("needs_answer", { turn_active: true, ask: { kind: "input", since: START, blocking: false } })],
    ["has only background work left", seatOf("background", { work: { count: 1 } })],
    ["has a running workflow", seatOf("ended", { work: { count: 1, shown: 1, kinds: [{ kind: "workflow", count: 1 }] } })],
    ["has no time for its remaining command", seatOf("ended", { since: null, work: { count: 1, shown: 0, kinds: [{ kind: "command", count: 1 }] } })],
    ["is going to continue by itself", seatOf("ended", { scheduled: true })],
  ] as const)("waits, however long, for a child that %s", async (_why, seat) => {
    withLocalChild(); child("none", false, START, seat);
    await start(true); await advance(7 * 60);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("lets the parent go once the backend says the child is finished", async () => {
    withLocalChild(); child("done", false, START, seatOf("ended"));
    await start(true); await advance(60);
    expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("does not hold a tab for a child without a process", async () => {
    withLocalChild(); child("none", true);
    mocks.metadata.mockResolvedValue(snapshot);
    await start(true); await advance(60);
    expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("does not hold a tab for work another conversation in it asked for", async () => {
    const all = workspaces();
    const other = { ...childTab, delegatedByAgentSessionId: "22222222-2222-4222-8222-222222222222" };
    all[0].panes.push({ id: "child-pane", agentId: "codex", sessionId: CHILD, tabs: [other], activeTabId: "child" });
    useWorkspaceListStore.setState({ workspaces: all, activeWorkspaceId: "visible" });
    child("none", true);
    await start(true); await advance(60);
    expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("keeps the parent while only a grandchild works", async () => {
    const all = workspaces();
    const grandchild = { id: "grandchild", sessionId: "grandchild-pty", agentId: "codex", delegatedByTabId: "child" };
    all[0].panes.push({ id: "child-pane", agentId: "codex", sessionId: CHILD, tabs: [childTab, grandchild], activeTabId: "child" });
    useWorkspaceListStore.setState({ workspaces: all, activeWorkspaceId: "visible" });
    mocks.metadata.mockResolvedValue({ ...snapshot, [CHILD]: childProcess,
      "grandchild-pty": { ...childProcess, session_id: "grandchild-pty" } });
    child("none");
    revision++;
    useSessionAttentionStore.getState().applyChanged({ v: 2, kind: "event", event: "status.changed", server_epoch: "server", seq: revision,
      session_id: "grandchild-pty", session_revision: revision, status: { session_epoch: 1, lifecycle: "alive", seat: sampleSeat("working"), ui_state: "working",
        attention: { kind: "none", attention_id: null, detail: null, state_since: START } } });
    await start(true); await advance(90);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("stops nothing in a round that cannot read the list of children", async () => {
    await start(); await advance(20);
    mocks.fragments.mockRejectedValue(new Error("unreadable"));
    await approve(); await advance(60);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(1);
    mocks.fragments.mockResolvedValue([]);
    await advance(10); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("keeps the parent when its child starts working during the last read", async () => {
    withLocalChild(); child("none");
    await start(true); await advance(50);
    let reads = 0;
    mocks.scrollback.mockImplementation(async () => {
      if (++reads === 5) child("none", true);
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    await advance(10); expect(reads).toBe(5); expect(mocks.kill).not.toHaveBeenCalled();
  });
});

describe("text written while a conversation is being checked", () => {
  it("keeps the conversation and the text", async () => {
    await start(true); await advance(50);
    let reads = 0;
    mocks.scrollback.mockImplementation(async () => {
      if (++reads === 5) useComposerStore.getState().setDraft("pty", "half written");
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    await advance(10);
    expect(reads).toBe(5); expect(mocks.kill).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession.pty).toBe("half written");
    useComposerStore.getState().clearDraft("pty");
  });
});

describe("reply boxes of other windows", () => {
  const PEER = "other-window-pty";
  function Idle() { useAgentDormancy(false); return null; }
  afterEach(() => {
    const composer = useComposerStore.getState();
    composer.clearDraft(PEER); composer.clearDraft("pty"); composer.setDashboardImages(PEER, []);
  });
  it("tells them which tab was written to, never the text, also from a window that stops nothing", async () => {
    await act(async () => { root.render(<Idle />); await vi.advanceTimersByTimeAsync(0); });
    useComposerStore.getState().setDraft("pty", "own tab");
    expect(mocks.emit).not.toHaveBeenCalled();
    useComposerStore.getState().setDraft(PEER, "half written");
    useComposerStore.getState().setDashboardImages(PEER, [new File(["x"], "a.png")]);
    const change = [PEER_DRAFT_EVENT, { windowLabel: "main", sessionId: PEER, hasDraft: true }];
    expect(mocks.emit.mock.calls).toEqual([change, change]);
  });
  it("restarts the idle wait once the last window with a draft closes", async () => {
    await start(true);
    const draft = mocks.heard.get(PEER_DRAFT_EVENT)!;
    const update = (windowLabel: string, hasDraft: boolean) => draft({ payload: { sessionId: "pty", windowLabel, hasDraft } });
    try {
      mocks.windows.mockResolvedValue(["main", "first", "second"]);
      update("first", true); update("second", true); update("first", false);
      await advance(70);
      expect(mocks.kill).not.toHaveBeenCalled();
      mocks.windows.mockRejectedValue(new Error("unavailable"));
      await advance(70);
      expect(mocks.kill).not.toHaveBeenCalled();
      // A notification received during enumeration is newer than the returned list.
      mocks.windows.mockImplementationOnce(async () => {
        update("second", true);
        return ["main"];
      }).mockResolvedValue(["main"]);
      await advance(10);
      await advance(60);
      expect(mocks.kill).not.toHaveBeenCalled();
      await advance(10);
      expect(mocks.kill.mock.calls).toEqual([["pty"]]);
    } finally { update("first", false); update("second", false); }
  });
  it("keeps its tab when another window writes to it during the last read", async () => {
    await start(true); await advance(50);
    let reads = 0;
    mocks.scrollback.mockImplementation(async () => {
      if (++reads === 5) {
        vi.setSystemTime(Date.now() + 1);
        mocks.heard.get(PEER_DRAFT_EVENT)!({ payload: { sessionId: "pty" } });
      }
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    await advance(10);
    expect(reads).toBe(5); expect(mocks.kill).not.toHaveBeenCalled();
  });
});

describe("several conversations approved at once", () => {
  it("stops all of them, past a minute and after the pressure is gone", async () => {
    const ids = ["pty", "pty-2", "pty-3"];
    const all = workspaces();
    for (const id of ids.slice(1)) {
      const tab = { id: `tab-${id}`, sessionId: id, agentId: "claude", agentKind: "claude" as const, agentSessionId: SID };
      all[1].panes.push({ id: `pane-${id}`, agentId: "claude", sessionId: id, tabs: [tab], activeTabId: tab.id });
    }
    useWorkspaceListStore.setState({ workspaces: all, activeWorkspaceId: "visible" });
    mocks.metadata.mockResolvedValue(Object.fromEntries(ids.map((id) => [id, { ...snapshot.pty, session_id: id }])));
    useSessionAttentionStore.setState({ seatBySession: Object.fromEntries(ids.map(id => [id, sampleSeat("idle")])) });
    await start(); await advance(20);
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(3);
    mocks.scrollback.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ data: "stable", startOffset: 0, endOffset: 10 }), 30_000);
    }));
    mocks.memory.mockResolvedValue(8000);
    await act(async () => {
      for (const id of ids) useAgentDormancyStore.getState().approve(id);
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(9);
    expect(mocks.kill.mock.calls.map(([id]) => id).sort()).toEqual(ids);
    expect(useAgentDormancyStore.getState().approvals).toEqual({});
  });
});

describe("work left after a turn", () => {
  it.each(["subagent", "command", "monitor", "workflow"] as const)("keeps %s for a 90 minute wait", async (kind) => {
    attention("done", false, sampleSeat("ended", { unread: true, work: { count: 1, shown: 0, kinds: [{ kind, count: 1 }] } }));
    await start(); await advance(90);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
  });
  it("keeps a return scheduled twelve hours away", async () => {
    attention("done", false, sampleSeat("ended", { scheduled: true }));
    await start(true); await advance(11 * 60);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  function endedCodex() {
    const all = workspaces();
    all[1].panes[0].tabs[0].agentKind = "codex";
    useWorkspaceListStore.setState({ workspaces: all });
    mocks.metadata.mockResolvedValue({ pty: { ...snapshot.pty, agent_kind: "codex", process_name: "codex" } });
    attention("done", false, sampleSeat("ended", { unread: false, turn_ended_at: START }));
  }
  it("keeps a clipped Codex draft after a reload until the line is cleared", async () => {
    endedCodex();
    const rule = "─".repeat(18);
    mocks.lines.mockResolvedValue(["Saved reply", rule, "› Ask a follow-up", rule]);
    const guard = { sessionId: "pty", inputRevision: 8, lastEnterRevision: 7 };
    mocks.prepare.mockResolvedValue({ guard });
    await start(true); await advance(70);
    expect(mocks.kill).not.toHaveBeenCalled();
    mocks.prepare.mockResolvedValue({ guard: { ...guard, inputRevision: 9, clearedInputRevision: 9 } });
    await advance(70);
    expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("keeps a Codex background terminal and ages out a stale screen at six hours", async () => {
    endedCodex();
    mocks.lines.mockResolvedValue(["1 background terminal running · /ps to view", "› "]);
    await start(true); await advance(350);
    expect(mocks.kill).not.toHaveBeenCalled();
    await advance(10); expect(mocks.kill).toHaveBeenCalledWith("pty");
  });
  it("protects an ended Codex reply with zero tasks when only its last screen shows a running terminal", async () => {
    endedCodex();
    useSettingsStore.getState().setDormancyPressureMode("auto");
    await start(); await advance(10);
    let reads = 0;
    mocks.lines.mockImplementation(async () => ++reads === 5
      ? ["1 background terminal running · /ps to view", "› "]
      : ["Saved reply", "❯ "]);
    await advance(10);
    expect(reads).toBe(5);
    expect(mocks.work).toHaveBeenCalledTimes(2);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(sessionDormant("pty", SID)).toBe(false);
  });
  it("checks the record again before the final output read", async () => {
    mocks.work.mockResolvedValueOnce("clear").mockResolvedValue("held");
    await start(true); await advance(60);
    expect(mocks.work).toHaveBeenCalledTimes(2);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it.each(["unknown", "held", "changed"] as const)("reviews timed-out work and checks again before stopping (%s)", async (result) => {
    useSettingsStore.getState().setDormancyPressureMode("auto");
    const timeout = () => new Promise<never>(() => {});
    mocks.work.mockImplementation(timeout);
    await start(); await advance(21);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ sessionId: "pty", unknownWork: true }]);
    if (result === "held") mocks.work.mockImplementationOnce(timeout).mockResolvedValue("held");
    if (result === "changed") mocks.work.mockRejectedValue(new Error("Conversation identity changed"));
    await approve(); await advance(1);
    expect(mocks.kill.mock.calls).toEqual(result === "unknown" ? [["pty"]] : []);
  });
  it("honors a late hold even when another record check times out after approval", async () => {
    const timeout = () => new Promise<never>(() => {});
    mocks.work.mockImplementation(timeout);
    await start(); await advance(21);
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ unknownWork: true }]);
    mocks.work.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve("held"), 6000)));
    await approve(); await advance(1);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("does not offer a session whose identity changed during the record read", async () => {
    mocks.work.mockRejectedValue(new Error("Conversation identity changed"));
    await start(); await advance(30);
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it.each(["seat", "record", "count"] as const)("only stops unknown %s work by explicit approval", async (reason) => {
    useSettingsStore.getState().setDormancyPressureMode("auto");
    if (reason === "seat") attention("none", false, sampleSeat("unknown"));
    if (reason === "record") mocks.work.mockResolvedValue("unknown");
    if (reason === "count") attention("none", false, sampleSeat("idle", { work: { count: null, shown: null, kinds: [] } }));
    await start(); await advance(90);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ unknownWork: true }]);
    await approve();
    expect(mocks.kill).toHaveBeenCalledOnce();
  });
});

describe("automatic stops under pressure", () => {
  beforeEach(() => {
    useSettingsStore.getState().setDormancyPressureMode("auto");
    mocks.memory.mockResolvedValue(900);
  });
  function Peer() { useAgentDormancy(true, false); return null; }
  async function withPeer(peerWorkspaces: Workspace[]) {
    // Run both owners' real checks, switching only the window-local workspace store.
    mocks.request.mockImplementation(async (targetWindow: string, cmd: string, args: PeerSocketCommandRequest["args"],
      context: PeerSocketCommandRequest["context"]) => {
      expect(targetWindow).toBe("peer");
      const [accepts, run] = mocks.listen.mock.calls[0];
      const request = { requestId: String(mocks.request.mock.calls.length), targetWindow, replyWindow: "main",
        expiresAt: context.deadline, cmd, args, context };
      expect(accepts(request)).toBe(true);
      const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
      mocks.label = "peer";
      useWorkspaceListStore.setState({ workspaces: peerWorkspaces, activeWorkspaceId: peerWorkspaces[0].id });
      try { return await run(request); }
      finally {
        mocks.label = "main";
        useWorkspaceListStore.setState({ workspaces, activeWorkspaceId });
      }
    });
    await act(async () => { root.render(<><Peer /><Harness /></>); await vi.advanceTimersByTimeAsync(0); });
  }
  function group(live: number, local = 44, total = Math.max(live, local)) {
    const all = workspaces();
    const tabs = all[1].panes[0].tabs;
    for (let i = 1; i < total; i++) tabs.push({ ...tabs[0], id: "tab-" + i, sessionId: "p" + i, agentSessionId: "s" + i });
    const metadata: PtyMetadataSnapshot = {};
    const seats: Record<string, ReturnType<typeof sampleSeat>> = {};
    for (const [index, tab] of tabs.entries()) {
      metadata[tab.sessionId] = { ...snapshot.pty, session_id: tab.sessionId, agent_session_id: tab.agentSessionId, agent_active: index < live };
      seats[tab.sessionId] = sampleSeat("idle");
    }
    const peerWorkspaces = workspaces();
    peerWorkspaces[1].id = "peer";
    const peerTabs = tabs.splice(local);
    peerWorkspaces[1].panes[0].tabs = peerTabs;
    const remote = peerTabs.map(tab => ({
      tab_id: tab.id, session_id: tab.sessionId, agent_session_id: tab.agentSessionId, pty_alive: true,
    }));
    if (remote.length) {
      mocks.fragments.mockResolvedValue([{ window_label: "peer", workspaces: [{ id: "peer", panes: [{ tabs: remote }] }] }]);
    }
    useWorkspaceListStore.setState({ workspaces: all });
    useSessionAttentionStore.setState({ seatBySession: seats });
    mocks.metadata.mockImplementation(async () => ({ ...metadata }));
    mocks.kill.mockImplementation(async (id: string) => { delete metadata[id]; });
    return peerWorkspaces;
  }
  it("stops all idle tabs at sixty minutes in auto mode without memory pressure", async () => {
    group(3, 3);
    mocks.memory.mockResolvedValue(3072);
    await start();
    await advance(50);
    expect(mocks.kill).not.toHaveBeenCalled();
    mocks.memory.mockClear();
    await advance(10);
    expect(mocks.kill.mock.calls.map(([id]) => id).sort()).toEqual(["p1", "p2", "pty"]);
    expect(mocks.memory).toHaveBeenCalledOnce();
  });
  it("stops the longest idle of thirty live agents once when 900 MiB returns to 3 GiB", async () => {
    group(30);
    const notify = vi.spyOn(useToastStore.getState(), "pushToast");
    try {
      await start();
      markSessionFrontendActivity("pty", START + 60_000);
      mocks.memory.mockResolvedValueOnce(900).mockResolvedValue(3072);
      await advance(10);
      expect(mocks.kill.mock.calls).toEqual([["p1"]]);
      expect(useAgentDormancyStore.getState().sample).toEqual({ availableMemoryMiB: 3072, paneCount: 29, liveOnly: true });
      expect(notify.mock.calls.filter(([text]) => text.includes("開くと続きから使えます"))).toHaveLength(1);
    } finally { notify.mockRestore(); }
  });
  it.each([
    ["recovered", "unknown"], ["unavailable", "unknown"], ["failed", "unknown"], ["failed", "clear"],
  ] as const)("checks a later approval after automatic stops end (%s, work now %s)", async (measurement, currentWork) => {
    group(3, 3);
    mocks.live.set("p1", {}); mocks.live.set("p2", {});
    mocks.work.mockImplementation(async (id: string) => id === "pty" ? "unknown" : "clear");
    await start();
    markSessionFrontendActivity("pty", START + 60_000);
    await advance(10);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ sessionId: "pty", unknownWork: true }]);
    mocks.live.clear();
    mocks.work.mockImplementation(async (id: string) => id === "pty" ? currentWork : "clear");
    mocks.memory.mockResolvedValueOnce(900);
    if (measurement === "failed") mocks.memory.mockRejectedValue(new Error("unavailable"));
    else mocks.memory.mockResolvedValue(measurement === "recovered" ? 3072 : null);
    await approve();
    expect(mocks.kill.mock.calls).toEqual(currentWork === "unknown" ? [["p1"], ["pty"]] : [["p1"]]);
    expect(useAgentDormancyStore.getState()).toMatchObject({ proposals: [], approvals: {} });
  });
  it("measures both windows again after every stop, from 45 live agents to 39", async () => {
    group(45);
    mocks.memory.mockResolvedValue(3072);
    await start(); await advance(20);
    expect(mocks.kill).toHaveBeenCalledTimes(6);
    expect(mocks.memory).toHaveBeenCalledTimes(9);
    expect(useAgentDormancyStore.getState().sample.paneCount).toBe(39);
  });
  it("orders all 45 agents by idle time and stops each one in its owner window until 39 remain", async () => {
    const peers = group(45, 5);
    mocks.memory.mockResolvedValue(3072);
    const owners: string[] = [];
    const kill = mocks.kill.getMockImplementation()!;
    mocks.kill.mockImplementation(async (id: string) => {
      owners.push(mocks.label);
      await kill(id);
    });
    await withPeer(peers);
    markSessionFrontendActivity("pty", START + 60_000);
    markSessionFrontendActivity("p5", START + 2 * 60_000);
    try {
      await advance(20);
      expect(mocks.kill.mock.calls).toEqual([["p1"], ["p2"], ["p3"], ["p4"], ["p6"], ["p7"]]);
      expect(owners).toEqual(["main", "main", "main", "main", "peer", "peer"]);
      expect(mocks.memory).toHaveBeenCalledTimes(9);
      expect(useAgentDormancyStore.getState().sample.paneCount).toBe(39);
    } finally { clearSessionFrontendActivity("p5"); }
  });
  it.each(["auto", "notify", "off"] as const)("handles 900 MiB with five visible tabs here and forty in the other window (%s)", async (mode) => {
    useSettingsStore.getState().setDormancyPressureMode(mode);
    const [, peer] = group(30, 5, 45);
    const [, local] = useWorkspaceListStore.getState().workspaces;
    const [pane] = local.panes;
    local.panes = pane.tabs.map(tab => ({
      ...pane, id: tab.id, sessionId: tab.sessionId, activeTabId: tab.id, tabs: [tab],
    }));
    useWorkspaceListStore.setState({ workspaces: [local], activeWorkspaceId: local.id });
    peer.panes[0].activeTabId = "tab-44";
    peer.panes[0].sessionId = "p44";
    await withPeer([peer]);
    markSessionFrontendActivity("p5", START + 60_000);
    mocks.memory.mockResolvedValueOnce(900).mockResolvedValue(3072);
    try {
      await advance(10);
      const { proposals, sample } = useAgentDormancyStore.getState();
      expect(mocks.kill.mock.calls).toEqual(mode === "auto" ? [["p6"]] : []);
      expect(proposals.map(p => p.sessionId)).toEqual(mode === "notify"
        ? [...Array.from({ length: 24 }, (_, i) => "p" + (i + 6)), "p5"] : []);
      if (mode === "auto") expect(sample).toEqual({ availableMemoryMiB: 3072, paneCount: 29, liveOnly: true });
      if (mode === "off") expect(mocks.request).not.toHaveBeenCalled();
    } finally { clearSessionFrontendActivity("p5"); }
  });
  it("lists the older peer first and omits a peer that gets a draft during review", async () => {
    useSettingsStore.getState().setDormancyPressureMode("notify");
    await withPeer(group(3, 1));
    markSessionFrontendActivity("pty", START + 60_000);
    mocks.work.mockImplementation(async (id: string) => {
      if (id === "p2") useComposerStore.getState().setDraft(id, "unfinished");
      return "clear";
    });
    try {
      await advance(10);
      expect(useAgentDormancyStore.getState().proposals.map(p => p.sessionId)).toEqual(["p1", "pty"]);
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally { useComposerStore.getState().clearDraft("p2"); }
  });
  it("keeps all thirty idle agents among forty-five tabs waiting for approval by default", async () => {
    useSettingsStore.setState({ dormancyPressureMode: null });
    mocks.memory.mockResolvedValue(3072);
    group(30);
    await start();
    await advance(10);
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(0);
    await advance(10);
    expect(useAgentDormancyStore.getState().proposals).toHaveLength(30);
    expect(useAgentDormancyStore.getState().sample).toEqual({ availableMemoryMiB: 3072, paneCount: 45, liveOnly: false });
    await advance(40);
    expect(mocks.kill).not.toHaveBeenCalled();
    await approve();
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it("counts all tabs across both windows for notification thresholds", async () => {
    useSettingsStore.getState().setDormancyPressureMode("notify");
    mocks.memory.mockResolvedValue(3072);
    await withPeer(group(3, 1, 44));
    await advance(20);
    expect(useAgentDormancyStore.getState().proposals.map(p => p.sessionId)).toEqual(["pty", "p1", "p2"]);
    expect(useAgentDormancyStore.getState().sample.paneCount).toBe(45);
  });
  it("finishes a slow approved check and the next approval in the same window", async () => {
    useSettingsStore.getState().setDormancyPressureMode("notify");
    await withPeer(group(3, 1));
    await advance(10);
    const request = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(async (...args) => {
      if (args[1] === "dormancy.check" && args[2].sessionId === "p1" && args[2].check.approval) {
        mocks.scrollback.mockImplementationOnce(async () => {
          await new Promise<void>(resolve => setTimeout(resolve, 4_000));
          return { data: "stable", startOffset: 0, endOffset: 10 };
        });
      }
      return request(...args);
    });
    await act(async () => {
      // The first click starts a sweep. Both peer approvals enter the next one together.
      for (const id of ["pty", "p1", "p2"]) useAgentDormancyStore.getState().approve(id);
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(mocks.kill.mock.calls).toEqual([["pty"], ["p1"], ["p2"]]);
    expect(useAgentDormancyStore.getState().approvals).toEqual({});
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
  });
  it.each(["one check", "whole window", "observation"])("retains pending approvals and proposals after a timeout (%s)", async failure => {
    useSettingsStore.getState().setDormancyPressureMode("notify");
    await withPeer(group(3, 1));
    await advance(10);
    const request = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(async (...args) => {
      if (args[1] === "dormancy.check" && args[2].check.approval && args[2].sessionId === "p1") {
        return new Promise<never>(() => {});
      }
      if (args[1] === "dormancy.ping" && failure === "whole window") return new Promise<never>(() => {});
      if (args[1] === "dormancy.observe" && failure === "observation") return new Promise<never>(() => {});
      return request(...args);
    });
    await act(async () => {
      for (const id of ["pty", "p1", "p2"]) useAgentDormancyStore.getState().approve(id);
      await vi.advanceTimersByTimeAsync(PEER_COMMAND_TIMEOUT_MS);
    });
    const pending = failure === "one check" ? ["p1"] : ["p1", "p2"];
    const { proposals, approvals } = useAgentDormancyStore.getState();
    expect(proposals.map(p => p.sessionId)).toEqual(pending);
    expect(Object.keys(approvals)).toEqual(pending);
    expect(mocks.kill.mock.calls).toEqual(failure === "one check" ? [["pty"], ["p2"]] : [["pty"]]);
    mocks.request.mockImplementation(request);
    await advance(10);
    expect(mocks.kill.mock.calls.map(([id]) => id).sort()).toEqual(["p1", "p2", "pty"]);
    expect(useAgentDormancyStore.getState().approvals).toEqual({});
  });
  it("remeasures and tries the next tab of a responsive owner after one automatic check times out", async () => {
    await withPeer(group(3, 1));
    markSessionFrontendActivity("pty", START + 60_000);
    const request = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(async (...args) => {
      if (args[1] === "dormancy.check" && args[2].sessionId === "p1") return new Promise<never>(() => {});
      return request(...args);
    });
    mocks.memory.mockResolvedValueOnce(900).mockResolvedValueOnce(900).mockResolvedValue(3072);
    await advance(10);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(mocks.kill.mock.calls).toEqual([["p2"]]);
    expect(mocks.memory.mock.invocationCallOrder[2]).toBeLessThan(mocks.kill.mock.invocationCallOrder[0]);
  });
  it.each(["observe", "check", "lost reply", "closed"] as const)("skips a missing window once and continues within three seconds (%s)", async (failure) => {
    await withPeer(group(3, 1));
    markSessionFrontendActivity("pty", START + 60_000);
    const request = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(async (...args) => {
      if (args[1] === "dormancy.observe" && failure !== "observe") return request(...args);
      if (failure === "closed") throw new Error("window closed");
      if (failure === "lost reply") await request(...args);
      return new Promise<never>(() => {});
    });
    mocks.memory.mockResolvedValueOnce(900).mockResolvedValue(failure === "lost reply" ? 3072 : 900);
    await advance(10);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(mocks.request.mock.calls.filter(([, cmd]) => cmd === "dormancy.check")).toHaveLength(failure === "observe" ? 0 : 1);
    for (const [, , , context] of mocks.request.mock.calls) expect(context.deadline - context.receivedAt).toBe(3_000);
    expect(mocks.kill.mock.calls).toEqual(failure === "lost reply" ? [["p1"]] : [["pty"]]);
    if (failure === "lost reply") expect(useAgentDormancyStore.getState().sample.availableMemoryMiB).toBe(3072);
    if (failure === "check" || failure === "closed") {
      expect(mocks.memory.mock.invocationCallOrder[2]).toBeLessThan(mocks.kill.mock.invocationCallOrder[0]);
    }
  });
  it("cannot start a second stop while the first owner is still killing past its reply deadline", async () => {
    let held = false;
    let released!: () => void;
    const done = new Promise<void>(resolve => { released = resolve; });
    const locks = { request: vi.fn(async (_name, options, run) => {
      if (held && options.ifAvailable) return run(null);
      if (held) await done;
      held = true;
      try { return await run({}); } finally { held = false; released(); }
    }) };
    const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
    try {
      await withPeer(group(2, 1));
      markSessionFrontendActivity("pty", START + 60_000);
      let finish!: () => void;
      mocks.kill.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      await advance(10);
      // The test harness shares one store. Restore the leader's view while the owner is busy.
      mocks.label = "main";
      useWorkspaceListStore.setState({ workspaces: workspaces(), activeWorkspaceId: "visible" });
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(3_001); });
        expect(mocks.kill.mock.calls).toEqual([["p1"]]);
        expect(held).toBe(true);
      } finally {
        await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
      }
      expect(held).toBe(false);
      expect(mocks.kill.mock.calls).toEqual([["p1"], ["pty"]]);
      expect(mocks.memory.mock.invocationCallOrder[2]).toBeLessThan(mocks.kill.mock.invocationCallOrder[1]);
    } finally {
      if (previous) Object.defineProperty(navigator, "locks", previous);
      else Reflect.deleteProperty(navigator, "locks");
    }
  });
  it("does not ask a window with both a published and a pending workspace", async () => {
    const peers = group(2, 1);
    const published = await mocks.fragments();
    mocks.fragments.mockResolvedValue([...published, { window_label: "peer", pending: true, workspaces: [] }]);
    await withPeer(peers);
    await advance(10);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it.each(["tear-out", "expiry", "input"] as const)("honors %s in the owner during its final read", async (change) => {
    await withPeer(group(change === "tear-out" ? 3 : 2, 1));
    markSessionFrontendActivity("pty", START + 60_000);
    let reads = 0;
    mocks.scrollback.mockImplementation(async (id: string) => {
      if (id === "p1" && ++reads === 5) {
        if (change === "tear-out") beginTearoutOperation();
        if (change === "expiry") vi.setSystemTime(Date.now() + 3_000);
        if (change === "input") markSessionFrontendActivity("p1");
      }
      return { data: "stable", startOffset: 0, endOffset: 10 };
    });
    const request = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(async (...args) => {
      try { return await request(...args); } finally {
        if (change === "tear-out") endTearoutOperation();
        if (change === "input") clearSessionFrontendActivity("p1");
      }
    });
    await advance(10);
    expect(reads).toBe(5);
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it("stops an older peer before a local tab and rechecks memory before doing more", async () => {
    const peers = group(2, 1);
    await withPeer(peers);
    markSessionFrontendActivity("pty", START + 60_000);
    mocks.memory.mockResolvedValueOnce(900).mockResolvedValue(3072);
    await advance(10);
    expect(mocks.kill.mock.calls).toEqual([["p1"]]);
    expect(useAgentDormancyStore.getState().sample.paneCount).toBe(1);
  });
  it("offers a timed-out peer in notification mode and rechecks it on approval", async () => {
    useSettingsStore.getState().setDormancyPressureMode("notify");
    const peers = group(2, 1);
    mocks.work.mockImplementation(async (id: string) => id === "pty" ? "held" : new Promise<never>(() => {}));
    await withPeer(peers); await advance(11);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ sessionId: "p1", unknownWork: true }]);
    await act(async () => { useAgentDormancyStore.getState().approve("p1"); await vi.advanceTimersByTimeAsync(11_000); });
    expect(mocks.kill.mock.calls).toEqual([["p1"]]);
  });
  it.each([false, true])("only the owner may stop a reviewed peer, unless it became visible (%s)", async (show) => {
    const peers = group(2, 1);
    mocks.work.mockImplementation(async (id: string) => id === "pty" ? "held" : "unknown");
    await withPeer(peers); await advance(10);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toMatchObject([{ sessionId: "p1", unknownWork: true }]);
    if (show) peers[0].panes = peers[1].panes;
    await act(async () => { useAgentDormancyStore.getState().approve("p1"); await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.kill.mock.calls).toEqual(show ? [] : [["p1"]]);
  });
  it("waits for a valid memory reading in auto mode even when the normal timer is due", async () => {
    mocks.memory.mockRejectedValue(new Error("unavailable"));
    await start(); await advance(60);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
    mocks.memory.mockResolvedValue(3072);
    await advance(10);
    expect(mocks.kill.mock.calls).toEqual([["pty"]]);
  });
  it("does not continue if measurement fails after the first stop", async () => {
    group(30); await start();
    mocks.memory.mockResolvedValueOnce(900).mockResolvedValue(null);
    await advance(70); expect(mocks.kill).toHaveBeenCalledOnce();
  });
  it.each(["limit", "error", "cut", "needs_answer", "working", "background"] as const)("protects %s even after a reset", async (kind) => {
    attention("done", false, sampleSeat(kind, { limit_reset: kind === "limit" }));
    await start(); await advance(70);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useAgentDormancyStore.getState().proposals).toEqual([]);
  });
  it.each(["terminal", "composer", "image", "visible"] as const)("keeps %s input or visibility", async (where) => {
    const composer = useComposerStore.getState();
    try {
      if (where === "terminal") mocks.lines.mockResolvedValue(["❯ unfinished"]);
      if (where === "composer") composer.setDraft("pty", "unfinished");
      if (where === "image") composer.setDashboardImages("pty", [new File(["x"], "a.png")]);
      if (where === "visible") useWorkspaceListStore.setState({ activeWorkspaceId: "background" });
      await start(); await advance(70);
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally { composer.clearDraft("pty"); composer.setDashboardImages("pty", []); }
  });
  it("does not stop when the dormant marker cannot be saved", async () => {
    await start();
    const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      await advance(10);
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally { fail.mockRestore(); }
  });
  it("retries a failed stop without counting it as freed memory", async () => {
    mocks.kill.mockRejectedValueOnce(new Error("busy"));
    await start(); await advance(20);
    expect(mocks.kill).toHaveBeenCalledTimes(2);
    expect(mocks.memory).toHaveBeenCalledTimes(4);
  });
  it("protects a draft in a second window beyond the idle threshold", async () => {
    await start();
    const draft = mocks.heard.get(PEER_DRAFT_EVENT)!;
    draft({ payload: { sessionId: "pty", hasDraft: true } });
    try {
      await advance(70);
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally { draft({ payload: { sessionId: "pty", hasDraft: false } }); }
  });
  it.each([true, false])("records a finished conversation with unread=%s and saves an unread reply first", async (unread) => {
    const all = workspaces();
    Object.assign(all[1].panes[0].tabs[0], { delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-talk" });
    useWorkspaceListStore.setState({ workspaces: all });
    attention("done", false, sampleSeat("ended", { unread, turn_ended_at: START }));
    const stop = startFinishedChildWatch(async () => ["Saved reply", "❯ "]);
    try {
      await start(); await advance(1);
      expect(finishedRecord(SID)).toBe(START);
      const key = "mycmux.dormantFinished.v1:" + SID;
      const before = localStorage.getItem(key);
      await advance(9);
      expect(mocks.kill).toHaveBeenCalledOnce();
      expect(mocks.save).toHaveBeenCalledTimes(unread ? 1 : 0);
      if (unread) expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.kill.mock.invocationCallOrder[0]);
      expect(sessionDormant("pty", SID)).toBe(true);
      expect(localStorage.getItem(key)).toBe(before);
    } finally { stop(); }
  });
});
