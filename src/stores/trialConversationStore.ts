import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { confirm } from "../lib/appConfirmation";
import { useWorkspaceListStore } from "./workspaceListStore";
import { closeContext } from "./closedPaneStore";
import {
  acknowledgeAccountDrafts, agentWireTrialBoot, answerTrialRequest, cancelTrialClose, confirmFreshTrialClose, confirmTrialClose, finalizeTrialClose,
  interruptTrialTurn, observeTrialClose, prepareTrialClose, readTrialConversation, readTrialHistory, readTrialPlacement, releaseLostTrialClose,
  requireCompleteTrialClose, saveTrialDraft, sendTrialText, startTrialConversation, steerTrialTurn, trialAgentNames, trialAgentUnavailableReason,
  trialAgentIsClaudePort, trialClaudeDraftTooLarge,
  TRIAL_PLACEMENT_EVENT, type AgentWirePlace, type AgentWireTabProjection, type LegacyCodex, type TrialAgent, type TrialHistory, type TrialPlacement,
} from "../lib/agentWireProduct";
import {
  applyTrialNotice, belongsToConversation, isTrialReplayTurn, reconcileTrialConversation, sameSubscription, savedTranscriptItems, trialApprovalAllowed, trialConnectionLost,
  trialTurnsOf, type TrialConversationState, type TrialItem,
} from "../lib/agentWireConversation";
import type { ReplyTiming } from "../lib/trialWorkLog";
import { parseMarkdown } from "../components/dashboard/markdownModel";
import { combineTrialHistory, projectTrialHistory, type TrialHistoryPage } from "../lib/trialHistory";
import type { ConversationRef, WireAnswer, WireHistoryBoundary, WireNotice, WireRequest } from "../lib/agentWireTypes";
import {
  TRIAL_ACCOUNT_SWITCHING, TRIAL_CONVERSATION_SENDING, TRIAL_LIFECYCLE_BUSY, TRIAL_STORE_SAVE_FAILED, trialAccountSwitchingMessage,
  trialAcpAgentOf, trialAcpDefaultMessage, trialAcpError, trialCancelUnconfirmedCloseMessage, trialConversationSendingMessage,
  trialClaudeError, trialLifecycleBusyMessage, trialStoreSaveFailedMessage, trialWriterBusyMessage,
} from "../lib/agentWireLifecycle";

interface History {
  lease?: string;
  gapThrough?: string;
  boundary: WireHistoryBoundary;
  pages: TrialHistoryPage[];
}

type QuestionAnswer = { text: string; other: boolean; selected?: string[] };
export type TrialQuestionDraft = Record<string, QuestionAnswer>;
const emptyQuestionDraft: TrialQuestionDraft = {};

/** Arrival times are epoch milliseconds. pausedMs counts completed waits; pausedAt marks the current one. */
export type TrialTurnTimes = Record<string, ReplyTiming>;

const recoveryMessages = {
  trial_connection_stopping: "Codex を止めています…",
  trial_connection_lost: "Codex との接続が切れました。最後に送った文や回答は、届いていないことがあります。会話を確かめてから、続きを送ってください。",
  trial_connection_stopped: "Codex との接続が切れたので、止まっています。次に送ると続けられます。",
  trial_connection_unsaved: "この会話は保存される前に切れました。新しい会話で始めてください。",
  trial_connection_stop_failed: "Codex が止まったことを確認できませんでした。「もう一度止めてから続ける」を押しても直らないときは、mycmux を終了して開き直してください。",
  trial_recovery_held: "前の Codex がまだ動いています。「会話を続ける」か「送信」を押すと、前の Codex を止めて続けます。",
  trial_recovery_held_start: "前の Codex が止まったか確認できないため、新しい会話を始められません。PC を再起動してから、mycmux を開いてください。書きかけの文は残っています。",
};

type RecoveryReason = keyof typeof recoveryMessages;
function isRecoveryReason(code: unknown): code is RecoveryReason {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(recoveryMessages, code);
}

interface TrialEntry {
  live?: TrialConversationState;
  recovery?: RecoveryReason;
  recoveryGeneration?: string;
  /** Only a managed Claude conversation with an unconfirmed interrupt can retry its stop. */
  claudeCancel?: { owner: ConversationRef; allocation: string };
  /** The stopped transcript can replace the live view, but resume must still check its thread. */
  retiredClaude?: ConversationRef;
  /** Only an explicit send after the cut can wait for the child to stop. */
  sendAfterStop?: { draft: string; allocation: string };
  /** A switch or disconnection invalidates the previous writer's in-flight operations. */
  accountChange?: symbol;
  /** Visible until this tab's next accepted send. Clearing it must not invalidate the switch. */
  accountNotice?: "changed" | "uncertain";
  acceptedSend?: symbol;
  /** Only the send requested by the person, bound to the resumed writer while it replays the session. */
  sendAfterResume?: { conversation: ConversationRef; draft: string; allocation: string };
  turnTimes?: TrialTurnTimes;
  questionDrafts?: Record<string, TrialQuestionDraft>;
  ownsLive?: boolean;
  stopped?: boolean;
  rollout?: "pending" | "missing";
  /** Only an explicit send refused by the owner of this thread can authorize a replacement. */
  replaceMissing?: { threadId: string; allocation: string };
  statusFailed?: boolean;
  transcriptUnreadable?: boolean;
  legacyCodex?: LegacyCodex;
  terminalOpen?: boolean;
  draft?: string;
  draftDirty?: boolean;
  draftRevision?: symbol;
  hasHistory?: boolean;
  /** A conversation whose child is not running: its saved transcript, as rows (C3a step 6). A live one has them in `live`. */
  savedRows?: TrialItem[];
  verifiedVersion?: boolean;
  busy?: boolean;
  /** This stopped conversation is being continued. */
  starting?: boolean;
  closing?: boolean;
  /** The close was confirmed and the screen waits for Codex to unload the conversation. */
  closeRunning?: boolean;
  pendingClose?: string;
  checking?: boolean;
  error?: string;
  history?: History;
  historyChanged?: boolean;
  historyLoading?: boolean;
  historyError?: string | typeof compressedHistory;
  historyRequest?: { gap: boolean };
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
  /** The agent whose new conversation is being started in a place: its child can take minutes to answer on a busy PC. */
  starting: Record<string, TrialAgent>;
  error?: string;
}

export const useTrialConversationStore = create<TrialWindowState>(() => ({
  tabs: [], closed: null, ready: false, entries: {}, selection: {}, starting: {},
}));

export const trialTerminalNote = "端末でも開いています。端末側を閉じるまで、ここからは送れません。";

const emptyEntry: TrialEntry = {};
const emptyTabs: AgentWireTabProjection[] = [];
const watchers = new Map<string, number>();
const statusRequests = new Map<string, number>();
// The notices the window heard last, with the time each one came: a notice that waits for a status read to end is
// applied later, and the time of a turn is when its notice came, not when it was applied (F1A3-19).
const notices: { notice: WireNotice; at: number }[] = [];
type DraftTimer = ReturnType<typeof setTimeout>;
const draftTimers = new Map<string, { idle: DraftTimer; limit?: DraftTimer }>();
const draftWrites = new Map<string, Promise<void>>();
const draftCloseHolds = new Map<string, number>();
// The operation id of a start that is not done yet: one per place and agent, so a start of one agent that failed (and kept its
// id, which Rust holds a record for) is not asked again as another agent's start (C3a step 6).
const startOperations = new Map<string, { id: string; busy: boolean }>();
let windowRequest = 0;
let windowUsers = 0;
let disconnect: (() => void) | undefined;

function placementKey(place: AgentWirePlace): string {
  return JSON.stringify([place.workspaceId, place.paneId]);
}

const state = () => useTrialConversationStore.getState();
/** The agent of a tab the window shows (undefined: Codex's, or a tab that is gone). */
const agentOfTab = (tab: string): TrialAgent | undefined => state().tabs.find(row => row.tabId === tab)?.agent;
const getEntry = (tab: string) => state().entries[tab] ?? emptyEntry;

function changeEntry(tab: string, patch: Partial<TrialEntry>) {
  useTrialConversationStore.setState(current => ({ entries: { ...current.entries, [tab]: { ...getEntry(tab), ...patch } } }));
}

export function selectTrialTab(place: AgentWirePlace, tab?: string) {
  const key = placementKey(place);
  if (state().selection[key] === (tab ?? "")) return;
  useTrialConversationStore.setState(current => ({ selection: { ...current.selection, [key]: tab ?? "" } }));
}

