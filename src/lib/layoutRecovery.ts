import { invoke } from "@tauri-apps/api/core";
import { agentIdForSessionKind, conversationRecordProblems, declaredAgentKind, declaredAgentSessionId } from "./agentSessionConfig";
import { agentWireActor, agentWireTrialBoot, type AgentWirePlace } from "./agentWireProduct";
import { hasSentTurn } from "../components/terminal/terminalTurnMarkers";
import { makeSessionId } from "./constants";
import {
  deferLayoutLaunch, forgetLayoutLaunch, getWindowFragments, isLayoutLaunchPending, listLayoutBackups,
  pendingLayoutCheck, readLayoutBackup, type LayoutBackupSummary, type LayoutLaunchCheck, type PaneTabConfig, type WorkspaceConfig,
} from "./ipc";
import { beginLayoutOperation, isPreparingLayoutQuit, waitForLayoutResume } from "./layoutQuit";
import { isRearranging } from "../stores/groupingRuntimeStore";
import { useToastStore } from "../stores/toastStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { isTearoutSessionDormant } from "./tearout/sessionAttachment";
import { subscribePtyReads } from "./ptyReadGeneration";
import type { PaneTab } from "../types";

export const geminiLayoutWarning = "Gemini の会話は自動では再開しません。";
const failure = "配置を戻せませんでした。設定の「前の配置に戻す」からもう一度お試しください。";
const answers = "mycmux.layoutAnswer.v1";
const reasons = {
  ...conversationRecordProblems,
  failed: "会話を確認できませんでした。タブを開き直してください。",
};
type CheckResult = keyof typeof reasons | "ok" | "new_grok";

interface WindowRecovery {
  current: () => WorkspaceConfig[];
  ready: () => boolean;
  prepare: (rows: WorkspaceConfig[]) => Promise<void>;
  add: (rows: WorkspaceConfig[]) => string[];
  publish: () => Promise<boolean>;
}

let target: WindowRecovery | undefined;
let restoring = false;
/** Checks of tabs that left this window unstarted. A cancelled move puts the same tab back without restorePanes. */
const departed = new Map<string, LayoutLaunchCheck>();
let prompt: {
  id: string;
  toast: string;
  answered: Promise<void>;
  resolve: () => void;
  stop: () => void;
} | undefined;

export function connectLayoutRecovery(host: WindowRecovery) {
  target = host;
  const opened = new Set<string>();
  const stopRetired = subscribePtyReads((sessionId, retired) => {
    if (!retired || !pendingLayoutCheck(sessionId)) return;
    // Moving between workspaces removes and reinserts the same tab in one turn.
    queueMicrotask(() => {
      const record = pendingLayoutCheck(sessionId);
      if (!record || ownsLayoutCheck(sessionId, record)) return;
      forgetLayoutLaunch(sessionId);
      departed.set(sessionId, record);
    });
  });
  const unsubscribe = useWorkspaceListStore.subscribe((state, previous) => {
    if (departed.size && state.workspaces !== previous.workspaces) {
      for (const tab of state.workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.tabs))) {
        const record = departed.get(tab.sessionId);
        if (record) restoreLayoutLaunch(tab, record);
      }
    }
    const id = state.activeWorkspaceId;
    // A workspace that a rearrangement shows still waits for someone to open it.
    if (!id || previous.activeWorkspaceId === id || opened.has(id) || target !== host || isRearranging()) return;
    const workspace = state.getWorkspace(id);
    if (!workspace) return;
    // Selected tabs mount normally. The rest need no renderer or change of selection.
    const hidden = workspace.panes.flatMap(pane => pane.tabs.filter(tab =>
      tab.id !== (pane.activeTabId ?? pane.tabs[0]?.id) && (tab.agentSessionId || tab.claudeSessionId)
      && isLayoutLaunchPending(tab.sessionId)));
    if (!hidden.length) return;
    opened.add(id);
    void startHiddenConversations(host, id, hidden.map(tab => tab.sessionId)).catch(() => warn(reasons.failed));
  });
  return () => {
    unsubscribe();
    stopRetired();
    departed.clear();
    if (target === host) {
      target = undefined;
      finishPrompt();
    }
  };
}

