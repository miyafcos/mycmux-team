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
import { useUiStore } from "../../src/stores/uiStore";
import { selectClosedTab } from "../../src/lib/trialClosedTab";
import { findTrialItems } from "../../src/lib/agentWireConversation";
import { projectTrialHistory } from "../../src/lib/trialHistory";
import { popClosedPane, pushClosedWorkspace, withClosedPaneOrder } from "../../src/stores/closedPaneStore";
import { makeAppShellKeydown } from "./fixtures/appShellKeydown";
import type { Workspace } from "../../src/types";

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

it("C2FR-009 keeps the old page while offering to restart a shortened history", async () => {
  const boundary = { subscriptionId: "sample-archive", liveAfter: "0", fixedEnd: "65913" };
  const replacement = { ...boundary, fixedEnd: "8192" };
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { hasHistory: true, stopped: true } } });
  let shortened = false;
  native.invoke.mockImplementation(async (_command, { request: { lease, position = "0" } }) => {
    if (shortened && lease) throw new Error("trial_history_lease_stale");
    if (shortened && position === "65536") throw new Error("trial_history_boundary_changed");
    const latest = shortened ? replacement : boundary;
    return { lease: "first-lease", pending: false, boundary: latest,
      page: { boundary: latest, start: position, next: shortened ? "8192" : "65536",
        text: shortened ? "short replacement\n" : "old visible page\n" } };
  });
  await loadTrialHistory(tab.tabId);
  shortened = true;
  await loadTrialHistory(tab.tabId);
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId];
  expect(entry()?.historyChanged).toBe(true);
  expect(entry()?.history?.pages[0]?.text).toBe("old visible page\n");
  await loadTrialHistory(tab.tabId, "restart");
  expect(entry()?.historyChanged).toBe(false);
  expect(entry()?.history?.pages.map(page => page.text)).toEqual(["short replacement\n"]);
});

it("C2CR-009 can read and search earlier history after reaching the 64-page retention limit", async () => {
  const fixedEnd = String(65 * 65_536);
  const boundary = { fixedEnd, subscriptionId: "sample-boundary", liveAfter: "0" };
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { hasHistory: true, stopped: true } } });
  native.invoke.mockImplementation(async (_command, { request: { position = "0" } }) => {
    const next = String(Math.min(Number(position) + 65_536, Number(fixedEnd)));
    const content = position === "0" ? "First page" : "Another page";
    const row = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ text: content }] } }) + "\n";
    const text = row + " ".repeat(65_536 - row.length - 1) + "\n";
    return { lease: "sample-read", pending: false, boundary, page: { boundary, start: position, next, text } };
  });
  for (let i = 0; i < 65; i++) await loadTrialHistory(tab.tabId);
  const history = () => useTrialConversationStore.getState().entries[tab.tabId]?.history;
  expect(history()?.pages).toHaveLength(64);
  expect(history()?.pages[0]?.start).toBe("65536");
  await Reflect.apply(loadTrialHistory, undefined, [tab.tabId, "previous"]);
  expect(history()?.pages).toHaveLength(64);
  expect(history()?.pages[0]?.start).toBe("0");
  expect(findTrialItems(projectTrialHistory(history()?.pages ?? []), "First page")).toEqual(["history-0"]);
});

it("C2CR-010 renews a stale stopped-history lease at the same verified boundary and position", async () => {
  const boundary = { fixedEnd: "131072", subscriptionId: "stopped-archive", liveAfter: "0" };
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { hasHistory: true, stopped: true } } });
  let initial = true;
  native.invoke.mockImplementation(async (_command, { request: { lease, position = "0" } }) => {
    if (lease === "old-lease") throw new Error("trial_history_lease_stale");
    const next = initial ? "65536" : "131072";
    const result = { lease: initial ? "old-lease" : "new-lease", pending: false, boundary,
      page: { boundary, start: position, next, text: initial ? "first\n" : "second\n" } };
    initial = false;
    return result;
  });
  await loadTrialHistory(tab.tabId);
  await loadTrialHistory(tab.tabId);
  expect(native.invoke.mock.calls.map(([, args]) => [args.request.lease, args.request.position])).toEqual([
    [undefined, undefined], ["old-lease", "65536"], [undefined, "65536"],
  ]);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.history?.pages.map(page => page.text)).toEqual(["first\n", "second\n"]);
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
    "前の Codex の停止を確認できないため、この会話はまだ閉じられません。PC を再起動したあとの起動で確かめ直します。mycmux はこのまま終了できます。");
});

it("C2I2 names the dedicated home and the official login in the not-logged-in guidance", () => {
  const home = String.raw`C:\Users\sample\.mycmux\agent-wire\v1\codex-home`;
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot", codexHome: home };
  expect(trialError(new Error("trial_home_login_required"))).toBe(
    "Codex にログインしていません。会話の表示用の保存先「" + home + "」で Codex 公式のログインを行ってください。"
    + "Windows の PowerShell なら $env:CODEX_HOME='" + home + "'; codex login、macOS のターミナルなら CODEX_HOME='" + home + "' codex login です。");
});

it("C2I2 tells the person what they can do when a new start waits for a killed boot's Codex", () => {
  expect(trialError(new Error("trial_recovery_held_start"))).toBe(
    "前の Codex の停止を確認できないため、新しい会話はまだ始められません。PC を再起動したあとの起動で確かめ直します。会話と原稿は保持しています。mycmux はこのまま終了できます。");
  // Another recovery wait keeps the general notice.
  expect(trialError(new Error("trial_recovery_required"))).toBe("前の Codex の停止を確認できません。会話と原稿を保持しています。");
});
