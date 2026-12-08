import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { confirm } from "../lib/appConfirmation";
import { useWorkspaceListStore } from "./workspaceListStore";
import {
  acknowledgeAccountDrafts, agentWireTrialBoot, answerTrialRequest, cancelTrialClose, confirmTrialClose, finalizeTrialClose,
  interruptTrialTurn, observeTrialClose, prepareTrialClose, readTrialConversation, readTrialHistory, readTrialPlacement,
  requireCompleteTrialClose, saveTrialDraft, sendTrialText, startTrialConversation, steerTrialTurn,
  TRIAL_PLACEMENT_EVENT, type AgentWirePlace, type AgentWireTabProjection, type TrialHistory, type TrialPlacement,
} from "../lib/agentWireProduct";
import {
  applyTrialNotice, belongsToConversation, reconcileTrialConversation, sameSubscription, trialConnectionLost, type TrialConversationState,
} from "../lib/agentWireConversation";
import type { ConversationRef, WireAnswer, WireHistoryBoundary, WireNotice, WireRequest } from "../lib/agentWireTypes";

interface History {
  lease?: string;
  boundary?: WireHistoryBoundary;
  next?: string;
  starts: string[];
  pages: { start: string; text: string }[];
}

type QuestionAnswer = { text: string; other: boolean };
export type TrialQuestionDraft = Record<string, QuestionAnswer>;
const emptyQuestionDraft: TrialQuestionDraft = {};

interface TrialEntry {
  live?: TrialConversationState;
  questionDrafts?: Record<string, TrialQuestionDraft>;
  ownsLive?: boolean;
  stopped?: boolean;
  draft?: string;
  draftDirty?: boolean;
  hasHistory?: boolean;
  verifiedVersion?: boolean;
  busy?: boolean;
  closing?: boolean;
  /** The close was confirmed and the screen waits for Codex to unload the conversation. */
  closeRunning?: boolean;
  pendingClose?: string;
  checking?: boolean;
  error?: string;
  history?: History;
  historyChanged?: boolean;
}

interface TrialWindowState {
  tabs: AgentWireTabProjection[];
  closed: TrialPlacement["closedTab"];
  ready: boolean;
  refreshing?: boolean;
  placementError?: string;
  dashboardTabId?: string;
  accountSwitch?: string;
  entries: Record<string, TrialEntry>;
  selection: Record<string, string>;
  error?: string;
}

export const useTrialConversationStore = create<TrialWindowState>(() => ({
  tabs: [], closed: null, ready: false, entries: {}, selection: {},
}));

const emptyEntry: TrialEntry = {};
const emptyTabs: AgentWireTabProjection[] = [];
const watchers = new Map<string, number>();
const statusRequests = new Map<string, number>();
const notices: WireNotice[] = [];
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const draftWrites = new Map<string, Promise<void>>();
const draftCloseHolds = new Map<string, number>();
const startOperations = new Map<string, { id: string; busy: boolean }>();
let windowRequest = 0;
let windowUsers = 0;
let disconnect: (() => void) | undefined;

function placementKey(place: AgentWirePlace): string {
  return JSON.stringify([place.workspaceId, place.paneId]);
}

const state = () => useTrialConversationStore.getState();
const getEntry = (tab: string) => state().entries[tab] ?? emptyEntry;

function changeEntry(tab: string, patch: Partial<TrialEntry>) {
  useTrialConversationStore.setState(current => ({ entries: { ...current.entries, [tab]: { ...getEntry(tab), ...patch } } }));
}

export function selectTrialTab(place: AgentWirePlace, tab?: string) {
  const key = placementKey(place);
  if (state().selection[key] === (tab ?? "")) return;
  useTrialConversationStore.setState(current => ({ selection: { ...current.selection, [key]: tab ?? "" } }));
}

export function selectTrialDashboardTab(tabId?: string) {
  useTrialConversationStore.setState({ dashboardTabId: tabId });
}

export function selectedTrialPaneTab(place: AgentWirePlace, current = state()) {
  return current.tabs.find(tab => tab.tabId === current.selection[placementKey(place)]
    && tab.place.paneId === place.paneId && tab.place.workspaceId === place.workspaceId);
}

export function useTrialPaneTab(place: AgentWirePlace) {
  return useTrialConversationStore(current => selectedTrialPaneTab(place, current));
}

export function useTrialTabs() {
  return useTrialConversationStore(current => agentWireTrialBoot() ? current.tabs : emptyTabs);
}