function showStarting(place: AgentWirePlace, agent?: TrialAgent) {
  useTrialConversationStore.setState(current => {
    const { [placementKey(place)]: _done, ...rest } = current.starting;
    return { starting: agent ? { ...rest, [placementKey(place)]: agent } : rest };
  });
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

export function useTrialStarting(place: AgentWirePlace) {
  return useTrialConversationStore(current => current.starting[placementKey(place)]);
}

export const trialStartingNote = (agent: TrialAgent) =>
  `${trialAgentNames[agent]} の会話を始めています… 最初の応答まで 1 分以上かかることがあります。`;

/** What a conversation does now: its own live state, or the tab list's until that was read. */
export function trialTabActivity(entry: TrialEntry | undefined, tab: AgentWireTabProjection): AgentWireTabProjection["activity"] {
  if (entry?.ownsLive && entry.live) {
    // Notices add and take away the cards, not the activity: a card is what waits for an answer.
    const { activity, pending, activeTurnId } = entry.live.status;
    if (activity === "unknown" || activity === "closing") return activity;
    if (pending.length) return "awaitingAnswer";
    return activity !== "awaitingAnswer" ? activity : activeTurnId ? "turning" : "ready";
  }
  return entry?.stopped ? "stopped" : tab.activity;
}

export function useTrialTabs() {
  return useTrialConversationStore(current => agentWireTrialBoot() ? current.tabs : emptyTabs);
}

const codexLoginRequired = "Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。";
// A fresh start has no tab yet whose accountChange could invalidate a late reply.
let codexAccount = Symbol();
let claudeAccount = Symbol();

function beginTrialAction(tab: string) {
  const error = getEntry(tab).error;
  changeEntry(tab, { busy: true, error: error === codexLoginRequired ? error : undefined });
}

function clearCodexSignIn(tab?: string) {
  if (state().error === codexLoginRequired) useTrialConversationStore.setState({ error: undefined });
  if (tab && getEntry(tab).error === codexLoginRequired) changeEntry(tab, { error: undefined });
}

/**
 * The words for a refusal. `agent` is the conversation's agent when the caller has it; without it the end of the code
 * (`_gemini`, `_grok`) says it, and without that the words are Codex's, as they always were. `replaying`: the conversation
 * is reading its saved turns (a send that finds it busy says so).
 */
export function trialError(error: unknown, agent?: TrialAgent, replaying = false): string {
  const code = error instanceof Error ? error.message : String(error);
  const switching = trialAccountSwitchingMessage(code);
  if (switching) return switching;
  if (code.includes(TRIAL_CONVERSATION_SENDING)) return trialConversationSendingMessage;
  if (code.includes(TRIAL_LIFECYCLE_BUSY)) return trialLifecycleBusyMessage;
  if (code.includes(TRIAL_STORE_SAVE_FAILED) || code.includes("trial_close_save_failed")) return trialStoreSaveFailedMessage;
  // A close that could not tell the turn was interrupted (C3a step 5b): the same words for a tab, a window or a place.
  // Only the ACP conversations return it (Codex never does), so a Codex tab's words stay what they were.
  if ((!agent || agent === "gemini" || agent === "grok") && code.includes("trial_cancel_unconfirmed")) return trialCancelUnconfirmedCloseMessage;
  const claude = trialAgentIsClaudePort(agent)
    || (!agent && (code.startsWith("trial_claude_") || /_claude(-codex)?$/.test(code)));
  const port = agent === "claude-codex" || (!agent && code.endsWith("_claude-codex")) ? "claude-codex" : "claude";
  if (claude) {
    if (code === "trial_claude_transcript_unreadable") return "会話のコピーを読み取れません。書きかけの文はこのタブに残ります。";
    if (isRecoveryReason(code)) return recoveryMessages[code].replaceAll("Codex", trialAgentNames[port]);
    const reason = trialClaudeError(code, port);
    if (reason) return reason;
  }
  if ((!agent || agent === "codex") && code.includes("trial_thread_active_writer")) {
    return trialTerminalNote;
  }
  if (code.includes("trial_resume_refused")) {
    return trialAgentNames[agent ?? "codex"] + " が会話の再開を断りました。前の会話と書きかけの文は残っています。";
  }
  const acp = trialAcpAgentOf(agent, code);
  // DESIGN-C3 §3.2 (C3g step 4): the numbers come from Rust's capacity check.
  const memory = /trial_memory_short:(\d+)/.exec(code);
  if (memory) return "空きメモリが足りません (あと約 " + memory[1] + " MB 要ります)。ほかの会話やアプリを閉じてから、もう一度お試しください。";
  const limit = /trial_conversation_limit_(claude|acp):(\d+)/.exec(code);
  if (limit) {
    return (limit[1] === "claude" ? "同時に開ける Claude と claude-codex の会話は、合わせて " : "同時に開ける Gemini と Grok の会話は、合わせて ")
      + limit[2] + " 件までです。ほかの会話を閉じてから、もう一度お試しください。";
  }
  // Review SB2-09: every writer of the conversation view is in use.
  const writers = /trial_writers_full:(\d+)/.exec(code);
  if (writers) return "同時に開ける会話は " + writers[1] + " 件までです。ほかの会話を閉じてから、もう一度お試しください。";
  // Gemini and Grok: every refusal that names an agent is said with its name, before the sentences that name Codex.
  const acpWords = acp ? trialAcpError(code, acp, replaying) : undefined;
  if (acpWords) return acpWords;
  if (!acp && code.includes("trial_store_capacity")) return "会話の記録が上限に達しました。文を短くするか、ほかの会話を閉じてから、もう一度お試しください。";
  if (!acp && code.includes("trial_native_cli_not_open")) return "この環境では、会話の表示から Codex をまだ起動できません。";
  if (code.includes("trial_cwd_unavailable")) return "作業フォルダを開けません。フォルダを確認してから続けてください。";
  if (!acp && code.includes("trial_cli_version_unverified")) return "この版の Codex では、操作を許可できるか確認できません。";
  if (code.includes("trial_answer_pending")) return "先に承認の依頼や質問に応答してください。";
  if (code.includes("trial_history_boundary_changed")) return "保存された履歴の範囲が変わりました。先頭から読み直してください。";
  if (code.includes("trial_history")) return "会話の履歴を確認できませんでした。";
  if (code.includes("trial_close_targets_changed")) return "閉じる間に、閉じるタブが変わりました。残ったタブを確かめてから、もう一度閉じてください。";
  if (code.includes("trial_close_confirmation_expired")) return "確認の画面を開いてから時間がたちました。もう一度閉じてください。";
  if (code.includes("trial_close_lost")) return "前の閉じる処理を続けられなくなりました。会話の状態を確かめてから、もう一度閉じてください。";
  if (code.includes("trial_close_changed")) return "閉じる準備の間に、このウィンドウのタブが変わりました。少し待ってから、もう一度閉じてください。";
  if (code.includes("trial_close")) return "タブの停止を確認できません。会話の状態を確認してから閉じてください。";
  if (code.includes("trial_place") || code.includes("trial_document") || code.includes("trial_conversation_reference")) {
    return "タブの表示場所が変わりました。表示を確認してから操作してください。";
  }
  if (!acp && code.includes("trial_legacy_codex")) return "前の版の mycmux で始めた会話なので、ここでは続けられません。";
  if (!acp) {
    if (code.includes("trial_store_unconfirmed")) {
      return "会話の表示の記録を保存できませんでした。書きかけの文があれば、ほかの場所に写してから、mycmux を起動し直してください。";
    }
    if (code.includes("trial_store_unavailable")) return "会話の表示の記録を読み取れません。mycmux を起動し直してください。";
    if (code.includes("trial_writer_busy")) return trialWriterBusyMessage;
  }
  if (claude) return `${trialAgentNames[port]} の操作結果を確認できませんでした。会話と書きかけの文は残っています。`;
  if (!acp && (code.includes("trial_cli_not_found") || code.includes("trial_cli_path_unavailable"))) {
    return "Codex を見つけられません。端末で codex が起動するか確認してください。";
  }
  if (!acp && isRecoveryReason(code)) return recoveryMessages[code];
  if (!acp && code.includes("trial_recovery_held_start")) return recoveryMessages.trial_recovery_held_start;
  if (!acp && code.includes("trial_recovery_held")) return recoveryMessages.trial_recovery_held;
  if (!acp && (code.includes("trial_process") || code.includes("trial_recovery") || code.includes("trial_connection"))) {
    return "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。";
  }
  if (!acp && code.includes("trial_account_unverified")) {
    return "Codex のログインの状態を確認できませんでした。端末で codex を開いて、ログインを確かめてください。書きかけの文は残っています。";
  }
  if (!acp && (code.includes("trial_login_required") || code.includes("not logged in") || code.includes("authentication"))) {
    return codexLoginRequired;
  }
  return acp ? trialAcpDefaultMessage(acp) : "Codex の操作結果を確認できませんでした。会話と書きかけの文は残っています。";
}

/** Why a window with conversations stayed open. A reason nothing here can name is not said as one agent's operation. */
export function trialWindowCloseError(error: unknown): string {
  const reason = trialError(error);
  return "ウィンドウを閉じられませんでした。" + (reason === trialError("") ? "少し待ってから、もう一度閉じてください。" : reason);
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

function isRetryableSaveError(error: unknown): boolean {
  return (error instanceof Error ? error.message : error) === TRIAL_STORE_SAVE_FAILED;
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
    for (const prior of state().tabs) {
      const next = result.tabs.find(item => item.tabId === prior.tabId && item.allocation === prior.allocation);
      const row = getEntry(prior.tabId);
      if (next) {
        // Retire the old pane's automatic read before the new pane checks the same subscription.
        if (row.historyRequest?.gap && placementKey(next.place) !== placementKey(prior.place)) changeEntry(prior.tabId, idleHistory);
        continue;
      }
      if (row.history || row.historyLoading || row.historyError) {
        changeEntry(prior.tabId, { ...idleHistory, history: undefined, historyChanged: false, historyError: undefined });
      }
    }
    useTrialConversationStore.setState({ tabs: result.tabs, closed: result.closedTab, selection, dashboardTabId,
      ready: true, refreshing: false, placementError: undefined });
    for (const tab of result.tabs) {
      const row = getEntry(tab.tabId);
      // A new layout ends the notices of every conversation read before it. One that is not on the screen is read
      // again while it works, while a send waits for it, or when the list says something else.
      if (watchers.has(tab.tabId) || row.sendAfterResume || trialTabActivity(row, tab) !== tab.activity
        || (row.ownsLive && ["sending", "turning", "awaitingAnswer"].includes(tab.activity))) void syncTrialConversation(tab.tabId);
    }
    const present = new Set(result.tabs.map(({ tabId }) => tabId));
    for (const [tabId, row] of Object.entries(state().entries)) {
      if (row.pendingClose && !row.busy && !present.has(tabId)) void settleVanishedClose(tabId, row.pendingClose);
    }
    return true;
  } catch (error) {
    // A temporary file lock cannot invalidate a placement already published by this window.
    // Commands still verify the document, placement and writer in Rust.
    if (id === windowRequest && state().ready && isRetryableSaveError(error)) {
      useTrialConversationStore.setState({ refreshing: false });
    } else if (id === windowRequest) useTrialConversationStore.setState({
      ready: false, refreshing: false, placementError: "タブの表示場所と閉じた履歴を確認できませんでした。",
    });
    return false;
  }
}

/** The next save may proceed after a switch, a send or a close finishes. */
const passingWords = new Set<string | undefined>([
  ...Object.keys(TRIAL_ACCOUNT_SWITCHING).map(code => trialAccountSwitchingMessage(code)), trialConversationSendingMessage, trialLifecycleBusyMessage,
]);

interface AccountChange { agent: string; uncertain?: boolean }

/** Keep the visible rows, drafts and selections, but retire the writer's rights and usage now. */
function retireWriter(row: TrialEntry): Partial<TrialEntry> {
  const live = row.live && { ...row.live, rateLimits: undefined, error: undefined,
    status: { ...row.live.status, tokenUsage: null, pending: [], activeTurnId: null } };
  return { live, ownsLive: false, stopped: true, checking: false, error: undefined, rollout: undefined,
    replaceMissing: undefined, transcriptUnreadable: undefined,
    accountChange: Symbol(), sendAfterResume: undefined, sendAfterStop: undefined, recovery: undefined, recoveryGeneration: undefined,
    claudeCancel: undefined,
    ...idleHistory, historyError: undefined, history: row.history && { ...row.history, lease: undefined },
    turnTimes: retainedTurnTimes(row.turnTimes),
    historyChanged: !!row.history?.pages.length, questionDrafts: undefined, verifiedVersion: undefined };
}

interface CodexRecoveryNotice { generation: string; phase: "stopping" | "stopped" | "failed"; tabs: string[] }

function onCodexRecovery({ generation, phase, tabs }: CodexRecoveryNotice) {
  const affected = new Set(tabs);
  for (const { tabId, agent } of state().tabs) {
    if (!affected.delete(tabId) || (agent && agent !== "codex")) continue;
    const row = getEntry(tabId);
    const owner = row.live?.status.conversation;
    if (row.legacyCodex || (row.ownsLive && owner?.generation !== generation)) continue;
    const same = row.recoveryGeneration === generation;
    // A held child looks resumable, but its first real stop can be part of that very resume.
    if (same && row.stopped && row.recovery !== "trial_recovery_held") continue;
    // Invalidate a read even if the tab was already checking when the child disappeared.
    statusRequests.set(tabId, (statusRequests.get(tabId) ?? 0) + 1);
    changeEntry(tabId, { ...(same ? {} : retireWriter(row)), stopped: false, checking: false,
      recoveryGeneration: generation, recovery: phase === "failed" ? "trial_connection_stop_failed" : "trial_connection_stopping",
      ...(phase === "failed" ? { sendAfterStop: undefined } : {}) });
    // The status supplies each tab's own reason and whether Codex had saved a thread number.
    if (phase !== "stopping") void syncTrialConversation(tabId);
  }
  // A start can lose its connection before its new tab was projected.
  if (affected.size) void refreshTrialWindow();
}

/** A Claude child owns one conversation. Do not retire siblings or replace a newer owner. */
function onClaudeRecovery({ generation, phase, tabs }: CodexRecoveryNotice) {
  const affected = new Set(tabs);
  for (const { tabId, agent } of state().tabs) {
    if (!affected.delete(tabId) || !trialAgentIsClaudePort(agent)) continue;
    const row = getEntry(tabId);
    const owner = row.live?.status.conversation ?? row.retiredClaude;
    if (owner && owner.generation !== generation) continue;
    if (!row.ownsLive && (row.accountNotice && !row.recovery && !row.claudeCancel
      || row.recoveryGeneration && row.recoveryGeneration !== generation)) continue;
    const same = row.recoveryGeneration === generation;
    if (same && (row.stopped || (row.recovery === "trial_connection_stop_failed" && phase === "stopping"))) continue;
    statusRequests.set(tabId, (statusRequests.get(tabId) ?? 0) + 1);
    const issue = row.live?.error;
    const specific = issue && issue.startsWith("trial_claude_") && issue !== "trial_claude_disconnected";
    changeEntry(tabId, { ...(same ? {} : retireWriter(row)), retiredClaude: owner,
      error: specific ? trialError(issue, agent) : afterClaudeInterrupt(row),
      stopped: false, checking: false, recoveryGeneration: generation,
      recovery: phase === "failed" ? "trial_connection_stop_failed" : "trial_connection_stopping",
      // A late acknowledgement from the old writer cannot erase an unconfirmed draft.
      ...(row.busy && row.draft ? { draftDirty: true } : {}),
      ...(phase === "failed" ? { sendAfterStop: undefined } : {}) });
    if (phase !== "stopping") void syncTrialConversation(tabId);
  }
  if (affected.size) void refreshTrialWindow();
}

function accountChanged(change: AccountChange) {
  if (change.agent === "claude") claudeAccount = Symbol();
  if (change.agent === "codex") {
    codexAccount = Symbol();
    clearCodexSignIn();
  }
  const affected = state().tabs.filter(tab => (tab.agent ?? "codex") === change.agent).map(tab => tab.tabId);
  const conversations = affected.flatMap(tab => getEntry(tab).live?.status.conversation ?? []);
  for (let index = notices.length - 1; index >= 0; index -= 1) {
    if (conversations.some(conversation => belongsToConversation(notices[index]!.notice, conversation))) notices.splice(index, 1);
  }
  const entries = { ...state().entries };
  for (const tab of affected) {
    statusRequests.set(tab, (statusRequests.get(tab) ?? 0) + 1);
    const row = getEntry(tab);
    entries[tab] = { ...row, ...retireWriter(row), accountNotice: change.uncertain === true ? "uncertain" : "changed",
      ...(change.agent === "claude" && row.busy && row.draft ? { draftDirty: true } : {}) };
  }
  useTrialConversationStore.setState({ entries });
  for (const [tab, row] of Object.entries(state().entries)) {
    if (row.draftDirty && !draftWrites.has(tab)) scheduleDraft(tab);
  }
}

function resumeRefusal(notice: WireNotice) {
  return notice.kind === "error" && !notice.willRetry &&
    ["trial_resume_refused", "trial_login_required_gemini", "trial_login_required_grok"].includes(notice.message);
}

function claudeResumeFailure(notice: WireNotice): string | undefined {
  if (notice.kind !== "error" || notice.willRetry) return;
  const code = notice.code ?? notice.message;
  if (code.startsWith("trial_claude_resume_") || code === "trial_login_required_claude"
    || code === "trial_login_required" || code === "trial_resume_refused") return code;
}

function onNotice(notice: WireNotice) {
  if (!notice.subscriptionId || !notice.threadId) return;
  const at = Date.now();
  notices.push({ notice, at });
  if (notices.length > 256) notices.shift();
  const tab = state().tabs.find(({ tabId }) => {
    const row = getEntry(tabId);
    return row.ownsLive && row.live && belongsToConversation(notice, row.live.status.conversation);
  });
  // An unconfirmed interrupt retires the writer. A late completion can ask for
  // a fresh status, but only that status can give this tab its writer back.
  if (!tab && notice.kind === "turnCompleted") {
    const pending = state().tabs.find(({ agent, allocation, tabId }) => {
      const cancel = getEntry(tabId).claudeCancel;
      return trialAgentIsClaudePort(agent) && cancel?.allocation === allocation && belongsToConversation(notice, cancel.owner);
    });
    if (pending) void syncTrialConversation(pending.tabId);
  }
  if (!tab) return;
  const row = getEntry(tab.tabId);
  const live = row.live!;
  if (BigInt(notice.sequence) <= BigInt(live.status.sequence)) return;
  // The completion can also overtake the first read of the unconfirmed state.
  if (trialAgentIsClaudePort(tab.agent) && notice.kind === "turnCompleted" && live.status.activity === "unknown") {
    void syncTrialConversation(tab.tabId);
    return;
  }
  // A rejected session/load releases its live subscription, even when an earlier status read is in flight.
  const refusal = trialAgentIsClaudePort(tab.agent) ? claudeResumeFailure(notice) : undefined;
  if (notice.kind === "error" && (refusal || resumeRefusal(notice))) {
    changeEntry(tab.tabId, { ...(refusal ? { ...retireWriter(row), retiredClaude: live.status.conversation,
      recoveryGeneration: live.status.conversation.generation, draftDirty: !!row.draft || row.draftDirty } : {}),
      sendAfterResume: undefined, error: trialError(refusal ?? notice.message, tab.agent) });
    void syncTrialConversation(tab.tabId);
    return;
  }
  const updated = applyTrialNotice(live, notice);
  if (updated === live) {
    if (!row.checking) void syncTrialConversation(tab.tabId);
    return;
  }
  changeEntry(tab.tabId, { live: updated, questionDrafts: keepQuestionDrafts(row, updated),
    turnTimes: noteTurnTimes(row.turnTimes, notice, updated, at) });
  // Deltas on the same first row cannot create a gap. A status check on return must still check it.
  if (updated.omitted && updated.items !== live.items
    && (!live.omitted || updated.items[0]?.id !== live.items[0]?.id)) recoverHistoryGap(tab.tabId);
  if ((trialConnectionLost(notice) && !row.checking) || (notice.kind === "replayEnded" && row.sendAfterResume)) {
    void syncTrialConversation(tab.tabId);
  }
}

/** A snapshot cannot timestamp events we did not hear. Only carry a running clock across a
 * refresh of the same subscription if the wait state still agrees. Keep finished rows of the same thread. */
function retainedTurnTimes(times: TrialTurnTimes | undefined, live?: TrialConversationState, before?: TrialConversationState) {
  if (!times) return;
  const status = live?.status;
  if (status && before && before.status.conversation.threadId !== status.conversation.threadId) return;
  const active = status?.activity === "unknown" ? null : status?.activeTurnId;
  const shown = live && trialTurnsOf(live.items);
  const same = !before || sameSubscription(before.status.conversation, status?.conversation);
  const kept = Object.entries(times).filter(([id, time]) => time.end !== undefined
    ? (!shown || shown.has(id)) && active !== id
    : id === active && same && (time.pausedAt !== undefined) === !!status?.pending.length);
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** Use the arrival time, including when a notice waited for a status read. Multiple overlapping
 * requests pause once, from the first card until the last answer. No clock runs in the store. */
function noteTurnTimes(
  old: TrialTurnTimes | undefined, notice: WireNotice, live: TrialConversationState, at: number,
): TrialTurnTimes | undefined {
  if (trialConnectionLost(notice)) return retainedTurnTimes(old);
  const started = notice.kind === "turnStarted";
  const completed = notice.kind === "turnCompleted";
  const card = notice.kind === "approval" || notice.kind === "question" || notice.kind === "requestResolved";
  if (!started && !completed && !card) return old;
  const turn = notice.turnId ?? (card ? live.status.activeTurnId : null);
  if (!turn || isTrialReplayTurn(turn) || (card && turn !== live.status.activeTurnId)) return old;
  const time = old?.[turn];
  if (started) {
    if (time?.start !== undefined) return old;
    const initial = live.status.pending.length ? { start: at, pausedAt: at } : { start: at };
    return retainedTurnTimes({ ...old, [turn]: initial }, live);
  }
  if (!old || time?.start === undefined || time.end !== undefined) return old;
  const { start, pausedAt, pausedMs } = time;
  if (at < (pausedAt ?? start + (pausedMs ?? 0))) {
    // A backward clock jump makes the duration unknowable.
    return Object.fromEntries(Object.entries(old).filter(([id]) => id !== turn));
  }
  if (card && live.status.pending.length) {
    return pausedAt !== undefined ? old : { ...old, [turn]: { ...time, pausedAt: at } };
  }
  if (!completed && pausedAt === undefined) return old;
  const waited = pausedAt === undefined ? pausedMs : (pausedMs ?? 0) + (at - pausedAt);
  const next = { start, ...(waited !== undefined ? { pausedMs: waited } : {}), ...(completed ? { end: at } : {}) };
  const times = { ...old, [turn]: next };
  return completed ? retainedTurnTimes(times, live) : times;
}

/**
 * A message that came by a status read, not as a notice, remembers how many blocks it had (F1A2-07); so does one the
 * read made longer than the view had it, and the view takes the blocks up to that count as seen (F1A3-12).
 */
function stampRestored(live: TrialConversationState, before: TrialConversationState | undefined): TrialConversationState {
  const known = new Map(before?.items.map(item => [item.id, item]));
  let changed = false;
  const items = live.items.map(item => {
    if (item.role !== "assistant" || item.complete || known.get(item.id)?.text === item.text) return item;
    changed = true;
    return { ...item, restoredBlocks: parseMarkdown(item.text).length };
  });
  return changed ? { ...live, items } : live;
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
    const listener = listen<WireNotice | { accountChanged: AccountChange } | { codexRecovery: CodexRecoveryNotice }
      | { claudeRecovery: CodexRecoveryNotice }
      | { accountDrafts: { operation: string; action: "flush" | "release"; quit?: boolean } }>("mycmux://agent-wire-notice", ({ payload }) => {
      if (!active) return;
      if ("codexRecovery" in payload) {
        onCodexRecovery(payload.codexRecovery);
        return;
      }
      if ("claudeRecovery" in payload) {
        onClaudeRecovery(payload.claudeRecovery);
        return;
      }
      if ("accountDrafts" in payload) {
        const { operation, action, quit } = payload.accountDrafts;
        if (action === "flush") void flushAccountDrafts(operation, quit);
        else releaseAccountDrafts(operation, quit);
        return;
      }
      if ("accountChanged" in payload) {
        accountChanged(payload.accountChanged);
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

// Keep the old order, including the anchors of web searches and other unsaved actions.
// Only combineTrialHistory joins the two sources, even during a change of owner.
function retainedTail(live: TrialConversationState) {
  return { ...live, error: undefined, items: live.items.map(item => ({ ...item, position: "0" })) };
}

function beforeResume(row: TrialEntry, replay: boolean, claude: boolean): TrialConversationState | undefined {
  if ((!row.accountChange && (claude || !row.stopped)) || row.ownsLive || !row.live) return row.live;
  if (replay) return undefined;
  return retainedTail(row.live);
}

// This second read can take seconds. Only the recording check belongs to it, never the draft or writer.
async function checkStoppedRollout(tab: string, id: number, old: TrialEntry, opening: boolean) {
  const target = state().tabs.find(item => item.tabId === tab);
  if (!target) return;
  const { allocation, place: { workspaceId, paneId } } = target;
  const generation = agentWireTrialBoot()?.generation;
  let missing = false;
  let refused = false;
  let failed = false;
  try {
    const status = await readTrialConversation(tab, undefined, true);
    if ("conversation" in status || status.tabId !== tab || status.activity !== "stopped") return;
    missing = status.reason === "trial_codex_rollout_missing";
    refused = status.reason === "trial_resume_refused";
  } catch (error) {
    // A new layout can retire this slow read before its placement notice reaches the window.
    const reason = error instanceof Error ? error.message : error;
    if (reason === "trial_conversation_not_found" || reason === "trial_placement_unconfirmed") return;
    failed = true;
  }
  const row = getEntry(tab);
  if (statusRequests.get(tab) !== id || !watchers.has(tab) || row.rollout !== "pending" || !row.stopped || row.closing
    || !state().ready || state().accountSwitch || generation !== agentWireTrialBoot()?.generation
    || !state().tabs.some(item => item.tabId === tab && item.allocation === allocation
      && item.place.workspaceId === workspaceId && item.place.paneId === paneId)) return;
  if (failed && !row.busy) {
    statusReadFailed(tab);
    return;
  }
  changeEntry(tab, { rollout: missing ? "missing" : undefined,
    ...(refused && !row.error && !row.busy ? { error: trialError("trial_resume_refused", "codex") } : {}) });
  if (!missing) autoHistory(tab, old, opening, false);
}

function afterClaudeInterrupt(row: TrialEntry) {
  const own = (["claude", "claude-codex"] as const).some(agent => row.error === trialError("trial_cancel_unconfirmed", agent));
  return row.claudeCancel && own ? undefined : row.error;
}

function replacedClaudeOwner(old: ConversationRef, next?: ConversationRef) {
  return !!next && next.tabId === old.tabId && next.threadId === old.threadId && !sameSubscription(old, next);
}

function statusReadFailed(tab: string) {
  const row = getEntry(tab);
  changeEntry(tab, { statusFailed: true, ownsLive: false, stopped: false, checking: false,
    recovery: row.recovery === "trial_recovery_held_start" ? row.recovery : undefined,
    rollout: undefined, replaceMissing: undefined, ...idleHistory, turnTimes: retainedTurnTimes(row.turnTimes),
    sendAfterResume: undefined, sendAfterStop: undefined });
}

export async function retryTrialStatus(tab: string) {
  const row = getEntry(tab);
  if (!row.statusFailed || row.busy || row.checking || row.closing || !state().ready || state().accountSwitch) return;
  changeEntry(tab, { statusFailed: false });
  await syncTrialConversation(tab, true);
}

async function syncTrialConversation(tab: string, opening = false, sent?: string): Promise<void> {
  // Layout updates and repeated stop notices must not retry a failed read on the user's behalf.
  if (getEntry(tab).statusFailed) return;
  const id = (statusRequests.get(tab) ?? 0) + 1;
  statusRequests.set(tab, id);
  changeEntry(tab, { checking: true });
  try {
    const before = getEntry(tab);
    const saving = before.draftDirty || draftWrites.has(tab);
    const status = await readTrialConversation(tab, before.ownsLive ? before.live?.status.sequence : undefined);
    const target = state().tabs.find(t => t.tabId === tab);
    if (statusRequests.get(tab) !== id || !target) return;
    const old = getEntry(tab);
    // A save can finish while the status snapshot is still on its way.
    const draft = saving || old.draftDirty || before.draftRevision !== old.draftRevision || (sent !== undefined && status.draft === sent)
      ? old.draft : status.draft;
    const claude = trialAgentIsClaudePort(target.agent);
    if ("conversation" in status) {
      const late = sameSubscription(old.claudeCancel?.owner, status.conversation);
      if (old.claudeCancel && (!claude || target.allocation !== old.claudeCancel.allocation
        || (!late && !replacedClaudeOwner(old.claudeCancel.owner, status.conversation)))) {
        changeEntry(tab, { checking: false, error: trialError("trial_claude_session_mismatch", target.agent) });
        return;
      }
      const retired = old.live?.status.conversation ?? old.retiredClaude;
      if (claude && !old.ownsLive && retired && retired.threadId !== status.conversation.threadId) {
        changeEntry(tab, { checking: false, sendAfterResume: undefined, error: trialError("trial_claude_session_mismatch", target.agent) });
        return;
      }
      if (old.recoveryGeneration === status.conversation.generation
        || (late && (status.activity !== "ready" || status.activeTurnId || status.pending.length))
        || (claude && !late && !old.ownsLive && old.accountChange && sameSubscription(retired, status.conversation))) {
        changeEntry(tab, { checking: false });
        return;
      }
      // An ACP load carries its own saved rows or a replay. Do not duplicate the stopped writer's rows.
      const codex = (agentOfTab(tab) ?? "codex") === "codex";
      const replayed = !!status.transcript?.length || status.replaying === true
        || [...status.snapshotText, ...status.snapshotNotices].some(row => isTrialReplayTurn(row.turnId));
      const previous = beforeResume(old, replayed, claude);
      let live = stampRestored(reconcileTrialConversation(previous, status), previous);
      if (claude && status.activity === "ready" && live.error === "trial_connection_unconfirmed") {
        live = { ...live, error: undefined };
      }
      let times = retainedTurnTimes(old.turnTimes, live, old.live);
      let refused = false;
      for (const heard of notices) {
        // A refusal can arrive before the first status and already be covered by its sequence.
        if (claude && !old.ownsLive && belongsToConversation(heard.notice, live.status.conversation)) {
          const refusal = claudeResumeFailure(heard.notice);
          if (refusal) {
            changeEntry(tab, { checking: false, stopped: true, sendAfterResume: undefined, sendAfterStop: undefined,
              recoveryGeneration: live.status.conversation.generation, error: trialError(refusal, target.agent) });
            return;
          }
        }
        const applied = applyTrialNotice(live, heard.notice);
        if (applied === live) continue;
        if (resumeRefusal(heard.notice)) refused = true;
        times = noteTurnTimes(times, heard.notice, applied, heard.at);
        live = applied;
      }
      const sameHistory = old.history?.boundary?.subscriptionId === live.status.conversation.subscriptionId;
      const keepPages = (old.accountChange || codex) && (!old.live || old.live.status.conversation.threadId === live.status.conversation.threadId);
      const fresh = codex && old.stopped && status.resumed === false;
      const history = fresh ? undefined : sameHistory ? old.history : keepPages && old.history ? { ...old.history, lease: undefined } : undefined;
      // A new layout gives the same child and thread a new subscription. A send that waits for this very writer follows it.
      const [writer, waiting] = [status.conversation, old.sendAfterResume];
      const renewed = waiting && old.ownsLive && sameSubscription(waiting.conversation, old.live?.status.conversation)
        && sameSubscription({ ...waiting.conversation, subscriptionId: writer.subscriptionId }, writer);
      const newOwner = !old.ownsLive || !sameSubscription(old.live?.status.conversation, live.status.conversation);
      changeEntry(tab, { live, turnTimes: times, ownsLive: true, stopped: false, rollout: undefined, hasHistory: status.hasHistory, history,
        replaceMissing: undefined, transcriptUnreadable: undefined,
        recovery: undefined, recoveryGeneration: undefined, sendAfterStop: undefined, retiredClaude: undefined, claudeCancel: undefined,
        ...(old.claudeCancel ? { error: afterClaudeInterrupt(old) } : {}),
        terminalOpen: status.terminalOpen, verifiedVersion: status.verifiedVersion, questionDrafts: keepQuestionDrafts(old, live),
        ...(newOwner ? { ...idleHistory, historyError: undefined, historyChanged: !!history && !sameHistory } : {}),
        ...(renewed ? { sendAfterResume: { ...waiting, conversation: writer } } : {}),
        savedRows: undefined, draft, checking: false });
      // The refusal may have arrived between the start reply and the first status read.
      if (refused && old.sendAfterResume) {
        changeEntry(tab, { sendAfterResume: undefined });
        await syncTrialConversation(tab);
        return;
      }
    } else {
      const known = old.ownsLive ? old.live?.status.conversation
        : old.claudeCancel && old.claudeCancel.allocation === target.allocation ? old.claudeCancel.owner : undefined;
      // A destination window learns the interrupted owner from its authorized status read.
      // Rust gives the same child a new subscription when the tab's place changes.
      const owner = status.cancelOwner ?? known;
      const claudeCancel = claude && status.tabId === tab && status.activity === "unknown"
        && status.reason === "trial_cancel_unconfirmed" && status.hasHistory && owner?.tabId === tab
        && owner.threadId && owner.subscriptionId && owner.generation
        && (!known || (known.tabId === owner.tabId && known.threadId === owner.threadId && known.generation === owner.generation))
        && (status.recoveryGeneration === undefined ? !!known : status.recoveryGeneration === owner.generation)
        ? { owner, allocation: target.allocation } : undefined;
      const legacy = status.reason === "trial_legacy_codex";
      const recovery = claude && status.reason === "trial_claude_disconnected" ? "trial_connection_lost"
        : claude && status.reason === `trial_conversation_stop_unconfirmed_${target.agent}` ? "trial_connection_stop_failed"
        : isRecoveryReason(status.reason) ? status.reason
        // A child lost before the first tab binding cannot be named by a per-tab read.
        : old.recovery === "trial_recovery_held_start" && !legacy ? old.recovery : undefined;
      const generation = status.recoveryGeneration ?? old.recoveryGeneration ?? old.live?.status.conversation.generation;
      const newCut = recovery && (!old.recovery || (old.recoveryGeneration && generation !== old.recoveryGeneration));
      const waiting = newCut ? undefined : old.sendAfterStop;
      const unconfirmed = claude && (recovery === "trial_connection_stopping" || recovery === "trial_connection_stop_failed");
      const stopped = !unconfirmed && (status.activity === "stopped" || recovery === "trial_recovery_held");
      const transcriptUnreadable = claude && status.reason === "trial_claude_transcript_unreadable";
      const replaceMissing = !newCut && old.draft === draft && old.replaceMissing?.allocation === target.allocation
        ? old.replaceMissing : undefined;
      const missing = status.reason === "trial_codex_rollout_missing" || (status.rolloutPending && !!replaceMissing);
      const rollout = stopped && !legacy && (!recovery || recovery === "trial_connection_stopped")
        && (target.agent ?? "codex") === "codex"
        ? missing ? "missing" : status.rolloutPending ? "pending" : undefined
        : undefined;
      // A read started during shutdown also belongs to the old history boundary.
      const cancelHistory = old.ownsLive || (old.historyLoading && !old.stopped && stopped);
      changeEntry(tab, { ...(newCut ? retireWriter(old) : {}),
        ownsLive: false, stopped, rollout, hasHistory: status.hasHistory, claudeCancel, transcriptUnreadable,
        replaceMissing: rollout === "missing" ? replaceMissing : undefined,
        ...(rollout ? { ...idleHistory, historyError: undefined } : {}),
        recovery, recoveryGeneration: recovery ? generation : undefined,
        sendAfterStop: recovery === "trial_connection_stopping" ? waiting : undefined,
        terminalOpen: status.terminalOpen, legacyCodex: status.legacyCodex ?? (legacy ? {} : old.legacyCodex),
        ...(cancelHistory ? { ...idleHistory, history: old.history && { ...old.history, lease: undefined } } : {}),
        turnTimes: retainedTurnTimes(old.turnTimes),
        questionDrafts: undefined, sendAfterResume: undefined,
        ...(claudeCancel ? { retiredClaude: claudeCancel.owner }
          : claude && old.live ? { retiredClaude: old.live.status.conversation } : {}),
        savedRows: claude && !status.transcript?.length ? old.savedRows
          // The reply still running is not in the transcript, and the first of these reads already dropped `live`.
          : savedTranscriptItems(status.transcript, claude ? old.live?.items ?? old.savedRows : undefined, old.live?.omitted),
        ...(status.reason && !legacy && !recovery && !rollout && !transcriptUnreadable ? { error: trialError(status.reason, agentOfTab(tab)) } : {}),
        ...((claude || status.reason) && status.transcript?.length ? { live: undefined } : {}),
        draft, checking: false });
      if (rollout === "pending") void checkStoppedRollout(tab, id, old, opening);
      if (waiting && status.activity === "stopped" && status.hasHistory && watchers.has(tab)
        && (recovery === "trial_connection_stopped" || recovery === "trial_connection_lost")
        && getEntry(tab).draft === waiting.draft
        && state().tabs.some(item => item.tabId === tab && item.allocation === waiting.allocation)) {
        await submitTrialDraft(tab);
      }
    }
    if (statusRequests.get(tab) === id && !("conversation" in status && old.stopped && status.resumed === false)) {
      autoHistory(tab, old, opening, "conversation" in status && status.resumed === true);
      if ("conversation" in status) recoverHistoryGap(tab);
    }
  } catch (error) {
    if (statusRequests.get(tab) === id && isRetryableSaveError(error)) {
      // An exclusive hold may outlast the failed write. Keep the current editor available
      // for a retry, without turning a successful receipt into a send failure.
      changeEntry(tab, { checking: false });
      return;
    }
    if (statusRequests.get(tab) === id) statusReadFailed(tab);
  }
  await finishResumedSend(tab);
}

export function useTrialEntry(tab: string, visible = true) {
  useEffect(() => {
    if (!visible) return;
    const count = watchers.get(tab) ?? 0;
    watchers.set(tab, count + 1);
    if (count === 0) void syncTrialConversation(tab, true);
    return () => {
      const retained = (watchers.get(tab) ?? 1) - 1;
      if (retained === 0) {
        watchers.delete(tab);
        if (getEntry(tab).historyLoading) changeEntry(tab, idleHistory);
        // A send that waits for the conversation to start goes on; one that waits for a stop asks again.
        if (getEntry(tab).sendAfterStop) changeEntry(tab, { sendAfterStop: undefined });
      } else watchers.set(tab, retained);
    };
  }, [tab, visible]);
  return useTrialConversationStore(current => current.entries[tab] ?? emptyEntry);
}

/** Closed or transferred tabs can still have entries in this page's cache. */
export function hasUnsavedTrialInput({ tabs, entries } = state()): boolean {
  return tabs.some(({ tabId }) => {
    const row = entries[tabId];
    return row && (row.draftDirty || row.sendAfterStop || row.sendAfterResume
      || row.questionDrafts && Object.values(row.questionDrafts).some(answers =>
        Object.values(answers).some(answer => answer.text || answer.selected?.length || answer.other)));
  });
}

function cancelWaitingSend(tab: string) {
  const row = getEntry(tab);
  if (row.sendAfterResume || row.sendAfterStop) changeEntry(tab, { sendAfterResume: undefined, sendAfterStop: undefined });
}

export function editTrialDraft(tab: string, draft: string) {
  const row = getEntry(tab);
  if (state().accountSwitch || row.closing || row.legacyCodex) return;
  changeEntry(tab, { draft, draftDirty: true, draftRevision: Symbol(), replaceMissing: undefined,
    sendAfterResume: undefined, sendAfterStop: undefined });
  scheduleDraft(tab);
}

export const TRIAL_DRAFT_SWITCH_RETRY_MS = 2000;

function scheduleDraft(tab: string, retry = false) {
  const pending = draftTimers.get(tab);
  clearTimeout(pending?.idle);
  // An oversized draft stays dirty. A close or account switch still requires a successful save.
  if (trialAgentIsClaudePort(agentOfTab(tab)) && trialClaudeDraftTooLarge(getEntry(tab).draft)) {
    clearTimeout(pending?.limit);
    draftTimers.delete(tab);
    return;
  }
  const flush = () => { void flushTrialDraft(tab).catch(() => {}); };
  // Continuous typing moves the idle timer, never the first edit's deadline.
  draftTimers.set(tab, {
    idle: setTimeout(flush, retry ? TRIAL_DRAFT_SWITCH_RETRY_MS : 400),
    limit: pending?.limit ?? (retry ? undefined : setTimeout(flush, 1000)),
  });
}

function flushTrialDraft(tab: string): Promise<void> {
  const pending = draftTimers.get(tab);
  clearTimeout(pending?.idle);
  clearTimeout(pending?.limit);
  draftTimers.delete(tab);
  const prev = draftWrites.get(tab) ?? Promise.resolve();
  const write = prev.catch(() => {}).then(async () => {
    const row = getEntry(tab);
    if (!row.draftDirty) return;
    const text = row.draft ?? "";
    await saveTrialDraft(tab, text);
    const now = getEntry(tab);
    changeEntry(tab, {
      ...(now.draft === text ? { draftDirty: false } : {}),
      ...(now.error === trialStoreSaveFailedMessage || (now.error !== undefined && passingWords.has(now.error)) ? { error: undefined } : {}),
    });
  });
  draftWrites.set(tab, write);
  return write.catch(error => {
    const words = trialError(error, agentOfTab(tab));
    changeEntry(tab, { error: words });
    // A peer's switch or close may end without notifying this window.
    if (draftWrites.get(tab) === write && passingWords.has(words) && getEntry(tab).draftDirty && !draftTimers.has(tab)
      && state().tabs.some(row => row.tabId === tab)) scheduleDraft(tab, true);
    throw error;
  }).finally(() => {
    if (draftWrites.get(tab) === write) draftWrites.delete(tab);
  });
}

function releaseAccountDrafts(operation: string, quit = false) {
  if (state().accountSwitch !== operation) return;
  useTrialConversationStore.setState({ accountSwitch: undefined });
  if (quit) {
    for (const { tabId } of state().tabs) {
      if (getEntry(tabId).draftDirty) scheduleDraft(tabId);
    }
  }
  // The switch may have stopped a child even when the account stayed the same.
  void refreshTrialWindow();
}

async function flushAccountDrafts(operation: string, quit = false) {
  if (state().accountSwitch) return;
  useTrialConversationStore.setState({ accountSwitch: operation });
  for (const tab of Object.keys(state().entries)) {
    cancelWaitingSend(tab);
    if (getEntry(tab).historyRequest?.gap) changeEntry(tab, idleHistory);
  }
  const tabs = Object.keys(state().entries).filter(tab => getEntry(tab).draftDirty || draftWrites.has(tab));
  const writes = await Promise.allSettled(tabs.map(flushTrialDraft));
  try {
    await acknowledgeAccountDrafts(operation, writes.every(result => result.status === "fulfilled"));
  } catch {
    // Quit holds the editor until the user decides, even if the acknowledgement timed out.
    if (!quit) releaseAccountDrafts(operation);
  }
}

export function markTrialCloseRunning(tabs: string[], running: boolean): void {
  for (const tab of tabs) changeEntry(tab, { closeRunning: running });
}

export async function holdTrialDraftsForClose(tabs: string[], onWindowSaveFailure?: () => void): Promise<() => void> {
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
    changeEntry(tab, { closing: true, sendAfterResume: undefined, sendAfterStop: undefined });
  }
  const writes = await Promise.allSettled(tabs.map(flushTrialDraft));
  const failed = writes.find(result => result.status === "rejected");
  if (failed) {
    if (!onWindowSaveFailure) {
      release();
      throw failed.reason;
    }
    // Only a window close can ask Rust about an unconfirmed stop. Keep editing locked until its decision.
    onWindowSaveFailure();
  }
  return release;
}

/**
 * Starts a conversation of `agent` in the place (Codex when none is named), or continues the stopped one `tab`, whose own
 * agent is used when none is named (C3a step 6). A start that fails after Rust recorded the conversation keeps its operation
 * id for the next try, and shows what went wrong in that conversation's own tab.
 */
export async function openTrialConversation(
  place: AgentWirePlace, tab?: string, agent?: TrialAgent, send?: { draft: string; allocation: string },
): Promise<void> {
  if (!state().ready || state().accountSwitch || (tab && getEntry(tab).closing)) return;
  const before = tab ? getEntry(tab) : undefined;
  if (before?.statusFailed || before?.transcriptUnreadable || before?.legacyCodex || before?.recovery === "trial_connection_unsaved") return;
  const kind = agent ?? (tab ? agentOfTab(tab) : undefined);
  const retry = before?.claudeCancel;
  if (retry && (send || !trialAgentIsClaudePort(kind))) return;
  const codex = (kind ?? "codex") === "codex";
  // Only an explicit start can recheck a previous child that belonged to another tab.
  const recheck = before?.recovery === "trial_recovery_held_start";
  if (recheck && (!codex || send)) return;
  const account = kind === "claude" ? claudeAccount : codexAccount;
  const current = () => tab ? !getEntry(tab).legacyCodex && getEntry(tab).accountChange === before?.accountChange
    && (!retry || (sameSubscription(getEntry(tab).claudeCancel?.owner, retry.owner)
      && state().tabs.some(t => t.tabId === tab && t.agent === kind && t.allocation === retry.allocation)))
    && (!send || state().tabs.some(item => item.tabId === tab && item.allocation === send.allocation))
    : kind === "claude" ? account === claudeAccount : !codex || account === codexAccount;
  if ((trialAgentIsClaudePort(kind) || before?.accountChange) && trialAgentUnavailableReason(agentWireTrialBoot(), kind ?? "codex")) return;
  const key = tab ?? JSON.stringify([placementKey(place), kind ?? "codex"]);
  const existing = startOperations.get(key);
  if (existing?.busy) return;
  // A cut before thread creation leaves a draft-only tab. A later explicit
  // new start needs a fresh allocation; ordinary retries keep their id.
  const unsaved = codex && !tab && existing && state().tabs.some(item =>
    item.allocation === existing.id && getEntry(item.tabId).recovery === "trial_connection_unsaved");
  const operation = existing && !unsaved ? existing : { id: crypto.randomUUID(), busy: false };
  operation.busy = true;
  startOperations.set(key, operation);
  if (!codex || state().error !== codexLoginRequired) useTrialConversationStore.setState({ error: undefined });
  if (tab) {
    beginTrialAction(tab);
    changeEntry(tab, { starting: true });
  } else showStarting(place, kind ?? "codex");
  try {
    if (tab) await flushTrialDraft(tab);
    if (!current() || state().accountSwitch) return;
    const confirmation = before?.replaceMissing;
    const replaceMissingThread = codex && tab && send && confirmation && confirmation.allocation === send.allocation
      && before?.rollout === "missing" && before.draft === send.draft && getEntry(tab).replaceMissing === confirmation
      ? confirmation.threadId : undefined;
    const result = await startTrialConversation(place, operation.id, tab, undefined, kind, replaceMissingThread);
    if (!current() || state().accountSwitch) return;
    const id = result.tabId ?? result.conversation?.tabId ?? tab;
    if (tab && codex && result.reason === "trial_codex_rollout_missing") {
      if (id !== tab || !result.missingThreadId) throw new Error("trial_conversation_reference_stale");
      // Retire any background discovery still pending for this tab. Only a second send may create a thread.
      statusRequests.set(tab, (statusRequests.get(tab) ?? 0) + 1);
      startOperations.delete(key);
      changeEntry(tab, { stopped: true, ownsLive: false, checking: false, rollout: "missing", ...idleHistory,
        ...(recheck ? { recovery: undefined, recoveryGeneration: undefined } : {}),
        historyError: undefined, sendAfterResume: undefined, sendAfterStop: undefined,
        replaceMissing: send && getEntry(tab).draft === send.draft
          ? { threadId: result.missingThreadId, allocation: send.allocation } : undefined });
      return;
    }
    if (tab && (result.reason === "trial_recovery_held_start" || result.reason === "trial_claude_transcript_unreadable")) {
      throw new Error(result.reason);
    }
    if ((result.reason === "trial_login_required" && (!id || tab)) || result.reason === "trial_legacy_codex") {
      throw new Error(result.reason);
    }
    const resumedClaude = retry?.owner ?? (trialAgentIsClaudePort(kind) && !before?.ownsLive
      ? before?.retiredClaude ?? before?.live?.status.conversation : undefined);
    // The interrupted reply can finish just before this retry. Its child then simply goes on.
    const finished = !!retry && sameSubscription(retry.owner, result.conversation);
    if (resumedClaude && !result.reason && (id !== tab || !(finished || replacedClaudeOwner(resumedClaude, result.conversation)))) {
      throw new Error("trial_claude_session_mismatch");
    }
    if (tab && send && !result.reason) {
      const next = result.conversation;
      const old = before?.live?.status.conversation ?? before?.retiredClaude;
      // A verified thread/start can replace a missing recording. Still require a new subscription,
      // then match the full returned reference to the live status before consuming this send.
      const replaced = codex && !!replaceMissingThread && result.replacedThreadId === replaceMissingThread;
      const expected = old?.threadId ?? replaceMissingThread;
      if (!next || id !== tab || next.tabId !== tab || (result.replacedThreadId && !replaced)
        || (old && (old.tabId !== tab || sameSubscription(old, next)))
        || (expected && next.threadId !== expected && (!replaced || expected !== replaceMissingThread
          || (old && old.generation === next.generation && old.subscriptionId === next.subscriptionId)))) {
        throw new Error("trial_conversation_reference_stale");
      }
      // A stopped status captured before this start must not erase the queued send.
      statusRequests.set(tab, (statusRequests.get(tab) ?? 0) + 1);
      changeEntry(tab, { sendAfterResume: { ...send, conversation: next } });
    }
    if (codex) clearCodexSignIn(id);
    if (id && !send) selectTrialTab(place, id);
    startOperations.delete(key);
    if (result.reason && !isRecoveryReason(result.reason)) changeEntry(id ?? key, { error: trialError(result.reason, kind) });
    await refreshTrialWindow();
  } catch (error) {
    if (!current()) return;
    const words = trialError(error, kind);
    if (state().accountSwitch && words === codexLoginRequired) return;
    const reason = error instanceof Error ? error.message : error;
    if (codex && !tab && reason === "trial_connection_unsaved") startOperations.delete(key);
    if (tab && trialAgentIsClaudePort(kind) && reason === "trial_claude_transcript_unreadable") {
      changeEntry(tab, { transcriptUnreadable: true, recovery: undefined, sendAfterResume: undefined, sendAfterStop: undefined });
      return;
    }
    if (tab && isRecoveryReason(reason)) {
      changeEntry(tab, { recovery: reason, sendAfterResume: undefined, sendAfterStop: undefined, ownsLive: false });
      await syncTrialConversation(tab);
      return;
    }
    if (tab && reason === "trial_legacy_codex") {
      changeEntry(tab, { legacyCodex: {}, ownsLive: false, stopped: true, sendAfterResume: undefined });
      await syncTrialConversation(tab);
      return;
    }
    if (tab) {
      changeEntry(tab, { error: words, sendAfterResume: undefined });
    } else {
      // Rust records a conversation before the agent's child starts, so the failure belongs to a tab it already made:
      // read the window again, select that tab (a read keeps only a selection that was made before) and say it there.
      await refreshTrialWindow();
      if (!current()) return;
      const made = state().tabs.find(row => row.allocation === operation.id
        && row.place.workspaceId === place.workspaceId && row.place.paneId === place.paneId);
      if (made) {
        if (codex) clearCodexSignIn();
        selectTrialTab(place, made.tabId);
        changeEntry(made.tabId, { error: words });
      } else {
        useTrialConversationStore.setState({ error: words });
      }
    }
  } finally {
    operation.busy = false;
    if (!tab) showStarting(place);
    else {
      changeEntry(tab, { busy: false, starting: undefined });
      if (send && current()) await finishResumedSend(tab);
    }
  }
}

/** A replay may end later than the start reply. Recheck the exact writer and draft, and consume the request once. */
async function finishResumedSend(tab: string): Promise<void> {
  const row = getEntry(tab);
  const send = row.sendAfterResume;
  if (!send || row.busy || row.checking) return;
  const live = row.live;
  const valid = state().ready && !state().accountSwitch && !row.closing && !row.legacyCodex && row.ownsLive && !row.error
    && live && !live.error && sameSubscription(send.conversation, live.status.conversation)
    && !row.draftDirty && row.draft === send.draft
    && state().tabs.some(item => item.tabId === tab && item.allocation === send.allocation);
  if (valid && live?.status.replaying) return;
  changeEntry(tab, { sendAfterResume: undefined });
  if (valid && live?.status.activity === "ready" && !live.status.pending.length) await submitTrialDraft(tab);
}

async function actOnTrial(tab: string, action: (live: TrialConversationState) => Promise<void>) {
  const row = getEntry(tab);
  if (row.legacyCodex || !row.ownsLive || !row.live || row.live.status.activity === "unknown" || row.busy || row.closing || row.checking ||
    !state().ready || state().accountSwitch || !state().tabs.some(item => item.tabId === tab)) return;
  beginTrialAction(tab);
  let failure: unknown;
  let failed = false;
  try {
    await action(row.live);
  } catch (error) {
    failed = true;
    failure = error;
    if (getEntry(tab).accountChange === row.accountChange) {
      changeEntry(tab, { error: trialError(error, agentOfTab(tab), row.live.status.replaying === true) });
    }
  } finally {
    // The first snapshot after acceptance may still echo the text from before the send.
    const sent = getEntry(tab).acceptedSend !== row.acceptedSend ? row.draft : undefined;
    await syncTrialConversation(tab, false, sent);
    // The read tells whether the conversation is still reading its saved turns, which a busy writer's words depend on.
    if (failed && getEntry(tab).accountChange === row.accountChange) {
      changeEntry(tab, { error: trialError(failure, agentOfTab(tab), getEntry(tab).live?.status.replaying === true) });
    }
    changeEntry(tab, { busy: false });
  }
}

export async function submitTrialDraft(tab: string): Promise<void> {
  const row = getEntry(tab);
  const agent = agentOfTab(tab);
  const claude = trialAgentIsClaudePort(agent);
  if (claude && (trialAgentUnavailableReason(agentWireTrialBoot(), agent)
    || trialClaudeDraftTooLarge(row.draft))) return;
  if (row.statusFailed || row.transcriptUnreadable || row.legacyCodex || row.recovery === "trial_connection_unsaved" || row.recovery === "trial_recovery_held_start") return;
  if (claude && row.recovery === "trial_connection_stop_failed") return;
  // A message continues a stopped conversation, whichever agent it is with.
  if (row.stopped || row.recovery === "trial_connection_stopping") {
    const target = state().tabs.find(item => item.tabId === tab);
    if (!target || !row.draft?.trim() || row.busy || row.checking || row.closing || !state().ready || state().accountSwitch
      || trialAgentUnavailableReason(agentWireTrialBoot(), target.agent ?? "codex")) return;
    const send = { draft: row.draft, allocation: target.allocation };
    if (row.recovery === "trial_connection_stopping") {
      if (row.hasHistory && !row.sendAfterStop) changeEntry(tab, { sendAfterStop: send });
      return;
    }
    return openTrialConversation(target.place, tab, target.agent, send);
  }
  return actOnTrial(tab, async live => {
    const draft = getEntry(tab).draft ?? "";
    if (!draft.trim() || live.status.pending.length) return;
    await flushTrialDraft(tab);
    const now = getEntry(tab);
    if (state().accountSwitch || now.draft !== draft || !now.ownsLive || !now.live || !sameSubscription(now.live.status.conversation, live.status.conversation) ||
      now.live.status.pending.length || now.live.status.activity !== live.status.activity ||
      now.live.status.activeTurnId !== live.status.activeTurnId) return;
    if (live.status.activity === "turning" && live.status.activeTurnId) {
      // Gemini and Grok cannot be added to in the middle of a turn (the status says so, C3a step 5f).
      if (claude ? live.status.steer !== true : live.status.steer === false) return;
      await steerTrialTurn(live.status.conversation, live.status.activeTurnId, draft);
    } else if (live.status.activity === "ready") {
      await sendTrialText(live.status.conversation, crypto.randomUUID(), draft);
    } else return;
    const accepted = getEntry(tab);
    if (accepted.accountChange !== row.accountChange) return;
    if ((agentOfTab(tab) ?? "codex") === "codex") clearCodexSignIn(tab);
    // Rust owns the clear for both sends and additions, including any retry after acceptance.
    const acceptedSend = Symbol();
    changeEntry(tab, { acceptedSend, accountNotice: undefined,
      ...(accepted.draft === draft ? { draft: "", draftDirty: false, draftRevision: acceptedSend } : {}) });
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
    // The busy notification may have changed the tabs: a tab that is gone answers nothing.
    if (!state().tabs.some(item => item.tabId === tab)) return;
    const request = live.status.pending.find(one => one.requestId === shown.requestId);
    if (!request || JSON.stringify(request) !== JSON.stringify(shown) || request.needsConfirmation) return;
    if (answer.decision === "accept" && !trialApprovalAllowed(request)) return;
    await answerTrialRequest(live.status.conversation, request.requestId, answer);
  });
}

export function stopTrialTurn(tab: string, turn: string) {
  return actOnTrial(tab, async live => {
    if (live.status.activeTurnId === turn) await interruptTrialTurn(live.status.conversation, turn);
  });
}

// Capping notices can remove the first unsaved row after an earlier
// history read. Refresh that fixed end once for this gap. A stale file
// must not make every subsequent eviction request the same range again.
function recoverHistoryGap(tab: string) {
  const row = getEntry(tab);
  const { live, history } = row;
  if (!live?.omitted || !row.ownsLive || row.historyLoading || row.historyError || !watchers.has(tab)) return;
  const first = live.items[0];
  if (!first) return;
  if (history) {
    if (history.boundary.subscriptionId !== live.status.conversation.subscriptionId) return;
    const start = BigInt(first.position);
    if (start <= BigInt(history.boundary.liveAfter) + 1n
      || (history.gapThrough && start <= BigInt(history.gapThrough) + 1n)) return;
  } else if (!row.hasHistory || row.accountNotice || (agentOfTab(tab) ?? "codex") !== "codex") return;
  void loadTrialHistory(tab, "gap");
}

// Reads are independent of send/stop/close. A late page cannot revive another allocation or writer.
const idleHistory = { historyRequest: undefined, historyLoading: false };

function autoHistory(tab: string, old: TrialEntry, opening: boolean, resumed: boolean) {
  if (!watchers.has(tab)) return;
  const projection = state().tabs.find(item => item.tabId === tab);
  if (!projection || (projection.agent ?? "codex") !== "codex") return;
  const row = getEntry(tab);
  if (row.rollout) return;
  if (row.stopped) {
    // A switch detaches the writer but leaves a readable view. A disconnect, in contrast,
    // can be followed by one last write that never reached this subscription.
    if (row.accountNotice && !row.recovery && !old.ownsLive && (row.history?.pages.length || row.live?.items.length)) return;
    if (!opening && old.stopped && (row.history || row.historyError)) return;
    // No session was ever allocated (for example a start declined before login).
    if (!row.hasHistory) return;
  } else if (!row.ownsLive || !row.hasHistory || (!old.stopped && !row.historyChanged && (row.history || (!resumed && !row.live?.omitted)))
    || (row.accountNotice && !row.history && row.live?.items.length)) return;
  // A first read for an already capped turn must remember the same gap as a live eviction.
  if (!row.history && row.ownsLive && row.live?.omitted && row.live.items.length) return;
  void loadTrialHistory(tab, "restart");
}

// Button availability can change without another read (for example during an account switch).
const compressedHistory = Symbol("compressed history");

export function trialHistoryNotice(row: TrialEntry, canResume: boolean) {
  if (row.historyError !== compressedHistory) return row.historyError;
  if (row.legacyCodex) return "この会話は Codex が圧縮して保存しているため、ここでは表示できません。";
  const message = "この会話は Codex が圧縮して保存しています。";
  return canResume ? message + "「会話を続ける」を押すと、前の会話が表示されます。" : message;
}

/** The record changed, was not this conversation's, or its reading ran out: the button beside it does the same for all. */
export const trialHistoryUnread = "前の会話を読めませんでした。「もう一度読む」を押してください。";

function historyFailure(code: string): TrialEntry["historyError"] {
  if (code.includes("trial_history_compressed")) return compressedHistory;
  if (code.includes("trial_history_unavailable")) return "会話の記録が見つかりませんでした。";
  if (code.includes("trial_history_empty")) return "会話の記録に表示できる内容がありません。";
  if (["trial_history_unconfirmed", "trial_history_boundary_changed", "trial_history_lease_stale"].some(one => code.includes(one))) {
    return trialHistoryUnread;
  }
  return "会話の記録を読み取れませんでした。";
}

export async function loadTrialHistory(tab: string, direction: "previous" | "restart" | "gap" = "restart") {
  const entry = getEntry(tab);
  const projection = state().tabs.find(row => row.tabId === tab);
  if (!projection || (projection.agent ?? "codex") !== "codex" || !state().ready || state().accountSwitch
    || entry.closing || entry.rollout || entry.historyLoading || (!entry.hasHistory && !entry.history)) return;
  const previous = direction === "previous";
  const oldest = entry.history?.pages[0]?.start;
  if (previous && (!oldest || oldest === "0")) return;
  const request = { gap: direction === "gap" };
  const owner = entry.ownsLive ? entry.live?.status.conversation : undefined;
  const generation = agentWireTrialBoot()?.generation;
  const current = () => {
    const row = getEntry(tab);
    return row.historyRequest === request && !row.closing && state().ready && !state().accountSwitch
      && generation === agentWireTrialBoot()?.generation && row.accountChange === entry.accountChange
      && !!row.ownsLive === !!entry.ownsLive && !!row.stopped === !!entry.stopped
      && (!owner || sameSubscription(owner, row.live?.status.conversation))
      && state().tabs.some(item => item.tabId === tab && item.allocation === projection.allocation
        && item.place.workspaceId === projection.place.workspaceId && item.place.paneId === projection.place.paneId);
  };
  changeEntry(tab, { historyRequest: request, historyLoading: true, historyError: undefined });
  try {
    let lease = previous ? entry.history?.lease : undefined;
    let position = previous ? oldest : undefined;
    let boundary = previous ? entry.history?.boundary : undefined;
    let renew = !!position && !lease;
    let renewed = false;
    let replay: readonly TrialHistoryPage[] | undefined;
    let pending = 0;
    let messages = 0;
    const pages: TrialHistoryPage[] = [];
    const live = entry.live;
    const displayedMessages = (range: readonly TrialHistoryPage[]) =>
      combineTrialHistory(projectTrialHistory(range), live?.items ?? [], boundary,
        live?.status.conversation.subscriptionId, !!live?.omitted).filter(item => item.role !== "detail").length;
    const visible = previous && live?.items.length ? displayedMessages(entry.history!.pages) : 0;
    while (current()) {
      let result: TrialHistory;
      const edge = renew ? undefined : position;
      try {
        result = await readTrialHistory(tab, lease, edge);
      } catch (error) {
        if (!lease || renewed || !String(error).includes("trial_history_lease_stale")) throw error;
        // A new reader must always open at the tail. Only the same verified boundary
        // authorizes going back to the previously requested byte position.
        renewed = true;
        renew = !!position;
        lease = undefined;
        continue;
      }
      if (!current()) return;
      lease = result.lease;
      if (result.pending) {
        if (!lease) throw new Error("trial_history_unconfirmed");
        if (++pending % 8 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        continue;
      }
      const { page, boundary: found } = result;
      if (!page || !found || (owner && found.subscriptionId !== owner.subscriptionId)
        || (page.boundary && JSON.stringify(page.boundary) !== JSON.stringify(found))
        || !/^\d+$/.test(page.start) || !/^\d+$/.test(page.next)
        || page.next !== (edge ?? found.fixedEnd) || BigInt(page.start) > BigInt(page.next)
        || (page.start === page.next && page.start !== "0")) throw new Error("trial_history_boundary_changed");
      if (boundary && JSON.stringify(boundary) !== JSON.stringify(found)) {
        // Above MAX_VERIFIED_PREFIX the native reader uses a fresh anchor for every lease.
        // Never splice across anchors. Reread and compare each displayed page under the
        // new lease, then publish the whole range at once. Other changes need a retry.
        if (!previous || !renew || pages.length || !boundary.anchorSha256 || !found.anchorSha256
          || BigInt(found.fixedEnd) <= BigInt(16 * 1024 * 1024)
          || JSON.stringify(boundary) !== JSON.stringify({ ...found, anchorSha256: boundary.anchorSha256 })) {
          throw new Error("trial_history_boundary_changed");
        }
        replay = entry.history!.pages;
      }
      if (renew) {
        if (!lease) throw new Error("trial_history_lease_stale");
        renew = false;
        if (!replay) continue;
      }
      boundary = found;
      const loaded = { start: page.start, next: page.next, records: page.records, text: page.text };
      if (replay && pages.length < replay.length) {
        const expected = replay[replay.length - 1 - pages.length];
        if (!lease || JSON.stringify(loaded) !== JSON.stringify(expected)) throw new Error("trial_history_boundary_changed");
        pages.unshift(loaded);
        position = page.start;
        continue;
      }
      pages.unshift(loaded);
      if (page.start === "0" || !page.records) break;
      if (previous) {
        // A whole page can already be visible from notifications. Continue
        // to the first page that adds messages, using the same fixed end.
        if (!visible || displayedMessages(replay ? pages : [...pages, ...entry.history!.pages]) > visible) break;
      } else {
        messages += projectTrialHistory([loaded]).filter(row => row.role !== "detail").length;
        if (messages >= 30 && (oldest === undefined || BigInt(page.start) <= BigInt(oldest))) break;
      }
      if (!lease) throw new Error("trial_history_lease_stale");
      position = page.start;
    }
    if (!current() || !boundary) return;
    if (previous && !replay) pages.push(...entry.history!.pages);
    const saved = projectTrialHistory(pages);
    if (!saved.length) throw new Error("trial_history_empty");
    const row = getEntry(tab);
    const gapThrough = direction === "gap" ? live?.status.sequence : previous ? entry.history?.gapThrough : undefined;
    changeEntry(tab, { ...idleHistory, history: { lease: pages[0]?.start === "0" ? undefined : lease, boundary, pages, gapThrough }, historyChanged: false,
      ...(row.stopped && row.live?.omitted ? { live: { ...row.live, omitted: false } } : {}) });
    if (direction !== "gap" && row.live !== live) recoverHistoryGap(tab);
  } catch (error) {
    if (!current()) return;
    const code = String(error);
    changeEntry(tab, { ...idleHistory, historyError: historyFailure(code),
      ...(code.includes("trial_history_boundary_changed") ? { historyChanged: true } : {}) });
  } finally {
    if (getEntry(tab).historyRequest === request) changeEntry(tab, idleHistory);
  }
}

export async function closeTrialConversation(tab: AgentWireTabProjection) {
  const row = getEntry(tab.tabId);
  if (row.busy || (row.closing && !row.pendingClose)) return;
  beginTrialAction(tab.tabId);
  let operation = row.pendingClose;
  let committed = Boolean(operation);
  try {
    let result;
    if (!operation) {
      const scope = { kind: "trialTab", tabId: tab.tabId, allocation: tab.allocation } as const;
      const { from } = closeContext([tab.tabId], "button");
      const prepared = await prepareTrialClose(scope, [], false, undefined, from);
      operation = prepared.operation;
      // A running non-Codex conversation is interrupted before the close.
      const agent = tab.agent ?? "codex";
      const working = agent !== "codex" && row.ownsLive === true && row.live !== undefined
        && (["sending", "turning", "awaitingAnswer"] as const).some(activity => activity === row.live?.status.activity);
      const question = `${trialAgentNames[agent]} のタブを閉じますか？` + (working ? "\n今の応答を途中で止めてから閉じます。" : "");
      if (!(await confirm(question, { title: "タブを閉じる", okLabel: "閉じる" }))) return;
      result = await confirmFreshTrialClose(prepared, () => [], () => prepareTrialClose(scope, [], false, undefined, from),
        fresh => { operation = fresh.operation; });
    } else {
      try {
        result = await confirmTrialClose(operation, []);
      } catch (error) {
        if (!String(error instanceof Error ? error.message : error).includes("trial_close_changed")) throw error;
        // Rust no longer holds this close (a partial close is dropped when the window reloads), so
        // there is nothing to continue or finish. Let go of its draft hold and of the pending close,
        // so the next press prepares a new close instead of repeating this refusal.
        await cancelTrialClose(operation).catch(() => {});
        releaseLostTrialClose(operation);
        changeEntry(tab.tabId, { pendingClose: undefined });
        operation = undefined;
        throw new Error("trial_close_lost");
      }
    }
    committed = result.phase !== "confirm" && result.phase !== "partial";
    if (committed) changeEntry(tab.tabId, { pendingClose: operation });
    requireCompleteTrialClose(result);
    await finalizeTrialClose(operation);
    changeEntry(tab.tabId, { pendingClose: undefined });
    await refreshTrialWindow();
  } catch (error) {
    changeEntry(tab.tabId, { error: trialError(error, tab.agent) });
  } finally {
    if (operation && !committed) {
      await cancelTrialClose(operation).then(() => changeEntry(tab.tabId, { pendingClose: undefined })).catch(() => {});
    }
    changeEntry(tab.tabId, { busy: false });
  }
}