async function startHiddenConversations(host: WindowRecovery, id: string, sessions: string[]) {
  const { startRecoveredTabSession } = await import("../components/layout/socketCommands");
  for (const sessionId of sessions) {
    const stillHidden = () => target === host && !isTearoutSessionDormant(sessionId)
      && useWorkspaceListStore.getState().getWorkspace(id)?.panes.some(pane =>
        pane.tabs.some(tab => tab.sessionId === sessionId && tab.id !== (pane.activeTabId ?? pane.tabs[0]?.id)));
    while (isLayoutLaunchPending(sessionId) && stillHidden()) {
      if (isPreparingLayoutQuit()) {
        await waitForLayoutResume();
        continue;
      }
      let finish: (() => void) | undefined;
      let paused = false;
      try {
        await startRecoveredTabSession(sessionId, () => {
          // Only the launch itself must settle before quit, not its turn in the queue.
          if (!stillHidden()) return false;
          finish = beginLayoutOperation();
          paused = !finish;
          return !!finish;
        });
      } catch (error) {
        if (paused) continue;
        // A refused ownership check already explained why this tab cannot start.
        if (!(error instanceof Error && error.name === "SessionClosedError")) warn(reasons.failed);
      } finally {
        finish?.();
      }
      break;
    }
  }
}

function conversation(tab: PaneTabConfig) {
  if (tab.lifecycle || (tab.type && tab.type !== "terminal")) return null;
  const kind = declaredAgentKind(tab) ?? (tab.agent_id === "claude-code" ? "claude" : tab.agent_id);
  if (!["claude", "claude-codex", "codex", "grok"].includes(kind)) return null;
  return { kind, accountId: tab.agent_account_id ?? null, conversationId: declaredAgentSessionId(tab) };
}

function identity(tab: PaneTabConfig): string | undefined {
  const saved = conversation(tab);
  return saved?.conversationId ? JSON.stringify(saved) : undefined;
}

function checkFor(args: LayoutLaunchCheck) {
  return (beforeLaunch: boolean): Promise<CheckResult> =>
    invoke<CheckResult>("check_layout_conversation", { ...args, beforeLaunch }).catch(() => "failed" as const);
}

function ownsLayoutCheck(sessionId: string, record: LayoutLaunchCheck): boolean {
  return useWorkspaceListStore.getState().workspaces.some(ws => ws.panes.some(pane =>
    pane.tabs.some(tab => tab.sessionId === sessionId && matchesTab(tab, record))));
}

function matchesTab(tab: PaneTab, record: LayoutLaunchCheck): boolean {
  return !tab.lifecycle && (!tab.type || tab.type === "terminal") && tab.id === record.tabId
    && tab.agentKind === record.kind && (tab.agentAccountId ?? null) === record.accountId
    && (tab.agentSessionId ?? tab.claudeSessionId) === record.conversationId;
}

export function savedLayoutCheck(tab: PaneTab): LayoutLaunchCheck | undefined {
  const record = pendingLayoutCheck(tab.sessionId);
  return record && matchesTab(tab, record) ? record : undefined;
}

export function restoreLayoutLaunch(tab: PaneTab, record: LayoutLaunchCheck | undefined) {
  departed.delete(tab.sessionId);
  // A tab can return from a different window after its first start there.
  if (!record || !matchesTab(tab, record)) {
    if (pendingLayoutCheck(tab.sessionId)) forgetLayoutLaunch(tab.sessionId);
    return;
  }
  const { sessionId } = tab;
  const check = checkFor(record);
  deferLayoutLaunch(sessionId, async (): Promise<boolean | "new_grok"> => {
    if (!ownsLayoutCheck(sessionId, record)) return true;
    const result = await check(true);
    if (result === "ok") return true;
    if (result === "new_grok") return result;
    warn(reasons[result] ?? reasons.failed);
    return false;
  }, record);
}