/** Where to log in and how: the official `codex login` with CODEX_HOME set to the dedicated home. */
function trialLoginGuidance(home: string | undefined): string {
  if (!home) return "Codex にログインしていません。会話の表示用の保存先で Codex 公式のログインを行ってください。";
  const powershell = "$env:CODEX_HOME='" + home.replaceAll("'", "''") + "'; codex login";
  const posix = "CODEX_HOME='" + home.replaceAll("'", String.raw`'\''`) + "' codex login";
  return "Codex にログインしていません。会話の表示用の保存先「" + home + "」で Codex 公式のログインを行ってください。"
    + "Windows の PowerShell なら " + powershell + "、macOS のターミナルなら " + posix + " です。";
}

export function trialError(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  if (code.includes("trial_native_cli_not_open")) return "この環境では、新しい表示から Codex をまだ起動できません。";
  if (code.includes("trial_cwd_unavailable")) return "作業フォルダを開けません。フォルダを確認してから続けてください。";
  if (code.includes("trial_cli_version_unverified")) return "この版の Codex では、操作を許可できるか確認できません。";
  if (code.includes("trial_answer_pending")) return "先に承認の依頼や質問に応答してください。";
  if (code.includes("trial_history_boundary_changed")) return "保存された履歴の範囲が変わりました。先頭から読み直してください。";
  if (code.includes("trial_history")) return "会話の履歴を確認できませんでした。";
  if (code.includes("trial_close")) return "タブの停止を確認できません。会話の状態を確認してから閉じてください。";
  if (code.includes("trial_place") || code.includes("trial_document") || code.includes("trial_conversation_reference")) {
    return "タブの表示場所が変わりました。表示を確認してから操作してください。";
  }
  if (code.includes("trial_account_mismatch")) {
    return "新しい表示の Codex と既定の Codex で、ログインしているアカウントが違います。会話の表示用の保存先で同じアカウントにログインしてから始めてください。";
  }
  if (code.includes("trial_account_unverified")) {
    return "既定の Codex のアカウントを確認できないため、新しい表示の Codex を始めていません。会話と原稿を保持しています。";
  }
  if (code.includes("trial_recovery_held_start")) {
    return "前の Codex の停止を確認できないため、新しい会話はまだ始められません。PC を再起動したあとの起動で確かめ直します。会話と原稿は保持しています。mycmux はこのまま終了できます。";
  }
  if (code.includes("trial_recovery_held")) {
    return "前の Codex の停止を確認できないため、この会話はまだ閉じられません。PC を再起動したあとの起動で確かめ直します。mycmux はこのまま終了できます。";
  }
  if (code.includes("trial_process") || code.includes("trial_recovery") || code.includes("trial_connection")) {
    return "前の Codex の停止を確認できません。会話と原稿を保持しています。";
  }
  if (code.includes("trial_login_required") || code.includes("trial_home_login_required")
    || code.includes("not logged in") || code.includes("authentication")) {
    return trialLoginGuidance(agentWireTrialBoot()?.codexHome);
  }
  return "Codex の操作結果を確認できませんでした。会話と原稿を保持しています。";
}

/** A close that completed after the screen stopped waiting archives the conversation,
 * so its tab and the button that would finish the close are gone. Finish it here:
 * an unfinished close refuses every later close and the app's exit. */
async function settleVanishedClose(tabId: string, operation: string): Promise<void> {
  changeEntry(tabId, { busy: true });
  try {
    if ((await observeTrialClose(operation)).phase !== "complete") return;
    await finalizeTrialClose(operation);
    changeEntry(tabId, { pendingClose: undefined, error: undefined });
  } catch {
    // The next refresh tries again.
  } finally {
    changeEntry(tabId, { busy: false });
  }
}

