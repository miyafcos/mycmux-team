// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cancelTrialClose, confirmTrialClose, prepareTrialClose, type AgentWireTabProjection, type TrialCloseScope,
} from "../../src/lib/agentWireProduct";
import { closeTrialConversation, editTrialDraft, loadTrialHistory, refreshTrialWindow, selectedTrialPaneTab, selectTrialTab, trialError, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import { isEditableTarget } from "../../src/lib/keybindings";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { useUiStore } from "../../src/stores/uiStore";
import { selectClosedTab } from "../../src/lib/trialClosedTab";
import { findTrialItems } from "../../src/lib/agentWireConversation";
import { projectTrialHistory } from "../../src/lib/trialHistory";
import { popClosedPane, pushClosedWorkspace, withClosedPaneOrder } from "../../src/stores/closedPaneStore";
import { acpStatus } from "./agentWireC3aS6Fixtures";
import { makeAppShellKeydown } from "./fixtures/appShellKeydown";
import type { Workspace } from "../../src/types";
import { confirm as appConfirm } from "../../src/lib/appConfirmation";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: native.invoke, isTauri: () => false }));

vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn(async () => true) }));

const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const tab: AgentWireTabProjection = {
  place, tabId: "trial-tab", allocation: "sample-allocation", activity: "stopped", hasHistory: true,
};
const ordinaryTabs = ["a", "b"].map(id => ({ id, sessionId: "session-" + id, agentId: "shell-starter", type: "terminal" as const }));
const workspace: Workspace = {
  id: place.workspaceId, name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
  panes: [{ id: place.paneId, sessionId: "session-a", agentId: "shell-starter", activeTabId: "a", tabs: ordinaryTabs }],
};

beforeEach(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  useTrialConversationStore.setState({ tabs: [tab], ready: true, entries: {}, selection: {}, closed: null });
});

afterEach(() => {
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  vi.clearAllTimers();
  vi.useRealTimers();
  native.invoke.mockReset();
});

it.each(["close button", "body editor"])("C2CR-002 closes the selected trial tab from its %s", surface => {
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useUiStore.setState({ activePaneId: "session-a" });
  selectTrialTab(place, tab.tabId);
  const closeNormal = vi.fn().mockResolvedValue({ status: "cancelled" });
  const closeTrialConversation = vi.fn();
  const owner = document.createElement("div");
  owner.dataset.dndWorkspaceId = place.workspaceId;
  owner.dataset.dndPaneId = place.paneId;
  const trigger = surface === "close button" ? document.createElement("button") : document.createElement("textarea");
  const wrapper = document.createElement("div");
  if (surface === "close button") wrapper.dataset.trialPaneTabs = "";
  else wrapper.dataset.trialConversation = tab.tabId;
  const handler = makeAppShellKeydown({
    current: { workspaces: [workspace], activeId: place.workspaceId, activePaneId: "session-a",
      dashboardOpen: false, isCrsmPaletteOpen: false, isKeybindingsOpen: false },
  }, useWorkspaceListStore, useUiStore, () => ["pane.close"], isEditableTarget, closeNormal,
  {}, vi.fn(), vi.fn(), vi.fn(), vi.fn(), { current: null }, { closeTrialConversation, selectedTrialPaneTab });
  wrapper.append(trigger);
  owner.append(wrapper);
  document.body.append(owner);
  window.addEventListener("keydown", handler);
  try {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect({ trial: closeTrialConversation.mock.calls, ordinary: closeNormal.mock.calls }).toEqual({ trial: [[tab]], ordinary: [] });
  } finally {
    window.removeEventListener("keydown", handler);
    owner.remove();
  }
});

