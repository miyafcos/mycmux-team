import { useId, useState } from "react";
import type { AgentWireTabProjection } from "../../lib/agentWireProduct";
import { trialRequestDetails } from "../../lib/agentWireConversation";
import type { WireAnswer, WireRequest } from "../../lib/agentWireTypes";
import {
  closeTrialConversation, editTrialDraft, editTrialQuestion, loadTrialHistory, openTrialConversation, refreshTrialWindow, respondToTrialRequest,
  stopTrialTurn, submitTrialDraft, trialError, useTrialConversationStore, useTrialEntry, type TrialQuestionDraft,
} from "../../stores/trialConversationStore";
import { ChatTranscript } from "../dashboard/ChatTranscript";
import { TrialReplyComposer } from "../dashboard/ReplyComposer";
import "./TrialConversation.css";

export function TrialConversation({ tab, visible = true }: { tab: AgentWireTabProjection; visible?: boolean }) {
  const row = useTrialEntry(tab.tabId, visible);
  const ready = useTrialConversationStore(state => state.ready && !state.accountSwitch);
  const placementError = useTrialConversationStore(state => state.placementError);
  const refreshing = useTrialConversationStore(state => state.refreshing);
  const current = row.live?.status;
  const pending = row.ownsLive ? current?.pending ?? [] : [];
  const activity = row.ownsLive ? current?.activity : row.stopped ? "stopped" : "unknown";
  const disabled = !ready || !!row.busy || !!row.closing || !!row.checking || !visible;
  const activeTurn = row.ownsLive ? current?.activeTurnId : null;
  const canSend = !disabled && !pending.length && (activity === "ready" || activity === "turning");
  const hasMore = !row.history?.boundary || row.history.next !== row.history.boundary.fixedEnd;
  const hasEarlier = Boolean(row.history?.pages[0] && row.history.pages[0].start !== "0");
  const visiblyFailed = current?.lastTurn?.status === "failed";
  return (
    <div className="trial-conversation" data-trial-conversation={tab.tabId} data-pane-hover-focus-blocker="true">
      <div className="trial-conversation__status">
        {row.closeRunning ? "タブを閉じています…" : null}
        {!row.closeRunning && row.checking ? "会話を確認しています…" : null}
        {!row.closeRunning && !row.checking && activity === "stopped" ? "停止中" : null}
        {!row.closeRunning && !row.checking && activity === "unknown" ? "会話の状態を確認できません" : null}
        {activity === "sending" ? "送信中…" : null}
        {activity === "turning" && !pending.length ? "応答中…" : null}
        {pending.length > 0 ? "応答を待っています" : null}
        {visiblyFailed ? "Codex の応答が途中で終了しました。" : null}
        {row.ownsLive && row.live?.rateLimits?.primary && <span>Codex の利用枠 {row.live.rateLimits.primary.usedPercent}% 使用</span>}
        {row.pendingClose && <button type="button" disabled={!ready || !visible || row.busy}
          onClick={() => void closeTrialConversation(tab)}>停止の結果を確認する</button>}
        {row.stopped && <button type="button" disabled={disabled} onClick={() => void openTrialConversation(tab.place, tab.tabId)}>会話を続ける</button>}
        {activeTurn && <button type="button" disabled={disabled} onClick={() => void stopTrialTurn(tab.tabId, activeTurn)}>応答を止める</button>}
      </div>
      {placementError && <div role="alert" className="trial-conversation__error">
        {placementError}
        <button type="button" disabled={refreshing} onClick={() => void refreshTrialWindow()}>もう一度確認する</button>
      </div>}
      {(row.error || row.live?.error) && <div role="alert" className="trial-conversation__error">
        {row.error ?? trialError(row.live?.error)}
      </div>}
      <ChatTranscript trial={{ items: row.live?.items ?? [], omitted: row.live?.omitted === true,
        history: row.history?.pages ?? [], boundary: row.history?.boundary,
        subscriptionId: current?.conversation.subscriptionId }} />
      {hasEarlier && <div role="status" className="trial-conversation__history">
        前の履歴があります。読み込んだ範囲を検索できます。
        <button type="button" disabled={disabled} onClick={() => void loadTrialHistory(tab.tabId, "previous")}>前の履歴を読む</button>
      </div>}
      {row.historyChanged && <button type="button" className="trial-conversation__history" disabled={disabled}
        onClick={() => void loadTrialHistory(tab.tabId, "restart")}>履歴を先頭から読み直す</button>}
      {row.hasHistory && hasMore && <button type="button" className="trial-conversation__history"
        disabled={disabled} onClick={() => void loadTrialHistory(tab.tabId)}>
        {row.history ? "履歴の続きを読む" : "保存された履歴を読む"}
      </button>}
      {pending.length > 0 && <div className="trial-conversation__requests">
        {pending.map(request => <TrialRequestCard
          key={JSON.stringify(request)}
          request={request}
          disabled={disabled || activity === "unknown" || !!request.needsConfirmation}
          verified={row.verifiedVersion === true}
          questionDraft={row.questionDrafts?.[request.requestId]}
          onEditQuestion={(id, answer) => {
            if (current) editTrialQuestion(tab.tabId, current.conversation, request.requestId, id, answer);
          }}
          onAnswer={answer => void respondToTrialRequest(tab.tabId, request, answer)}
        />)}
      </div>}
      <TrialReplyComposer
        draft={row.draft ?? ""}
        readOnly={disabled || (!row.ownsLive && !row.stopped)}
        canSend={canSend}
        sending={row.busy === true}
        label={activity === "turning" ? "途中で追加" : "送信"}
        onChange={draft => editTrialDraft(tab.tabId, draft)}
        onSend={() => void submitTrialDraft(tab.tabId)}
      />
    </div>
  );
}