export async function refreshTrialWindow(): Promise<boolean> {
  if (!agentWireTrialBoot()) return false;
  const id = ++windowRequest;
  useTrialConversationStore.setState({ refreshing: true });
  try {
    const result = await readTrialPlacement();
    if (id !== windowRequest) return false;
    if (result.generation !== agentWireTrialBoot()?.generation) throw new Error("trial_placement_changed");
    const selected = state().selection;
    const selection = Object.fromEntries(result.tabs.flatMap(({ tabId, place }) => {
      const key = placementKey(place);
      return selected[key] === tabId ? [[key, tabId]] : [];
    }));
    const dashboardTabId = result.tabs.find(tab => tab.tabId === state().dashboardTabId)?.tabId;
    useTrialConversationStore.setState({ tabs: result.tabs, closed: result.closedTab, selection, dashboardTabId,
      ready: true, refreshing: false, placementError: undefined });
    for (const { tabId } of result.tabs) {
      if (watchers.has(tabId)) void syncTrialConversation(tabId);
    }
    const present = new Set(result.tabs.map(({ tabId }) => tabId));
    for (const [tabId, row] of Object.entries(state().entries)) {
      if (row.pendingClose && !row.busy && !present.has(tabId)) void settleVanishedClose(tabId, row.pendingClose);
    }
    return true;
  } catch {
    if (id === windowRequest) useTrialConversationStore.setState({
      ready: false, refreshing: false, placementError: "タブの表示場所と閉じた履歴を確認できませんでした。",
    });
    return false;
  }
}

function onNotice(notice: WireNotice) {
  if (!notice.subscriptionId || !notice.threadId) return;
  notices.push(notice);
  if (notices.length > 256) notices.shift();
  const tab = state().tabs.find(({ tabId }) => {
    const row = getEntry(tabId);
    return row.ownsLive && row.live && belongsToConversation(notice, row.live.status.conversation);
  });
  if (!tab) return;
  const row = getEntry(tab.tabId);
  const live = row.live!;
  if (BigInt(notice.sequence) <= BigInt(live.status.sequence)) return;
  const updated = applyTrialNotice(live, notice);
  if (updated === live) {
    if (!row.checking) void syncTrialConversation(tab.tabId);
    return;
  }
  changeEntry(tab.tabId, { live: updated, questionDrafts: keepQuestionDrafts(row, updated) });
  if (trialConnectionLost(notice) && !row.checking) void syncTrialConversation(tab.tabId);
}

export function retainTrialWindow() {
  if (!agentWireTrialBoot()) return () => {};
  if (windowUsers++ === 0) {
    let active = true;
    const local = () => { void refreshTrialWindow(); };
    window.addEventListener(TRIAL_PLACEMENT_EVENT, local);
    const stopFollowingTabs = useWorkspaceListStore.subscribe((next, previous) => {
      if (next.workspaces === previous.workspaces) return;
      for (const { place, tabId } of state().tabs) {
        if (state().selection[placementKey(place)] !== tabId) continue;
        const ordinaryTab = (workspaces: typeof next.workspaces) => workspaces
          .find(workspace => workspace.id === place.workspaceId)?.panes.find(pane => pane.id === place.paneId)?.activeTabId;
        const before = ordinaryTab(previous.workspaces);
        const after = ordinaryTab(next.workspaces);
        if (before && after && before !== after) selectTrialTab(place);
      }
    });
    const listener = listen<WireNotice | { accountChanged: true }
      | { accountDrafts: { operation: string; action: "flush" | "release" } }>("mycmux://agent-wire-notice", ({ payload }) => {
      if (!active) return;
      if ("accountDrafts" in payload) {
        const { operation, action } = payload.accountDrafts;
        if (action === "flush") void flushAccountDrafts(operation);
        else releaseAccountDrafts(operation);
        return;
      }
      if ("accountChanged" in payload) {
        notices.length = 0;
        for (const timer of draftTimers.values()) clearTimeout(timer);
        draftTimers.clear();
        useTrialConversationStore.setState({
          tabs: [], closed: null, ready: false, entries: {}, selection: {}, dashboardTabId: undefined,
        });
        local();
        return;
      }
      onNotice(payload);
    }).catch(() => undefined);
    void listener.then(() => { if (active) local(); });
    disconnect = () => {
      active = false;
      ++windowRequest;
      window.removeEventListener(TRIAL_PLACEMENT_EVENT, local);
      stopFollowingTabs();
      useTrialConversationStore.setState({ refreshing: false });
      void listener.then(stop => stop?.());
    };
  }
  return () => { if (--windowUsers === 0) disconnect?.(); };
}

export function useTrialWindow() {
  useEffect(retainTrialWindow, []);
}