function warn(message: string) {
  useToastStore.getState().pushToast(message, "warning");
}

interface TrialMove {
  tab: string;
  order: string;
  source: AgentWirePlace;
  place: AgentWirePlace;
}

// Reassign workspace, pane and PTY identities together. The tab id is also
// the scrollback key and must survive the move.
export function prepareRecoveredLayout(
  rows: WorkspaceConfig[], open: WorkspaceConfig[], trials: LayoutBackupSummary["trialTabs"] = [],
) {
  const tabs = new Set<string>();
  const sessions = new Set<string>();
  const workspaces = new Set(open.map(row => row.id));
  const moves: TrialMove[] = [];
  function record(tab: PaneTabConfig, key = identity(tab)) {
    if (tab.tab_id) tabs.add(tab.tab_id);
    if (key) sessions.add(key);
  }
  for (const row of open) for (const pane of row.panes) {
    for (const tab of pane.tabs?.length ? pane.tabs : [pane]) record(tab);
  }
  function include(tab: PaneTabConfig) {
    const key = identity(tab);
    if ((tab.tab_id && tabs.has(tab.tab_id)) || (key && sessions.has(key))) return false;
    record(tab, key);
    return true;
  }
  const configs: WorkspaceConfig[] = [];
  for (const row of rows) {
    const id = crypto.randomUUID();
    const panes = row.panes.map(pane => {
      const paneId = crypto.randomUUID();
      const remaining = (pane.tabs ?? []).filter(tab => include(tab))
        .map((tab): PaneTabConfig => ({
          ...tab, tab_id: tab.tab_id ?? crypto.randomUUID(), session_id: null,
          agent_id: agentIdForSessionKind(declaredAgentKind(tab)) ?? tab.agent_id,
        }));
      for (const trial of trials) {
        if (trial.workspaceId !== row.id || trial.paneId !== pane.pane_id) continue;
        moves.push({
          tab: trial.tabId, order: trial.order,
          source: { workspaceId: row.id, paneId: trial.paneId }, place: { workspaceId: id, paneId },
        });
        // A conversation is projected over a real pane, never a terminal tab.
        if (!remaining.length) remaining.push({
          tab_id: crypto.randomUUID(), type: "launcher", agent_id: "shell-starter", cwd: pane.cwd,
        });
      }
      const active = remaining.find(tab => tab.tab_id === pane.active_tab_id) ?? remaining[0];
      return {
        ...pane, pane_id: paneId, session_id: null, tabs: remaining,
        active_tab_id: active?.tab_id ?? null,
        pinned_tab_id: remaining.some(tab => tab.tab_id === pane.pinned_tab_id) ? pane.pinned_tab_id : null,
        agent_id: active?.agent_id ?? pane.agent_id, agent_kind: active?.agent_kind,
        agent_session_id: active?.agent_session_id, claude_session_id: active?.claude_session_id,
        launch_env: active?.launch_env ?? null,
      };
    });
    if (!panes.some(pane => pane.tabs.length)) continue;
    configs.push({
      ...row, id, panes, name_source: null, name: workspaces.has(row.id) ? `${row.name} (戻した分)` : row.name,
      detached: false, detached_from: null, window_frame: null, window_group: null,
    } as WorkspaceConfig);
  }
  return { configs, moves };
}

function newDecision() {
  let resolve!: () => void;
  const answered = new Promise<void>(done => { resolve = done; });
  return { answered, resolve };
}

function dismissPrompt() {
  const previous = prompt;
  if (previous) {
    prompt = undefined;
    previous.stop();
    useToastStore.getState().dismissToast(previous.toast);
  }
  return previous;
}

