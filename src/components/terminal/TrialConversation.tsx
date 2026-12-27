import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  agentWireTrialBoot, trialAgentCommand, trialAgentIsAcp, trialAgentIsClaudePort, trialAgentNames, trialAgentUnavailableReason,
  trialClaudeDraftTooLarge,
  type AgentWireTabProjection, type TrialAgent,
} from "../../lib/agentWireProduct";
import { trialCancelUnconfirmedNoticeMessage } from "../../lib/agentWireLifecycle";
import { approvalNetworkTarget, trialApprovalAllowed, trialRequestDetails, visibleApprovalText } from "../../lib/agentWireConversation";
import type { WireAnswer, WireQuestion, WireRequest } from "../../lib/agentWireTypes";
import { LauncherCoveredContext } from "../../lib/tabAccounts";
import { TrialShineContext } from "../../lib/trialShine";
import { trialAnswering } from "../../lib/trialWorkLog";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import {
  closeTrialConversation, editTrialDraft, editTrialQuestion, loadTrialHistory, openTrialConversation, refreshTrialWindow, respondToTrialRequest, retryTrialStatus,
  stopTrialTurn, submitTrialDraft, trialError, trialHistoryNotice, trialHistoryUnread, trialStartingNote, trialTerminalNote, useTrialConversationStore, useTrialEntry, type TrialQuestionDraft,
} from "../../stores/trialConversationStore";
import { ChatTranscript } from "../dashboard/ChatTranscript";
import { TrialReplyComposer } from "../dashboard/ReplyComposer";
import { LegacyCodexNotice } from "./LegacyCodexNotice";
import "./TrialConversation.css";

/** The one sentence for a version mycmux was not checked with; `unknown`: the version could not be read. */
function uncheckedVersionNote(name: string, version: string | null | undefined): string {
  const numbered = version && version !== "unknown" ? ` (${version}) ` : "";
  return `この ${name} の版${numbered}は、mycmux で動きを確かめていません。表示や操作が違うことがあります。`;
}

/**
 * `visible`: the pane is shown (its workspace is the selected one and no other pane is zoomed). `placement`:
 * where the view is drawn; a pane's view is also covered while the dashboard is open and while another screen
 * covers the workspace (`LauncherCoveredContext`: workspace creation, the accounts panel, settings), the
 * dashboard's own view only by `visible`. This one value, "really on the screen", says whether the view watches
 * and plays its shine and whether a question card moves to its next question by itself (C3f1 stage review F1B-01,
 * round 2 F1A2-17 and F1B2-01).
 */
export function TrialConversation({ tab, visible = true, placement = "pane" }: {
  tab: AgentWireTabProjection; visible?: boolean; placement?: "pane" | "dashboard";
}) {
  const dashboardOpen = useDashboardViewStore(state => state.open);
  const launcherCovered = useContext(LauncherCoveredContext);
  const shown = visible && (placement === "dashboard" || (!dashboardOpen && !launcherCovered));
  return <TrialShineContext.Provider value={shown}>
    <TrialConversationView tab={tab} visible={visible} shown={shown} />
  </TrialShineContext.Provider>;
}