it.each([
  { mode: "send", draft: "send-me", isComposing: false },
  { mode: "empty", draft: "", isComposing: false },
  { mode: "IME", draft: "input", isComposing: true },
])("keeps Enter in the trial composer when bound to close the tab ($mode)", async ({ draft, isComposing }) => {
  const ready = { ...tab, activity: "ready" as const };
  useTrialConversationStore.setState({ tabs: [ready] });
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useUiStore.setState({ activePaneId: "session-a" });
  selectTrialTab(place, tab.tabId);
  native.invoke.mockImplementation(async (command, { request }) => {
    if (request.action === "conversation") return acpStatus(tab.tabId, { draft });
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [ready] };
    if (command === "agent_wire_send") return { turnId: "one" };
    if (command === "agent_wire_close") throw new Error("unexpected close");
    return undefined;
  });
  const closeTrial = vi.fn(closeTrialConversation);
  const keys = useKeybindingStore.getState();
  const handler = makeAppShellKeydown({
    current: { dashboardOpen: false, isCrsmPaletteOpen: false, isKeybindingsOpen: false },
  }, useWorkspaceListStore, useUiStore, keys.getActionsForEvent, isEditableTarget, vi.fn(),
  {}, vi.fn(), vi.fn(), vi.fn(), vi.fn(), { current: null }, { closeTrialConversation: closeTrial, selectedTrialPaneTab });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  keys.setOverride("pane.close", "enter");
  window.addEventListener("keydown", handler);
  try {
    await act(async () => root.render(<TrialConversation tab={ready} />));
    const input = host.querySelector<HTMLTextAreaElement>(".trial-conversation__reply textarea")!;
    expect(input.value).toBe(draft);
    input.focus();
    const enter = new KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true, cancelable: true });
    expect(keys.getActionsForEvent(enter)).toEqual(["pane.close"]);
    await act(async () => { input.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(!isComposing);
    const calls = native.invoke.mock.calls.map(([command]) => command);
    expect(calls.filter(command => command === "agent_wire_send")).toHaveLength(draft && !isComposing ? 1 : 0);
    expect(calls).not.toContain("agent_wire_close");
    expect(closeTrial).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", handler);
    keys.clearOverride("pane.close");
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

const scopes: TrialCloseScope[] = [
  { kind: "place", place }, { kind: "workspace", workspaceId: place.workspaceId }, { kind: "window" },
];
it.each(scopes)("C2CR-003 writes the latest draft before reserving a $kind close", async scope => {
  vi.useFakeTimers();
  let persisted = "draft-control";
  let reserved = false;
  native.invoke.mockImplementation(async (command: string, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (request.action === "draft") {
      if (reserved) throw new Error("trial_lifecycle_busy");
      persisted = request.draft;
      return;
    }
    expect(command).toBe("agent_wire_close");
    reserved = request.action === "prepare";
    return { operation: "sample-close", phase: "confirm" };
  });
  editTrialDraft(tab.tabId, "draft-edited-before-group-close");
  const receipt = await prepareTrialClose(scope, [], false);
  try {
    expect(persisted).toBe("draft-edited-before-group-close");
    expect(useTrialConversationStore.getState().entries[tab.tabId]?.draftDirty).toBe(false);
  } finally {
    await cancelTrialClose(receipt.operation);
  }
});

it("C2CR-012 holds selection while a newer closed history head is being fetched", async () => {
  let finish!: (value: unknown) => void;
  const pendingHead = new Promise(resolve => { finish = resolve; });
  const oldHead = { tabId: tab.tabId, place, order: "1" };
  const newHead = { tabId: "newer-trial-tab", place, order: "3" };
  useTrialConversationStore.setState({ closed: oldHead });
  withClosedPaneOrder("2", () => pushClosedWorkspace(workspace, "session-a"));
  native.invoke.mockImplementation(async (_command, { request }) => request.action === "closedTab" ? pendingHead
    : { generation: "boot", revision: "1", tabs: [tab] });
  const refreshing = refreshTrialWindow();
  try {
    expect(selectClosedTab()).toBeNull();
  } finally {
    finish(newHead);
    await refreshing;
    expect(selectClosedTab()).toEqual({ kind: "trial", entry: newHead });
    while (popClosedPane()) { /* Stack entries belong to this test. */ }
  }
});

it("C2CR-013 preserves selected trial and its draft after one placement read fails", async () => {
  selectTrialTab(place, tab.tabId);
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { draft: "draft-control" } } });
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "closedTab") throw new Error("sample temporarily unavailable");
    return { generation: "boot", revision: "2", tabs: [tab] };
  });
  await refreshTrialWindow();
  expect(selectedTrialPaneTab(place)).toEqual(tab);
  expect(useTrialConversationStore.getState()).toMatchObject({
    ready: false, entries: { [tab.tabId]: { draft: "draft-control" } }, placementError: expect.any(String),
  });
});