function finishPrompt() {
  dismissPrompt()?.resolve();
}

function remember(id: string) {
  if (prompt?.id === id) finishPrompt();
  let cached = false;
  try {
    localStorage.setItem(answers, id);
    cached = true;
  } catch {
    // The native answer can still retire the offer.
  }
  void invoke<void>("answer_layout_offer", { id }).catch(() => {
    if (!cached) warn("回答を保存できませんでした。次の起動時にもう一度選んでください。");
  });
}

function showPrompt(id: string, message: string, label: string, run: () => Promise<unknown>) {
  // A retry replaces the toast, but the resume list still awaits the same decision.
  const { answered, resolve } = dismissPrompt() ?? newDecision();
  let accepted = false;
  const toast: string = useToastStore.getState().pushToast(message, "warning", undefined, [
    { label, run: () => {
      if (accepted || prompt?.toast !== toast) return;
      accepted = true;
      void run().finally(() => {
        if (prompt?.toast === toast) finishPrompt();
      });
    } },
    { label: "戻さない", run: () => {
      if (!accepted && prompt?.toast === toast) remember(id);
    } },
  ], Infinity);
  // ToastHost dismisses the notice immediately after a click, before restoration finishes.
  const stop = useToastStore.subscribe(({ toasts }) => {
    if (!accepted && prompt?.toast === toast && !toasts.some(item => item.id === toast)) finishPrompt();
  });
  prompt = { id, toast, answered, resolve, stop };
  return prompt;
}

function restoreFailed(startup?: LayoutBackupSummary) {
  if (!startup) return warn(failure);
  // Small closes have no settings entry, so keep the retry available here.
  showPrompt(startup.id, "配置を戻せませんでした。少し待ってからもう一度お試しください。",
    "もう一度試す", () => restoreLayoutBackup(startup, true));
}

function showUnavailable(id: string) {
  return showPrompt(id, "配置を戻せませんでした。控えを読み込めません。",
    "もう一度確認", () => loadLayoutOffer(prompt));
}

export async function offerLayoutRecovery(): Promise<{ answered: Promise<void> } | undefined> {
  return prompt ?? loadLayoutOffer();
}

async function loadLayoutOffer(retry?: typeof prompt): Promise<typeof prompt> {
  const host = target;
  if (!host?.ready()) return;
  try {
    const { startup, startupUnavailable } = await listLayoutBackups();
    if (host !== target || !host.ready()) return;
    if (prompt !== retry) return prompt;
    const id = startup?.id ?? startupUnavailable;
    if (!id) return;
    if (localStorage.getItem(answers) === id) {
      // The previous window may have exited before its answer reached the backend.
      remember(id);
      return;
    }
    if (!startup) return showUnavailable(id);
    const message = `前回のタブ ${startup.tabCount} 個が開いていません`
      + (startup.hasGemini ? `。${geminiLayoutWarning}` : "");
    return showPrompt(id, message, "戻す", () => restoreLayoutBackup(startup, true));
  } catch {
    // A startup without a confirmed list leaves the offer untouched.
    if (retry && prompt === retry && host === target) return showUnavailable(retry.id);
  }
}

async function validateRecords(rows: WorkspaceConfig[]) {
  const blocked = new Set<string>();
  for (const row of rows) for (const pane of row.panes) {
    const kept: PaneTabConfig[] = [];
    for (const tab of pane.tabs ?? []) {
      const saved = conversation(tab);
      if (!saved) {
        delete tab.pending_layout_check;
        kept.push(tab);
        continue;
      }
      // A backup may itself contain an unstarted recovery. Keep its original PTY.
      const prior = tab.pending_layout_check;
      const record = prior && prior.tabId === tab.tab_id && prior.kind === saved.kind
        && prior.accountId === saved.accountId && prior.conversationId === saved.conversationId
        ? prior : {
          ...saved, conversationId: saved.conversationId ?? "", sessionId: tab.session_id ?? null,
          tabId: tab.tab_id ?? null, createdAt: row.created_at, hasTurns: hasSentTurn(tab.turn_marks),
        };
      const check = checkFor(record);
      const result = record.conversationId ? await check(false) : "not_found";
      if (result === "ok" || result === "new_grok") {
        kept.push({ ...tab, agent_kind: saved.kind as PaneTabConfig["agent_kind"], pending_layout_check: record });
      } else {
        blocked.add(reasons[result] ?? reasons.failed);
      }
    }
    pane.tabs = kept;
  }
  return blocked;
}