async function syncTrialConversation(tab: string) {
  const id = (statusRequests.get(tab) ?? 0) + 1;
  statusRequests.set(tab, id);
  changeEntry(tab, { checking: true });
  try {
    const status = await readTrialConversation(tab, getEntry(tab).live?.status.sequence);
    if (statusRequests.get(tab) !== id || !state().tabs.some(t => t.tabId === tab)) return;
    const old = getEntry(tab);
    if ("conversation" in status) {
      let live = reconcileTrialConversation(old.live, status);
      live = notices.reduce(applyTrialNotice, live);
      const history = old.history?.boundary?.subscriptionId === live.status.conversation.subscriptionId ? old.history : undefined;
      changeEntry(tab, { live, ownsLive: true, stopped: false, hasHistory: status.hasHistory, history,
        verifiedVersion: status.verifiedVersion, questionDrafts: keepQuestionDrafts(old, live),
        draft: old.draftDirty ? old.draft : status.draft, checking: false });
    } else {
      changeEntry(tab, { ownsLive: false, stopped: status.activity === "stopped", hasHistory: status.hasHistory,
        questionDrafts: undefined,
        draft: old.draftDirty ? old.draft : status.draft, checking: false });
    }
  } catch (error) {
    if (statusRequests.get(tab) === id) changeEntry(tab, { ownsLive: false, stopped: false, checking: false, error: trialError(error) });
  }
}

export function useTrialEntry(tab: string, visible = true) {
  useEffect(() => {
    if (!visible) return;
    const count = watchers.get(tab) ?? 0;
    watchers.set(tab, count + 1);
    if (count === 0) void syncTrialConversation(tab);
    return () => {
      const retained = (watchers.get(tab) ?? 1) - 1;
      if (retained === 0) watchers.delete(tab);
      else watchers.set(tab, retained);
    };
  }, [tab, visible]);
  return useTrialConversationStore(current => current.entries[tab] ?? emptyEntry);
}

export function editTrialDraft(tab: string, draft: string) {
  if (state().accountSwitch || getEntry(tab).closing) return;
  changeEntry(tab, { draft, draftDirty: true });
  clearTimeout(draftTimers.get(tab));
  draftTimers.set(tab, setTimeout(() => { void flushTrialDraft(tab).catch(() => {}); }, 400));
}

function flushTrialDraft(tab: string): Promise<void> {
  clearTimeout(draftTimers.get(tab));
  draftTimers.delete(tab);
  const prev = draftWrites.get(tab) ?? Promise.resolve();
  const write = prev.catch(() => {}).then(async () => {
    const row = getEntry(tab);
    if (!row.draftDirty) return;
    const text = row.draft ?? "";
    await saveTrialDraft(tab, text);
    if (getEntry(tab).draft === text) changeEntry(tab, { draftDirty: false });
  });
  draftWrites.set(tab, write);
  return write.catch(error => { changeEntry(tab, { error: trialError(error) }); throw error; }).finally(() => {
    if (draftWrites.get(tab) === write) draftWrites.delete(tab);
  });
}

function releaseAccountDrafts(operation: string) {
  if (state().accountSwitch === operation) useTrialConversationStore.setState({ accountSwitch: undefined });
}

async function flushAccountDrafts(operation: string) {
  if (state().accountSwitch) return;
  useTrialConversationStore.setState({ accountSwitch: operation });
  const tabs = Object.keys(state().entries).filter(tab => getEntry(tab).draftDirty || draftWrites.has(tab));
  const writes = await Promise.allSettled(tabs.map(flushTrialDraft));
  try {
    await acknowledgeAccountDrafts(operation, writes.every(result => result.status === "fulfilled"));
  } catch {
    releaseAccountDrafts(operation);
  }
}

export function markTrialCloseRunning(tabs: string[], running: boolean): void {
  for (const tab of tabs) changeEntry(tab, { closeRunning: running });
}

export async function holdTrialDraftsForClose(tabs: string[]): Promise<() => void> {
  const release = () => {
    for (const tab of tabs) {
      const count = (draftCloseHolds.get(tab) ?? 1) - 1;
      if (count === 0) {
        draftCloseHolds.delete(tab);
        changeEntry(tab, { closing: false });
      } else draftCloseHolds.set(tab, count);
    }
  };
  for (const tab of tabs) {
    draftCloseHolds.set(tab, (draftCloseHolds.get(tab) ?? 0) + 1);
    changeEntry(tab, { closing: true });
  }
  const writes = await Promise.allSettled(tabs.map(flushTrialDraft));
  const failed = writes.find(result => result.status === "rejected");
  if (failed) {
    release();
    throw failed.reason;
  }
  return release;
}