it.each(["complete", "partial"] as const)("C2FR-006 reobserves a confirmed close that later becomes %s", async outcome => {
  vi.useFakeTimers();
  const call: string[] = [];
  let finished = false;
  let confirmed = false;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") {
      return { generation: "boot", revision: "1", tabs: finished && outcome === "complete" ? [] : [tab] };
    }
    if (request.action === "closedTab") return null;
    call.push(request.action);
    if (request.action === "confirm") confirmed = true;
    const phase = finished ? outcome : confirmed ? "waiting" : "confirm";
    return { operation: "slow-close", phase, targets: [], trialTargets: [], trialTabs: [tab.tabId] };
  });
  const first = closeTrialConversation(tab);
  // Past the screen's wait for Codex to unload (TRIAL_CLOSE_WAIT_MS = 100 s).
  await vi.advanceTimersByTimeAsync(100_200);
  await first;
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.closing).toBe(true);
  const before = call.length;
  finished = true;
  await closeTrialConversation(tab);
  expect(call.slice(before)).toEqual(["observe", outcome === "complete" ? "finalize" : "cancel"]);
  expect(call.filter(action => action === "confirm")).toHaveLength(1);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.closing).toBe(false);
  if (outcome === "partial") {
    editTrialDraft(tab.tabId, "editable again");
    expect(useTrialConversationStore.getState().entries[tab.tabId]?.draft).toBe("editable again");
  }
});

it("C3 R0 closes a conversation tab whose window placement moved during the dialog", async () => {
  // Rust checks the placement revision before anything else on confirm (ipc.rs is_for); a terminal
  // tab renamed elsewhere in the window while the dialog is open moves it.
  const state = { revision: 1, count: 0, plans: new Map<string, number>() };
  const steps: string[] = [];
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: String(state.revision), tabs: [tab] };
    if (request.action === "closedTab") return null;
    const receipt = (operation: string, phase: string) => ({
      operation, phase, targets: [],
      trialTargets: [{ tabId: tab.tabId, allocation: tab.allocation, place, result: phase === "complete" ? "stopped" : "untouched", error: null }],
      trialTabs: [tab.tabId],
    });
    if (request.action === "prepare") {
      const operation = "conversation-close-" + (++state.count);
      state.plans.set(operation, state.revision);
      steps.push("prepare");
      return receipt(operation, "confirm");
    }
    if (!["observe", "confirm", "cancel", "finalize"].includes(request.action)) return null;
    if (!state.plans.has(request.operation)) throw new Error("trial_close_changed");
    if (request.action === "observe") return receipt(request.operation, "confirm");
    if (request.action === "confirm") {
      if (state.plans.get(request.operation) !== state.revision) {
        steps.push("refused");
        throw new Error("trial_close_changed");
      }
      steps.push("stop");
      state.plans.set(request.operation, -1);
      return receipt(request.operation, "complete");
    }
    state.plans.delete(request.operation);
    steps.push(request.action);
    return receipt(request.operation, "complete");
  });
  vi.mocked(appConfirm).mockImplementationOnce(async () => { state.revision += 1; return true; });
  await closeTrialConversation(tab);
  expect(steps).toEqual(["prepare", "refused", "cancel", "prepare", "stop", "finalize"]);
  expect(state.plans.size).toBe(0);
  const entry = useTrialConversationStore.getState().entries[tab.tabId];
  expect(entry?.error).toBeUndefined();
  expect(entry?.pendingClose).toBeUndefined();
  // Every draft hold of the refused plan, the bridge and the fresh plan was let go.
  expect(entry?.closing).toBe(false);
});