function TrialConversationView({ tab, visible, shown }: {
  tab: AgentWireTabProjection; visible: boolean; shown: boolean;
}) {
  const agent: TrialAgent = tab.agent ?? "codex";
  const name = trialAgentNames[agent];
  const acp = trialAgentIsAcp(agent);
  const claude = trialAgentIsClaudePort(agent);
  // A stopped conversation whose agent cannot be used on this boot shows what was saved and cannot be continued (§3.5).
  const unavailable = trialAgentUnavailableReason(agentWireTrialBoot(), agent);
  const row = useTrialEntry(tab.tabId, visible);
  const ready = useTrialConversationStore(state => state.ready && !state.accountSwitch);
  const placementError = useTrialConversationStore(state => state.placementError);
  const refreshing = useTrialConversationStore(state => state.refreshing);
  const current = row.live?.status;
  const pending = row.ownsLive ? current?.pending ?? [] : [];
  const activity = row.ownsLive ? current?.activity : row.stopped ? "stopped" : "unknown";
  const disabled = !ready || !!row.busy || !!row.closing || !!row.checking || !visible;
  const activeTurn = row.ownsLive ? current?.activeTurnId : null;
  // Answering is one value for the status line, the shine, the folds and the flow mark: a waiting question stops it (F1A3-13).
  const answering = trialAnswering(row.ownsLive === true, activity, pending.length);
  // Gemini and Grok (C3a step 5): the saved turns are being read (a send waits), a running turn cannot be added to, and a
  // turn that has heard nothing for 2 minutes is marked (it can still be interrupted).
  const replaying = row.ownsLive && current?.replaying === true;
  const steerOff = row.ownsLive && activity === "turning" && (claude ? current?.steer !== true : current?.steer === false);
  const silent = row.ownsLive && current?.noResponse === true && (activity === "turning" || activity === "sending");
  const unverifiedVersion = row.ownsLive ? current?.versionUnverified : undefined;
  const stopping = !row.statusFailed && row.recovery === "trial_connection_stopping";
  const resumable = !row.statusFailed && !row.transcriptUnreadable && !row.legacyCodex && row.recovery !== "trial_connection_unsaved" && row.recovery !== "trial_recovery_held_start";
  const resumeOnSend = (activity === "stopped" || stopping && row.hasHistory)
    && !trialAgentUnavailableReason(agentWireTrialBoot(), agent);
  const tooLarge = claude && trialClaudeDraftTooLarge(row.draft);
  const canSend = resumable && !disabled && !row.sendAfterStop && !pending.length && !replaying && !steerOff
    && !tooLarge && !(claude && unavailable)
    && (activity === "ready" || activity === "turning" || !!resumeOnSend);
  const showResume = row.stopped && resumable && row.rollout !== "missing";
  const resumeDisabled = disabled || !!unavailable;
  const hasEarlier = Boolean(row.history?.pages[0] && row.history.pages[0].start !== "0");
  const items = row.live?.items ?? row.savedRows ?? [];
  // A move can retire the first read while the dashboard stays mounted. A new thread
  // can also have hasHistory before its first message, but has nothing to reopen.
  const resumed = current && "resumed" in current && current.resumed === true;
  const canReadEmpty = Boolean(row.hasHistory && !items.length && !row.history?.pages.length
    && !row.historyLoading && !row.historyError && !row.historyChanged
    && (row.stopped || (row.ownsLive && (resumed || row.live?.omitted))));
  const visiblyFailed = current?.lastTurn?.status === "failed";
  const rateWindow = row.live?.rateLimits?.windows.find(window => window.usedPercent !== null);
  const error = row.error ?? (!row.statusFailed && !row.transcriptUnreadable && row.live?.error && (acp && row.live.error.includes("trial_cancel_unconfirmed")
    ? trialCancelUnconfirmedNoticeMessage(agent) : trialError(row.live.error, agent)));
  const terminalRefusal = error === trialTerminalNote;
  // What the agent runs with now, by its own names; the view does not change either.
  const settings = row.ownsLive ? current?.configuration?.effective : undefined;
  const model = settings?.model && [row.live?.models?.find(choice => choice.id === settings.model)?.name ?? settings.model, settings.effort]
    .filter(Boolean).join(" · ");
  return (
    <div className="trial-conversation" data-trial-conversation={tab.tabId} data-pane-hover-focus-blocker="true">
      <div className="trial-conversation__status">
        {row.closeRunning ? "タブを閉じています…" : null}
        {!row.closeRunning && row.checking ? "会話を確認しています…" : null}
        {!row.closeRunning && row.starting ? row.rollout === "pending" ? "会話の記録を確認しています…" : trialStartingNote(agent) : null}
        {!row.closeRunning && !row.starting && !row.checking && activity === "stopped" ? "停止中" : null}
        {!row.closeRunning && !row.starting && !row.checking && !stopping && activity === "unknown" ? "会話の状態を確認できません" : null}
        {row.statusFailed && !placementError && <button type="button" disabled={disabled}
          onClick={() => void retryTrialStatus(tab.tabId)}>もう一度確認する</button>}
        {activity === "sending" ? "送信中…" : null}
        {shown && settings?.mode === "plan" && <span>計画モード</span>}
        {replaying ? "前の会話を読み込んでいます。" : null}
        {steerOff ? "応答が終わると送れます。" : null}
        {visiblyFailed ? `${name} の応答が途中で終了しました。` : null}
        {model && <span data-trial-model>{model}</span>}
        {row.ownsLive && rateWindow && <span>Codex の利用枠 {rateWindow.usedPercent}% 使用</span>}
        {row.pendingClose && <button type="button" disabled={!ready || !visible || row.busy}
          onClick={() => void closeTrialConversation(tab)}>停止の結果を確認する</button>}
        {showResume && <button type="button" disabled={resumeDisabled}
          onClick={() => void openTrialConversation(tab.place, tab.tabId, agent === "codex" ? undefined : agent)}>会話を続ける</button>}
        {row.stopped && unavailable && <span data-trial-unavailable>{unavailable}</span>}
        {claude && !row.statusFailed && activity === "unknown" && row.claudeCancel && row.claudeCancel.allocation === tab.allocation
          && <button type="button" disabled={disabled || !!unavailable}
            onClick={() => void openTrialConversation(tab.place, tab.tabId, agent)}>もう一度止めてから続ける</button>}
        {activeTurn && <button type="button" disabled={disabled} onClick={() => void stopTrialTurn(tab.tabId, activeTurn)}>応答を止める</button>}
        {agent === "codex" && !row.legacyCodex && (row.terminalOpen || terminalRefusal)
          && <span data-trial-terminal-note role={terminalRefusal ? "alert" : "status"}>{trialTerminalNote}</span>}
        {claude && row.terminalOpen === true
          && <span data-trial-terminal-note role="status">この会話は端末でも開いています。両方から送ると、再開時に一部のやり取りが引き継がれないことがあります。</span>}
      </div>
      {row.legacyCodex && <LegacyCodexNotice key={tab.tabId} legacy={row.legacyCodex} />}
      {row.rollout === "missing" && <div role="status">会話の記録がありません。送ると、新しい会話として始めます。</div>}
      {row.recovery && row.rollout !== "missing" && (!row.statusFailed || row.recovery === "trial_recovery_held_start")
        && <div role="status">{trialError(row.recovery, claude ? agent : undefined)}
        {row.sendAfterStop && "止まったら送信します。"}
        {agent === "codex" && row.recovery === "trial_recovery_held_start" && !row.statusFailed && !placementError && <>
          <button type="button" disabled={resumeDisabled}
            onClick={() => void openTrialConversation(tab.place, tab.tabId)}>もう一度確認する</button>
          前の Codex が動いていれば、止めてから会話を続けます。
        </>}
        {row.recovery === "trial_connection_stop_failed" && <button type="button" disabled={disabled || (claude && !!unavailable)}
          onClick={() => void openTrialConversation(tab.place, tab.tabId, claude ? agent : undefined)}>もう一度止めてから続ける</button>}
      </div>}
      {(acp || claude) && unverifiedVersion != null && <p role="note" data-trial-version-note>
        {uncheckedVersionNote(agent === "claude-codex" ? "Claude Code" : name, unverifiedVersion)}</p>}
      {agent === "codex" && row.ownsLive && current?.noApproval === true && <div role="note">Codex は、確認せずに操作を実行する設定です。</div>}
      {agent === "grok" && row.ownsLive && <div role="note">Grok は、安全と判定した操作を確認せずに実行します。</div>}
      {row.accountNotice && <div role="status">{row.accountNotice === "uncertain"
        ? "アカウントの切り替えを確認できませんでした。「アカウントと使用量」で今のアカウントを確かめてから送ってください。"
        : "アカウントを切り替えました。"}</div>}
      {placementError && <div role="alert" className="trial-conversation__error">
        {placementError}
        <button type="button" disabled={refreshing} onClick={() => void refreshTrialWindow()}>もう一度確認する</button>
      </div>}
      {row.transcriptUnreadable && <div role="alert" className="trial-conversation__error">
        {trialError("trial_claude_transcript_unreadable", agent)}
        <button type="button" disabled={resumeDisabled}
          onClick={() => void openTrialConversation(tab.place, undefined, agent)}>新しい会話を始める</button>
      </div>}
      {error && !terminalRefusal && <div role="alert" className="trial-conversation__error">{error}</div>}
      <ChatTranscript trial={{ agent, items, omitted: row.live?.omitted === true,
        history: row.history?.pages ?? [], boundary: row.history?.boundary,
        historyControl: agent !== "codex" || row.rollout ? undefined : {
          earlier: hasEarlier || canReadEmpty, disabled: disabled || !shown, loading: row.historyLoading,
          error: trialHistoryNotice(row, !!showResume && shown && !resumeDisabled) ?? (row.historyChanged ? trialHistoryUnread : undefined),
          read: () => loadTrialHistory(tab.tabId, hasEarlier && !row.historyChanged ? "previous" : "restart"),
        },
        subscriptionId: current?.conversation.subscriptionId, turning: answering, waiting: pending.length > 0, visible: shown,
        // How the turns of the rows shown ended is what the view saw of that conversation: it stays when the view
        // no longer owns the right to act on it (F1A3-15).
        activeTurnId: activeTurn ?? null, lastTurn: current?.lastTurn ?? null,
        turnEnds: row.live?.turnEnds, turnTimes: row.turnTimes, acceptedSend: row.acceptedSend }} />
      {silent && <p role="status" data-trial-no-response>{name} から 2 分以上、応答がありません。中断できます。</p>}
      {pending.length > 0 && <div className="trial-conversation__requests">
        {pending.map(request => <TrialRequestCard
          key={JSON.stringify(request)}
          request={request}
          agent={agent}
          disabled={disabled || activity === "unknown" || !!request.needsConfirmation}
          visible={shown}
          readCurrent={() => currentQuestionState(tab.tabId, request.requestId)}
          verified={row.verifiedVersion === true}
          versionUnverified={unverifiedVersion}
          questionDraft={row.questionDrafts?.[request.requestId]}
          onEditQuestion={(id, answer) => {
            if (current) editTrialQuestion(tab.tabId, current.conversation, request.requestId, id, answer);
          }}
          onAnswer={answer => void respondToTrialRequest(tab.tabId, request, answer)}
        />)}
      </div>}
      {tooLarge && <p role="alert">文が長すぎるため、送信も保存もできません (256 KiB まで)。短くしてください。</p>}
      <TrialReplyComposer
        agent={agent}
        draft={row.draft ?? ""}
        readOnly={!!row.legacyCodex || disabled || (!row.ownsLive && !row.stopped && !stopping)}
        canSend={canSend}
        sending={row.busy === true}
        label={row.replaceMissing ? "新しい会話に送る" : activity === "turning" && !steerOff ? "途中で追加" : "送信"}
        onChange={draft => editTrialDraft(tab.tabId, draft)}
        onSend={() => void submitTrialDraft(tab.tabId)}
      />
    </div>
  );
}