export function TrialRequestCard({ request, verified, disabled, onAnswer, questionDraft, onEditQuestion }: {
  request: WireRequest;
  verified: boolean;
  disabled: boolean;
  onAnswer: (answer: WireAnswer) => void;
  questionDraft?: TrialQuestionDraft;
  onEditQuestion?: (id: string, answer: TrialQuestionDraft[string]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [localDraft, setLocalDraft] = useState<TrialQuestionDraft>({});
  const group = useId();
  const answers = onEditQuestion ? questionDraft ?? {} : localDraft;
  const edit = onEditQuestion ?? ((id, answer) => setLocalDraft(values => ({ ...values, [id]: answer })));
  if (request.type === "question") {
    const complete = request.questions.length > 0 && request.questions.every(question => answers[question.id]?.text?.trim() && !question.isSecret);
    return <section className="trial-conversation__request" aria-label="Codex からの質問">
      {request.questions.map(question => <fieldset key={question.id} disabled={disabled || question.isSecret}>
        <legend>{question.header || "質問"}</legend>
        <p>{question.question}</p>
        {question.options?.map(option => <label key={option.label} className="trial-conversation__option">
          <input type="radio" name={group + question.id}
            checked={!answers[question.id]?.other && answers[question.id]?.text === option.label}
            onChange={() => edit(question.id, { other: false, text: option.label })} />
          <span>{option.label}<small>{option.description}</small></span>
        </label>)}
        {question.isOther && !!question.options?.length && <button type="button" aria-pressed={!!answers[question.id]?.other}
          onClick={() => edit(question.id, { other: true, text: "" })}>その他</button>}
        {(!question.options?.length || answers[question.id]?.other) && <label>
          回答
          <textarea value={answers[question.id]?.text ?? ""} onChange={event =>
            edit(question.id, { other: true, text: event.target.value })} />
        </label>}
      </fieldset>)}
      <button type="button" disabled={disabled || !complete}
        onClick={() => onAnswer({ decision: "respond", answers: Object.fromEntries(
          request.questions.map(question => [question.id, [answers[question.id]!.text]]),
        ) })}>回答を送る</button>
      <button type="button" disabled={disabled} onClick={() => onAnswer({ decision: "decline" })}>回答しない</button>
    </section>;
  }
  const details = trialRequestDetails(request);
  const canAccept = verified && request.canAccept && details.join("").trim().length > 0;
  return <section className="trial-conversation__request" aria-label="Codex からの承認依頼">
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{request.type === "fileApproval" ? "ファイルの変更" : request.command ? "コマンドの実行" : "ネットワークへの接続"}の内容を確認</summary>
      <pre>{details.join("\n")}</pre>
    </details>
    {!canAccept && <p>操作の内容か Codex の版を確認できないため、許可できません。</p>}
    <button type="button" disabled={disabled || !canAccept || !expanded} onClick={() => onAnswer({ decision: "accept" })}>今回だけ許可</button>
    <button type="button" disabled={disabled} onClick={() => onAnswer({ decision: "decline" })}>拒否</button>
  </section>;
}