it("C3 R0 lets go of a confirmed close that Rust no longer holds", async () => {
  vi.useFakeTimers();
  const call: string[] = [];
  let dropped = false;
  let confirmed = false;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (request.action === "closedTab") return null;
    call.push(request.action);
    // A partial close is dropped when the window reloads (mod.rs invalidate).
    if (dropped && request.operation === "slow-close") throw new Error("trial_close_changed");
    if (request.action === "confirm") confirmed = true;
    const phase = confirmed && !dropped ? "waiting" : "confirm";
    return { operation: dropped ? "next-close" : "slow-close", phase, targets: [], trialTargets: [], trialTabs: [tab.tabId] };
  });
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId];
  const first = closeTrialConversation(tab);
  // Past the screen's wait for Codex to unload (TRIAL_CLOSE_WAIT_MS = 100 s).
  await vi.advanceTimersByTimeAsync(100_200);
  await first;
  expect(entry()).toMatchObject({ pendingClose: "slow-close", closing: true });
  dropped = true;
  const second = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(10);
  await second;
  expect(entry()?.pendingClose).toBeUndefined();
  expect(entry()?.closing).toBe(false);
  expect(entry()?.error).toBe("前の閉じる処理を続けられなくなりました。会話の状態を確かめてから、もう一度閉じてください。");
  // The next press prepares a new close instead of repeating the refusal.
  const before = call.length;
  vi.mocked(appConfirm).mockImplementationOnce(async () => false);
  const third = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(10);
  await third;
  expect(call.slice(before)).toEqual(["prepare", "cancel"]);
});

it("C3 R0 lets go of a lost close's drafts even when its cancel is refused for another reason", async () => {
  // Rust no longer holds the close, and a lifecycle that started meanwhile refuses the cancel. The
  // drafts must not stay held, or every later press returns silently (third review B).
  vi.useFakeTimers();
  const call: string[] = [];
  let dropped = false;
  let confirmed = false;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (request.action === "closedTab") return null;
    call.push(request.action);
    if (dropped && request.operation === "slow-close") {
      throw new Error(request.action === "cancel" ? "trial_lifecycle_busy" : "trial_close_changed");
    }
    if (request.action === "confirm") confirmed = true;
    const phase = confirmed && !dropped ? "waiting" : "confirm";
    return { operation: dropped ? "next-close" : "slow-close", phase, targets: [], trialTargets: [], trialTabs: [tab.tabId] };
  });
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId];
  const first = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(100_200);
  await first;
  expect(entry()).toMatchObject({ pendingClose: "slow-close", closing: true });
  dropped = true;
  const second = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(10);
  await second;
  expect(entry()?.pendingClose).toBeUndefined();
  expect(entry()?.closing).toBe(false);
  const before = call.length;
  vi.mocked(appConfirm).mockImplementationOnce(async () => false);
  const third = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(10);
  await third;
  expect(call.slice(before)).toEqual(["prepare", "cancel"]);
});

it("C3 R0 keeps a close's drafts held while Rust still holds the close and refuses it for another reason", async () => {
  // Only a close Rust no longer holds (trial_close_changed) lets go of its drafts. One that a busy
  // lifecycle refuses is still Rust's: its conversation stays closing, so no draft is written into
  // it (check T-e).
  vi.useFakeTimers();
  const call: string[] = [];
  let busy = false;
  let confirmed = false;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (request.action === "closedTab") return null;
    call.push(request.action);
    if (busy && request.operation === "slow-close") throw new Error("trial_lifecycle_busy");
    if (request.action === "confirm") confirmed = true;
    return { operation: "slow-close", phase: confirmed ? "waiting" : "confirm", targets: [], trialTargets: [], trialTabs: [tab.tabId] };
  });
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId];
  const first = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(100_200);
  await first;
  expect(entry()).toMatchObject({ pendingClose: "slow-close", closing: true });
  busy = true;
  const second = closeTrialConversation(tab);
  await vi.advanceTimersByTimeAsync(10);
  await second;
  expect(entry()).toMatchObject({ pendingClose: "slow-close", closing: true });
  expect(call.filter(action => action === "cancel")).toEqual([]);
});

const historyEntry = () => useTrialConversationStore.getState().entries[tab.tabId];
const historyRequests = () => native.invoke.mock.calls.map(([, args]) => args.request);

function archivePage(boundary: { subscriptionId: string; liveAfter: string; fixedEnd: string },
  start: number, next: string, label: string, lease: string) {
  // A page with 30 messages should stop the automatic scan, even away from position zero.
  let offset = start;
  const records = Array.from({ length: 30 }, (_, index) => {
    const content = index === 0 ? label : "other message " + offset;
    const row = { type: "response_item", payload: { type: "message", role: "user", content: [{ text: content }] } };
    const at = offset;
    offset += new TextEncoder().encode(JSON.stringify(row) + "\n").length;
    return { start: String(at), end: String(offset), row };
  });
  return { lease, pending: false, boundary, page: { boundary, start: String(start), next, records } };
}