/**
 * The shared store's answer to "is this request still asked, can it be answered now, and what are its answers", read
 * once when the deadline falls (F1A2-18). `enabled` is every condition the store holds that the view disables the card
 * for: the window and the account switch, a busy, closing or checking tab, an activity that is unknown and a request
 * that needs a confirmation (F1A3-20).
 */
export function currentQuestionState(tab: string, requestId: string): { asked: boolean; enabled: boolean; answers: TrialQuestionDraft } {
  const store = useTrialConversationStore.getState();
  const entry = store.entries[tab];
  const request = entry?.ownsLive === true ? entry.live?.status.pending.find(item => item.requestId === requestId) : undefined;
  return {
    asked: !!request,
    enabled: !!request && store.ready && !store.accountSwitch && !entry?.busy && !entry?.closing && !entry?.checking
      && entry?.live?.status.activity !== "unknown" && !request.needsConfirmation,
    answers: entry?.questionDrafts?.[requestId] ?? {},
  };
}

export function TrialRequestCard({ request, agent = "codex", verified, versionUnverified, disabled, onAnswer, questionDraft, onEditQuestion, visible = true, readCurrent }: {
  request: WireRequest;
  /** The conversation's agent: its name is in the card's words; Gemini and Grok say a little more (C3a step 6). */
  agent?: TrialAgent;
  verified: boolean;
  versionUnverified?: string | null;
  disabled: boolean;
  /** The card is really on the screen: no other screen, nor the dashboard, covers it. A card that is not does not move on by itself. */
  visible?: boolean;
  /** What the shared store says now; the deadline reads it, not the last drawing's copy: asked, answerable and the answers. */
  readCurrent?: () => { asked: boolean; enabled: boolean; answers: TrialQuestionDraft };
  onAnswer: (answer: WireAnswer) => void;
  questionDraft?: TrialQuestionDraft;
  onEditQuestion?: (id: string, answer: TrialQuestionDraft[string]) => void;
}) {
  const name = trialAgentNames[agent];
  const acp = trialAgentIsAcp(agent);
  const [expanded, setExpanded] = useState(false);
  const [localDraft, setLocalDraft] = useState<TrialQuestionDraft>({});
  const [page, setPage] = useState(0);
  // The move to the next question is reserved for the request, the question and the answer that asked for
  // it. A change of the shared answer, a card that turns off, another request or the reader's own input
  // cancels it, and the time being up checks the same again (C3f1 stage review F1A-17, F1B-20).
  const advance = useRef<{ timer: number; requestId: string; questionId: string; label: string; page: number } | null>(null);
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLLegendElement>(null);
  const keepFocus = useRef(false);
  const group = useId();
  const answers = onEditQuestion ? questionDraft ?? {} : localDraft;
  const edit = onEditQuestion ?? ((id, answer) => setLocalDraft(values => ({ ...values, [id]: answer })));
  const stopAdvance = () => {
    if (advance.current !== null) window.clearTimeout(advance.current.timer);
    advance.current = null;
  };
  useEffect(() => stopAdvance, []);
  // Only what the store does not have is copied here (whether the card is on the screen and can choose); the copy is
  // made before the browser paints, and the deadline reads the answers from the store itself.
  const latest = useRef({ disabled, visible, answers, requestId: request.requestId, readCurrent });
  const stillAsked = (reserved: { requestId: string; questionId: string; label: string }) => {
    const now = latest.current;
    const fresh = now.readCurrent?.();
    // With the store to ask, the card's own copy of `disabled` (made by the last drawing) is not used: what the store
    // holds is read now, and the copy only says whether the card is on the screen (F1A3-20).
    if (fresh && (!fresh.asked || !fresh.enabled)) return false;
    const answer = (fresh ? fresh.answers : now.answers)[reserved.questionId];
    return (fresh !== undefined || !now.disabled) && now.visible && now.requestId === reserved.requestId && !answer?.other
      && answer?.text === reserved.label;
  };
  useLayoutEffect(() => {
    latest.current = { disabled, visible, answers, requestId: request.requestId, readCurrent };
    if (advance.current && !stillAsked(advance.current)) stopAdvance();
  });
  // A choice that moved the page took the element that had the focus with it: the new question's heading
  // takes it, if the panel held it (a focus elsewhere is left alone).
  useLayoutEffect(() => {
    if (!keepFocus.current) return;
    keepFocus.current = false;
    heading.current?.focus();
  }, [page]);
  // Escape only what the person sees. Selected labels and permission replies retain their wire values.
  const claude = trialAgentIsClaudePort(agent);
  const display = claude || request.type !== "question"
    ? visibleApprovalText : (text: string) => text;
  if (request.type === "question") {
    // C3f1 step 7 (T3's ComposerPendingUserInputPanel): one question at a time, with its place and
    // numbered choices; a choice moves to the next question after 200ms, and digit keys pick a choice
    // while the panel has the focus (T3 listens on the whole document; here a terminal in another tab
    // keeps its digits). A digit is taken only without Shift, Meta, Ctrl or Alt, on a card that can choose,
    // and for a number that is a choice; anything else is left to the page (F1A-19).
    const count = request.questions.length;
    const current = Math.min(page, Math.max(0, count - 1));
    const question = request.questions[current];
    const reason = claude ? request.questions[0]?.reason : undefined;
    const isMulti = (item: WireQuestion) => claude && item.multiSelect === true;
    const multiple = question && isMulti(question);
    const draft = question ? answers[question.id] : undefined;
    const selected = draft?.other ? [] : draft?.selected ?? [];
    const response = (item: WireQuestion) => {
      const answer = answers[item.id];
      if (isMulti(item) && !answer?.other) return answer?.selected ?? [];
      return answer?.text?.trim() ? [answer.text] : [];
    };
    const complete = count > 0 && request.questions.every(item => !item.isSecret && response(item).length > 0);
    const last = current >= count - 1;
    const choose = (label: string) => {
      if (!question || disabled || question.isSecret) return;
      if (multiple) {
        // A checkbox only changes this draft. The reader decides when the selection is complete.
        stopAdvance();
        edit(question.id, { other: false, text: "",
          selected: selected.includes(label) ? selected.filter(value => value !== label) : [...selected, label] });
        return;
      }
      edit(question.id, { other: false, text: label });
      stopAdvance();
      // A card that is covered reserves nothing: the move starts from the next choice made while it is shown.
      if (last || !visible) return;
      const reserved = { timer: 0, requestId: request.requestId, questionId: question.id, label, page: current + 1 };
      reserved.timer = window.setTimeout(() => {
        advance.current = null;
        if (!stillAsked(reserved)) return;
        keepFocus.current = !!panel.current?.contains(document.activeElement);
        setPage(reserved.page);
      }, 200);
      advance.current = reserved;
    };
    const move = (to: number) => {
      stopAdvance();
      setPage(to);
    };
    return <section ref={panel} className="trial-conversation__request cmux-dashboard-qcard is-compact" aria-label={`${name} からの質問`} onKeyDown={event => {
      const target = event.target as HTMLElement;
      if (event.defaultPrevented || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || !question?.options) return;
      if (disabled || question.isSecret) return;
      if (target.closest("textarea, select, [contenteditable]:not([contenteditable=\"false\"])")) return;
      if (target instanceof HTMLInputElement && target.type !== "radio" && target.type !== "checkbox") return;
      const option = /^[1-9]$/.test(event.key) ? question.options[Number(event.key) - 1] : undefined;
      if (!option) return;
      event.preventDefault();
      choose(option.label);
    }}>
      {question && <>
        <header className="trial-request__head">
          <span className="trial-request__kind">{name} からの質問</span>
          {count > 1 && <span className="trial-request__progress">{current + 1}/{count}</span>}
        </header>
        {reason && <pre className="trial-request__reason" tabIndex={0}>{display(reason)}</pre>}
        <fieldset key={question.id} disabled={disabled || question.isSecret}>
          <legend ref={heading} tabIndex={-1}>{
            // The ACP ports put a fixed "Question" where Codex's questions have their own heading.
            (acp && question.header === "Question") || !question.header ? "質問" : display(question.header)}</legend>
          <p>{display(question.question)}{multiple && "（複数選択可）"}</p>
          {agent === "gemini" && question.reason && <pre className="trial-request__reason" tabIndex={0}>{visibleApprovalText(question.reason)}</pre>}
          {question.options?.map((option, index) => <label key={option.label} className="trial-conversation__option">
            <input type={multiple ? "checkbox" : "radio"} name={group + question.id}
              checked={multiple ? selected.includes(option.label) : !draft?.other && draft?.text === option.label}
              onChange={() => choose(option.label)} />
            <span className="trial-request__number" aria-hidden="true">{index + 1}</span>
            <span>{display(option.label)}<small style={claude ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : undefined}>
              {display(option.description)}
            </small></span>
          </label>)}
          {question.isOther && !!question.options?.length && <button type="button" aria-pressed={!!answers[question.id]?.other}
            onClick={() => {
              stopAdvance();
              const now = answers[question.id];
              edit(question.id, { other: true, text: now?.other ? now.text : "" });
            }}>その他</button>}
          {(!question.options?.length || answers[question.id]?.other) && <label>
            回答
            <textarea value={answers[question.id]?.text ?? ""} onChange={event => {
              stopAdvance();
              edit(question.id, { other: true, text: event.target.value });
            }} />
          </label>}
        </fieldset>
      </>}
      <div className="trial-request__actions">
        {current > 0 && <button type="button" onClick={() => move(current - 1)}>前へ</button>}
        {!last && <button type="button" disabled={!question || !response(question).length} onClick={() => move(current + 1)}>次へ</button>}
        {last && <button type="button" className="trial-request__primary" disabled={disabled || !complete}
          onClick={() => onAnswer({ decision: "respond", answers: Object.fromEntries(
            request.questions.map(item => [item.id, response(item)]),
          ) })}>回答を送る</button>}
        <button type="button" disabled={disabled} onClick={() => onAnswer({ decision: "decline" })}>回答しない</button>
      </div>
    </section>;
  }
  // C3f1 step 7 (T3's TimelinePendingApprovalRow): the kind, what it acts on, the reason and that it waits.
  // The whole content still has to be opened before a one-time approval (mycmux's rule, C2).
  const details = trialRequestDetails(request, agent);
  const canAccept = trialApprovalAllowed(request) && details.some(line => line.trim());
  const codex = agent === "codex";
  const network = codex && request.type === "commandApproval" ? approvalNetworkTarget(request.networkContext) : "";
  const kind = request.type === "fileApproval" ? "ファイルの変更"
    : claude ? (request.command?.startsWith("計画の確認\n") ? "計画" : "操作")
    : network || (!codex && !request.command && request.networkContext != null) ? "ネットワークへの接続"
    : request.command ? "コマンドの実行" : "操作";
  const target = trialRequestTarget(request, display);
  return <section className="trial-conversation__request cmux-dashboard-qcard is-compact" aria-label={`${name} からの承認依頼`}>
    <header className="trial-request__head">
      <span className="trial-request__kind">{kind}の承認</span>
      <span className="trial-request__waiting">承認を待っています</span>
    </header>
    {target && <code className="trial-request__target">
      {network && request.type === "commandApproval" && !!display(request.command ?? "").trim() &&
        <span className="trial-request__target">{display(network)}</span>}
      {target}
    </code>}
    {request.reason && <p className="trial-request__reason">{display(request.reason)}</p>}
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{canAccept && !expanded ? "内容を確認（開くと許可できます）" : "内容を確認"}</summary>
      <pre className="trial-request__detail" tabIndex={0}>{details.map(display).join("\n")}</pre>
    </details>
    {!verified && <p role="note">
      {uncheckedVersionNote(name, versionUnverified && display(versionUnverified))}
      {canAccept && "内容を確かめてから許可してください。"}
    </p>}
    {!canAccept && (codex ? <p>{codexApprovalRefusal(request)}</p>
      : <p>この依頼は、ここでは許可できません。必要な時は「拒否」を押して、端末の {trialAgentCommand(agent)} で頼み直してください。</p>)}
    <div className="trial-request__actions">
      <button type="button" className="trial-request__primary" disabled={disabled || !canAccept || !expanded} onClick={() => onAnswer({ decision: "accept" })}>今回だけ許可</button>
      <button type="button" disabled={disabled} onClick={() => onAnswer({ decision: "decline" })}>拒否</button>
    </div>
  </section>;
}

function codexApprovalRefusal(request: Exclude<WireRequest, { type: "question" }>): string {
  if (request.type === "fileApproval") {
    if (request.grantRoot) return "今後の書き込みも求められているため、許可できません。";
    if (!request.changes.length) return "変更内容を確認できないため、許可できません。";
  } else if (request.additionalPermissions && Object.keys(request.additionalPermissions).length) {
    return "追加の権限を求められているため、許可できません。";
  }
  return "内容をすべて確認できないか、今回だけの許可を選べないため、許可できません。";
}

/** One line naming what an approval acts on: the command's first line, the files, or the host. */
function trialRequestTarget(request: Exclude<WireRequest, { type: "question" }>, display: (text: string) => string): string {
  if (request.type === "fileApproval") {
    const [first, ...rest] = request.changes;
    return first ? display(first.path) + (rest.length ? ` ほか ${rest.length} 件` : "") : "";
  }
  const line = display(request.command ?? "").trim().split(/\r?\n/, 1)[0]?.trim();
  if (line) return line;
  const network = request.networkContext && typeof request.networkContext === "object"
    ? request.networkContext as Record<string, unknown> : null;
  return network ? display([network.protocol, network.host].filter(value => typeof value === "string" && value).join(" ")) : "";
}