function deferStarts(rows: WorkspaceConfig[]) {
  for (const row of rows) for (const pane of row.panes) for (const tab of pane.tabs ?? []) {
    if (tab.lifecycle || (tab.type && tab.type !== "terminal")) continue;
    // restorePanes binds the check to the actual PTY, including after a restart.
    if (tab.pending_layout_check) {
      tab.pending_layout_check = { ...tab.pending_layout_check, tabId: tab.tab_id ?? null };
    } else {
      const sessionId = makeSessionId(row.id, `${pane.pane_id}-${tab.tab_id}`);
      deferLayoutLaunch(sessionId, async () => true);
    }
  }
}

export async function restoreLayoutBackup(summary: LayoutBackupSummary, startup = false): Promise<void> {
  const host = target;
  if (restoring) return;
  if (!host?.ready() || isPreparingLayoutQuit()) {
    restoreFailed(startup && host ? summary : undefined);
    return;
  }
  const operation = crypto.randomUUID();
  const turn = (release: boolean) => invoke<boolean>("layout_restore_turn", { operation, release });
  let release = false;
  let finish: (() => void) | undefined;
  restoring = true;
  try {
    const rows = await readLayoutBackup(summary.id, startup);
    const blocked = await validateRecords(rows);
    // Capture the record before adding a tab can start its CLI, outside the cross-window turn.
    if ((startup || prompt?.id === summary.id) && target === host && host.ready()) {
      await host.prepare(rows).catch(() => {});
    }
    if (target !== host || !host.ready() || !(finish = beginLayoutOperation())) return;
    // Record searches can be slow. Hold the cross-window turn only for the
    // final live comparison, insertion and publication.
    release = await turn(false);
    if (!release) return;
    let trials = agentWireTrialBoot() ? summary.trialTabs : undefined;
    if (trials?.length) {
      const list = await listLayoutBackups();
      if (startup && list.startupUnavailable === summary.id) throw new Error();
      const latest = startup ? list.startup : list.backups.find(row => row.id === summary.id);
      trials = trials.filter(tab => latest?.id === summary.id
        && latest.trialTabs?.some(item => item.tabId === tab.tabId && item.order === tab.order));
    }
    const fragments = await getWindowFragments();
    const open = fragments.flatMap(fragment => fragment.workspaces);
    if (target !== host || !host.ready()) return;
    const { configs, moves } = prepareRecoveredLayout(rows, [...open, ...host.current()], trials);
    if (configs.length) {
      deferStarts(configs);
      const added = host.add(configs);
      if (added.length !== configs.length || !await host.publish()) throw new Error();
      if (moves.length) {
        await invoke("agent_wire_status", {
          request: { ...await agentWireActor(), action: "restoreLayoutTabs", backup: summary.id, moves },
        });
        const { refreshTrialWindow, selectTrialTab } = await import("../stores/trialConversationStore");
        await refreshTrialWindow();
        for (const { place, tab } of moves) selectTrialTab(place, tab);
      }
    }
    if (blocked.size) warn([...blocked].join("\n"));
    if (startup || prompt?.id === summary.id) remember(summary.id);
  } catch {
    if (host === target) restoreFailed(startup ? summary : undefined);
  } finally {
    if (release) await turn(true).catch(() => {});
    finish?.();
    restoring = false;
  }
}