it("C2FR-009 keeps the visible tail when a renewed lease finds a shorter history and offers a retry", async () => {
  const boundary = { subscriptionId: "sample-archive", liveAfter: "0", fixedEnd: "131072" };
  const replacement = { ...boundary, fixedEnd: "8192" };
  const old = archivePage(boundary, 65_536, boundary.fixedEnd, "old visible page", "first-lease");
  const fresh = archivePage(replacement, 0, replacement.fixedEnd, "short replacement", "replacement-lease");
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { hasHistory: true, stopped: true } } });
  let shortened = false;
  native.invoke.mockImplementation(async (_command, { request: { lease, position } }) => {
    if (!shortened) return old;
    if (lease === old.lease) throw new Error("trial_history_lease_stale");
    if (position !== undefined) throw new Error("trial_history_boundary_changed");
    return fresh;
  });
  await loadTrialHistory(tab.tabId, "restart");
  shortened = true;
  await loadTrialHistory(tab.tabId, "previous");
  expect(historyRequests().map(req => [req.lease, req.position])).toEqual([
    [undefined, undefined], [old.lease, old.page.start], [undefined, undefined],
  ]);
  expect(historyEntry()?.historyChanged).toBe(true);
  expect(historyEntry()?.historyError).toBeTruthy();
  expect(historyEntry()?.error).toBeUndefined();
  expect(historyEntry()?.history?.pages[0]?.records).toEqual(old.page.records);
  await loadTrialHistory(tab.tabId, "restart");
  expect(historyEntry()?.historyChanged).toBe(false);
  expect(historyEntry()?.historyError).toBeFalsy();
  expect(historyEntry()?.history?.pages.map(page => page.records)).toEqual([fresh.page.records]);
});

it("C2CR-009 can search the first page beyond the old 64-page limit without dropping the latest page", async () => {
  const fixedEnd = String(65 * 65_536);
  const boundary = { fixedEnd, subscriptionId: "sample-boundary", liveAfter: "0" };
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { hasHistory: true, stopped: true } } });
  native.invoke.mockImplementation(async (_command, { request: { position } }) => {
    const next = position ?? fixedEnd;
    const start = Number(next) - 65_536;
    const label = start === 0 ? "First page" : next === fixedEnd ? "Latest page" : "Another page";
    return archivePage(boundary, start, next, label, "sample-read");
  });
  await loadTrialHistory(tab.tabId, "restart");
  for (let i = 1; i < 64; i++) await loadTrialHistory(tab.tabId, "previous");
  expect(historyEntry()?.history?.pages).toHaveLength(64);
  expect(historyEntry()?.history?.pages[0]?.start).toBe("65536");
  await loadTrialHistory(tab.tabId, "previous");
  const pages = historyEntry()?.history?.pages ?? [];
  expect(pages).toHaveLength(65);
  expect(pages[0]?.start).toBe("0");
  const rows = projectTrialHistory(pages);
  expect(findTrialItems(rows, "First page")).toEqual(["history-0"]);
  expect(findTrialItems(rows, "Latest page")).toEqual(["history-" + 64 * 65_536]);
  await loadTrialHistory(tab.tabId, "previous");
  expect(historyRequests().map(req => req.position)).toEqual([
    undefined, ...Array.from({ length: 64 }, (_, index) => String((64 - index) * 65_536)),
  ]);
  expect(historyRequests().some(req => "limit" in req)).toBe(false);
});

it("C2CR-010 verifies the tail again before using a renewed lease at the same older position", async () => {
  const boundary = { fixedEnd: "131072", subscriptionId: "stopped-archive", liveAfter: "0" };
  const latest = archivePage(boundary, 65_536, boundary.fixedEnd, "second", "old-lease");
  const earlier = archivePage(boundary, 0, latest.page.start, "first", "new-lease");
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { hasHistory: true, stopped: true } } });
  let stale = false;
  native.invoke.mockImplementation(async (_command, { request: { lease, position } }) => {
    if (lease === latest.lease) {
      stale = true;
      throw new Error("trial_history_lease_stale");
    }
    if (position === undefined) return stale ? { ...latest, lease: earlier.lease } : latest;
    return earlier;
  });
  await loadTrialHistory(tab.tabId, "restart");
  await loadTrialHistory(tab.tabId, "previous");
  expect(historyRequests().map(req => [req.lease, req.position])).toEqual([
    [undefined, undefined], ["old-lease", "65536"], [undefined, undefined], ["new-lease", "65536"],
  ]);
  expect(historyEntry()?.history?.pages.map(page => page.records)).toEqual([earlier.page.records, latest.page.records]);
  expect(historyEntry()?.historyError).toBeFalsy();
});