export async function openTrialConversation(place: AgentWirePlace, tab?: string) {
  if (!state().ready || (tab && getEntry(tab).closing)) return;
  const key = tab ?? placementKey(place);
  const existing = startOperations.get(key);
  if (existing?.busy) return;
  const operation = existing ?? { id: crypto.randomUUID(), busy: false };
  operation.busy = true;
  startOperations.set(key, operation);
  useTrialConversationStore.setState({ error: undefined });
  if (tab) changeEntry(tab, { busy: true, error: undefined });
  try {
    if (tab) await flushTrialDraft(tab);
    const result = await startTrialConversation(place, operation.id, tab);
    const id = result.tabId ?? result.conversation?.tabId;
    if (id) selectTrialTab(place, id);
    startOperations.delete(key);
    if (result.reason) changeEntry(id ?? key, { error: trialError(result.reason) });
    await refreshTrialWindow();
  } catch (error) {
    if (tab) changeEntry(tab, { error: trialError(error) });
    else useTrialConversationStore.setState({ error: trialError(error) });
  } finally {
    operation.busy = false;
    if (tab) changeEntry(tab, { busy: false });
  }
}

async function actOnTrial(tab: string, action: (live: TrialConversationState) => Promise<void>) {
  const row = getEntry(tab);
  if (!row.ownsLive || !row.live || row.live.status.activity === "unknown" || row.busy || row.closing || row.checking ||
    !state().ready || !state().tabs.some(item => item.tabId === tab)) return;
  changeEntry(tab, { busy: true, error: undefined });
  try {
    await action(row.live);
  } catch (error) {
    changeEntry(tab, { error: trialError(error) });
  } finally {
    await syncTrialConversation(tab);
    changeEntry(tab, { busy: false });
  }
}

export function submitTrialDraft(tab: string) {
  return actOnTrial(tab, async live => {
    const draft = getEntry(tab).draft ?? "";
    if (!draft.trim() || live.status.pending.length) return;
    await flushTrialDraft(tab);
    const now = getEntry(tab);
    if (!now.ownsLive || !now.live || !sameSubscription(now.live.status.conversation, live.status.conversation) ||
      now.live.status.pending.length || now.live.status.activity !== live.status.activity ||
      now.live.status.activeTurnId !== live.status.activeTurnId) return;
    if (live.status.activity === "turning" && live.status.activeTurnId) {
      await steerTrialTurn(live.status.conversation, live.status.activeTurnId, draft);
      if (getEntry(tab).draft === draft) {
        changeEntry(tab, { draft: "", draftDirty: true });
        await flushTrialDraft(tab);
      }
    } else if (live.status.activity === "ready") {
      await sendTrialText(live.status.conversation, crypto.randomUUID(), draft);
      if (getEntry(tab).draft === draft) changeEntry(tab, { draft: "", draftDirty: false });
    }
  });
}

function keepQuestionDrafts(old: TrialEntry, live: TrialConversationState) {
  if (!old.questionDrafts || !sameSubscription(old.live?.status.conversation, live.status.conversation)) return;
  return Object.fromEntries(live.status.pending.flatMap(request => {
    const draft = old.questionDrafts?.[request.requestId];
    return request.type === "question" && draft ? [[request.requestId, draft]] : [];
  }));
}

export function editTrialQuestion(
  tab: string, owner: ConversationRef, requestId: string, questionId: string, answer: QuestionAnswer,
) {
  const row = getEntry(tab);
  if (!row.ownsLive || !row.live || !sameSubscription(row.live.status.conversation, owner)) return;
  const request = row.live.status.pending.find(item => item.requestId === requestId);
  if (request?.type !== "question" || !request.questions.some(question => question.id === questionId)) return;
  changeEntry(tab, { questionDrafts: {
    ...row.questionDrafts,
    [requestId]: { ...(row.questionDrafts?.[requestId] ?? emptyQuestionDraft), [questionId]: answer },
  } });
}

export function respondToTrialRequest(tab: string, shown: WireRequest, answer: WireAnswer) {
  return actOnTrial(tab, async live => {
    const request = live.status.pending.find(one => one.requestId === shown.requestId);
    if (!request || JSON.stringify(request) !== JSON.stringify(shown) || request.needsConfirmation) return;
    if (answer.decision === "accept" && (request.type === "question" || !request.canAccept || !getEntry(tab).verifiedVersion)) return;
    await answerTrialRequest(live.status.conversation, request.requestId, answer);
  });
}

export function stopTrialTurn(tab: string, turn: string) {
  return actOnTrial(tab, async live => {
    if (live.status.activeTurnId === turn) await interruptTrialTurn(live.status.conversation, turn);
  });
}

export async function loadTrialHistory(tab: string, direction: "next" | "previous" | "restart" = "next") {
  const entry = getEntry(tab);
  const projection = state().tabs.find(row => row.tabId === tab);
  if (!entry.hasHistory || entry.busy || entry.closing || !projection || !state().ready) return;
  const old = direction === "restart" ? undefined : entry.history;
  const first = old?.pages[0]?.start;
  const previous = first === undefined ? undefined : old?.starts[old.starts.indexOf(first) - 1];
  const position = direction === "previous" ? previous : old?.next;
  if ((direction === "previous" && previous === undefined)
    || (direction === "next" && old?.boundary && position === old.boundary.fixedEnd)) return;
  changeEntry(tab, { busy: true, error: undefined });
  try {
    let result: TrialHistory;
    try {
      result = await readTrialHistory(tab, old?.lease, position);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!old?.lease || !reason.includes("trial_history_lease_stale")) throw error;
      result = await readTrialHistory(tab, undefined, position);
    }
    if (!state().tabs.some(row => row.tabId === tab && row.allocation === projection.allocation)) return;
    const { boundary, page } = result;
    if (entry.ownsLive && (!getEntry(tab).ownsLive || !sameSubscription(
      entry.live?.status.conversation, getEntry(tab).live?.status.conversation))) return;
    if (result.pending) {
      changeEntry(tab, { history: { ...old, lease: result.lease, pages: old?.pages ?? [], starts: old?.starts ?? [] } });
      return;
    }
    if (!boundary || !page || page.start !== (position ?? "0") ||
      (old?.boundary && JSON.stringify(boundary) !== JSON.stringify(old.boundary)) ||
      (entry.ownsLive && boundary.subscriptionId !== entry.live?.status.conversation.subscriptionId)) {
      changeEntry(tab, { historyChanged: true });
      throw new Error("trial_history_boundary_changed");
    }
    const backward = direction === "previous";
    if (backward && page.next !== first) throw new Error("trial_history_boundary_changed");
    const loaded = { start: page.start, text: page.text };
    const pages = backward ? [loaded, ...(old?.pages ?? [])] : [...(old?.pages ?? []), loaded];
    const starts = old?.starts.includes(page.start) ? old.starts : [...(old?.starts ?? []), page.start];
    const next = backward ? pages[64]?.start ?? old?.next : page.next;
    changeEntry(tab, { history: {
      lease: page.next === boundary.fixedEnd ? undefined : result.lease, boundary, next, starts,
      pages: backward ? pages.slice(0, 64) : pages.slice(-64),
    }, historyChanged: false });
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error);
    const changed = code.includes("trial_history_boundary_changed");
    changeEntry(tab, { error: trialError(error), ...(changed ? { historyChanged: true } : {}) });
  } finally {
    changeEntry(tab, { busy: false });
  }
}

export async function closeTrialConversation(tab: AgentWireTabProjection) {
  const row = getEntry(tab.tabId);
  if (row.busy || (row.closing && !row.pendingClose)) return;
  changeEntry(tab.tabId, { busy: true, error: undefined });
  let operation = row.pendingClose;
  let committed = Boolean(operation);
  try {
    if (!operation) {
      const prepared = await prepareTrialClose({ kind: "trialTab", tabId: tab.tabId, allocation: tab.allocation }, [], false);
      operation = prepared.operation;
      if (!(await confirm("Codex のタブを閉じますか？", { title: "タブを閉じる", okLabel: "閉じる" }))) return;
    }
    const result = await confirmTrialClose(operation, []);
    committed = result.phase !== "confirm" && result.phase !== "partial";
    if (committed) changeEntry(tab.tabId, { pendingClose: operation });
    requireCompleteTrialClose(result);
    await finalizeTrialClose(operation);
    changeEntry(tab.tabId, { pendingClose: undefined });
    await refreshTrialWindow();
  } catch (error) {
    changeEntry(tab.tabId, { error: trialError(error) });
  } finally {
    if (operation && !committed) {
      await cancelTrialClose(operation).then(() => changeEntry(tab.tabId, { pendingClose: undefined })).catch(() => {});
    }
    changeEntry(tab.tabId, { busy: false });
  }
}