it("C2I keeps observing a trial close while Codex unloads the conversation (about 30-60 s)", async () => {
  vi.useFakeTimers();
  try {
    const started = Date.now();
    const receipt = (phase: string) => ({ operation: "close-operation", phase, targets: [], trialTargets: [], trialTabs: [] });
    native.invoke.mockImplementation(async (command: string, args: { request: { action: string } }) => {
      expect(command).toBe("agent_wire_close");
      if (args.request.action === "observe" && Date.now() - started < 45_000) return receipt(Date.now() === started ? "confirm" : "running");
      if (args.request.action === "confirm") return receipt("running");
      return receipt("complete");
    });
    const result = confirmTrialClose("close-operation", []);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await result).phase).toBe("complete");
  } finally {
    vi.useRealTimers();
  }
});

it("C2I finishes a close whose tab left the list after Codex unloaded it, so later closes are not refused", async () => {
  vi.useFakeTimers();
  try {
    const call: string[] = [];
    let unloaded = false;
    native.invoke.mockImplementation(async (_command, { request }) => {
      if (request.action === "placement") return { generation: "boot", revision: "1", tabs: unloaded ? [] : [tab] };
      if (request.action === "closedTab") return null;
      call.push(request.action);
      const phase = request.action === "prepare" ? "confirm" : unloaded ? "complete" : "running";
      return { operation: "slow-close", phase, targets: [], trialTargets: [], trialTabs: [tab.tabId] };
    });
    const first = closeTrialConversation(tab);
    await vi.advanceTimersByTimeAsync(100_200);
    await first;
    expect(useTrialConversationStore.getState().entries[tab.tabId]?.pendingClose).toBe("slow-close");
    unloaded = true;
    await refreshTrialWindow();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.slice(-2)).toEqual(["observe", "finalize"]);
    expect(useTrialConversationStore.getState().entries[tab.tabId]?.pendingClose).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("C2I2 shows that the tab is closing while Codex unloads the conversation", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    native.invoke.mockImplementation(async (_command, { request }) => {
      if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
      if (request.action === "closedTab") return null;
      const phase = request.action === "prepare" ? "confirm" : "running";
      return { operation: "slow-close", phase, targets: [], trialTargets: [{ tabId: tab.tabId, allocation: tab.allocation, place, result: "untouched", error: null }], trialTabs: [tab.tabId] };
    });
    const closing = closeTrialConversation(tab);
    await vi.advanceTimersByTimeAsync(1_000);
    await act(async () => root.render(createElement(TrialConversation, { tab })));
    expect(host.textContent).toContain("タブを閉じています…");
    await vi.advanceTimersByTimeAsync(100_200);
    await closing;
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});

it("C2I2 tells the person what they can do while a killed boot's conversation is held", () => {
  expect(trialError(new Error("trial_recovery_held"))).toBe(
    "前の Codex がまだ動いています。「会話を続ける」か「送信」を押すと、前の Codex を止めて続けます。");
});

it.each(["trial_login_required", "not logged in", "authentication"])(
  "names the terminal command when Codex reports %s", code => {
    expect(trialError(new Error(code), "codex")).toBe("Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。");
  },
);

it("C2I2 tells the person what they can do when a new start waits for a killed boot's Codex", () => {
  expect(trialError(new Error("trial_recovery_held_start"))).toBe(
    "前の Codex が止まったか確認できないため、新しい会話を始められません。PC を再起動してから、mycmux を開いてください。書きかけの文は残っています。");
  // Another recovery wait keeps the general notice.
  expect(trialError(new Error("trial_recovery_required"))).toBe("前の Codex が止まったか確認できません。会話と書きかけの文は残っています。");
});
