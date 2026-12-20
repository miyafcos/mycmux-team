import { useEffect, useMemo, useState } from "react";
import { Check, ExternalLink, FileText, MessageSquareReply, RotateCcw } from "lucide-react";
import { DashboardIconButton, DashboardStatusMark } from "./DashboardUi";

import type { AttentionCard, SessionRef } from "../../lib/attentionBridge";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
import { connectAttentionStore, useAttentionStore } from "../../stores/attentionStore";
import { dashboardStrings } from "./dashboardStrings";
import { useToastStore } from "../../stores/toastStore";
import {
  buildAttentionFactCards,
  primaryActionLabel,
  sortAttentionCards,
  type AttentionFactCard,
  type AttentionFactSource,
} from "./attentionModel";
import { isInitialQuestionReadFailure, QuestionCard } from "./QuestionCard";
import "./AttentionCards.css";

export interface AttentionCardActions {
  sessionLabel: (card: AttentionCard) => string;
  openCardSession: (card: AttentionCard) => void | Promise<void>;
  openSession: (session: SessionRef) => void | Promise<void>;
  answerQuestion: (session: SessionRef) => void | Promise<void>;
  retryWorkItem: (workOrderId: string, workItemId: string) => Promise<void>;
  openWorkOrder: (workOrderId: string) => void | Promise<void>;
  resolveCard?: (id: string) => Promise<void>;
}

export interface AttentionCardsProps extends AttentionCardActions {
  /** ダッシュボードが見ているセッション。ここから事実カードを組む。 */
  sessions?: readonly AttentionFactSource[];
}

const NO_SESSIONS: readonly AttentionFactSource[] = [];

export function AttentionCards({ sessions = NO_SESSIONS, ...actions }: AttentionCardsProps) {
  const cardsById = useAttentionStore((state) => state.cardsById);
  const cardIds = useAttentionStore((state) => state.cardIds);
  const storedResolveCard = useAttentionStore((state) => state.resolveCard);
  const askBySession = useAskQuestionStore((state) => state.bySession);
  const resolveCard = actions.resolveCard ?? storedResolveCard;
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let disposed = false;
    void connectAttentionStore().then((nextDispose) => {
      if (disposed) nextDispose();
      else dispose = nextDispose;
    });
    return () => {
      disposed = true;
      dispose?.();
    };
  }, []);
  const allCards = useMemo(() => sortAttentionCards(cardIds.flatMap((id) => cardsById[id] ? [cardsById[id]!] : [])), [cardsById, cardIds]);
  const cards = useMemo(() => allCards.filter((card) => card.kind !== "agentAsked"), [allCards]);
  const askSessions = useMemo(() => Object.entries(askBySession).filter(([, state]) => (
    state.screen !== null || (state.stopReason !== null && !isInitialQuestionReadFailure(state))
  )), [askBySession]);
  // 質問は答えられる QuestionCard が出ているほうを採り、同じ席で二重に出さない。
  const askSessionIds = useMemo(() => new Set(askSessions.map(([sessionId]) => sessionId)), [askSessions]);
  const factCards = useMemo(() => buildAttentionFactCards(sessions).filter((card) => (
    card.kind !== "pendingQuestion" || !askSessionIds.has(card.sessionId)
  )), [askSessionIds, sessions]);
  const empty = factCards.length === 0 && cards.length === 0 && askSessions.length === 0;
  return <section aria-label={dashboardStrings.attentionTitle} className="cmux-attention-section" data-attention-section="true">
    {factCards.map((card) => <AttentionFactCardItem key={card.id} card={card} openSession={actions.openSession} />)}
    {askSessions.map(([sessionId]) => {
      const sourceCard = allCards.find((card) => (
        card.kind === "agentAsked"
        && card.session?.type === "pty"
        && card.session.pty_session_id === sessionId
      ));
      return <QuestionCard
        key={`ask:${sessionId}`}
        brief={undefined}
        events={undefined}
        sessionId={sessionId}
        targetLabel={sourceCard ? actions.sessionLabel(sourceCard) : sessionId}
        onFocusComposer={() => undefined}
      />;
    })}
    {cards.map((card) => <AttentionCardItem key={card.id} card={card} actions={actions} onResolve={resolveCard} />)}
    {empty ? <p className="cmux-attention-empty" data-attention-empty="true">{dashboardStrings.attentionEmpty}</p> : null}
  </section>;
}

/** 観測した事実 1 件ぶん。判定は書かず、席・本文・経過だけを出す。 */
function AttentionFactCardItem({
  card,
  openSession,
}: {
  card: AttentionFactCard;
  openSession: AttentionCardActions["openSession"];
}) {
  const [running, setRunning] = useState(false);
  const open = () => {
    if (running) return;
    setRunning(true);
    void Promise.resolve().then(() => openSession({ type: "pty", pty_session_id: card.sessionId }))
      .catch(() => useToastStore.getState().pushToast(dashboardStrings.attentionActionFailed, "error"))
      .finally(() => setRunning(false));
  };
  return <article
    className="cmux-attention-card cmux-attention-fact"
    data-attention-fact-card={card.id}
    data-attention-fact-kind={card.kind}
  >
    <div className="cmux-attention-card-head">
      <div className="cmux-attention-card-head-main">
        <button type="button" className="cmux-attention-card-session-chip" onClick={open}>{card.label}</button>
        <DashboardStatusMark state={card.kind === "pendingQuestion" ? "needsHuman" : "noUpdate"} label={dashboardStrings.attentionFactKindLabel(card.kind, card.minutes)} hasElapsed={card.minutes !== null} />
        {card.minutes === null ? null : <span className={`cmux-attention-fact-elapsed${card.kind === "pendingQuestion" ? "" : " is-stalled"}`} title={dashboardStrings.attentionFactKindLabel(card.kind, card.minutes)}>{`${card.minutes}分`}</span>}
      </div>
    </div>
    {card.prompt ? <p className="cmux-attention-fact-prompt" data-attention-fact-prompt={card.id}>{card.prompt}</p> : null}
    {card.options.length ? <ul className="cmux-attention-fact-options" data-attention-fact-options={card.id}>
      {card.options.map((option, index) => <li key={`${index}:${option}`}>{option}</li>)}
    </ul> : null}
    {card.detail ? <p className="cmux-attention-fact-detail">{card.detail}</p> : null}
    <div className="cmux-attention-card-action">
      <DashboardIconButton icon={ExternalLink} label={dashboardStrings.attentionFactOpen} aria-busy={running || undefined} onClick={open} />
    </div>
  </article>;
}

function AttentionCardItem({
  card,
  actions,
  onResolve,
}: {
  card: AttentionCard;
  actions: AttentionCardActions;
  onResolve: (id: string) => Promise<void>;
}) {
  const [result, setResult] = useState<"success" | "error" | null>(null);
  const [running, setRunning] = useState(false);
  const actionLabel = primaryActionLabel(card.primaryAction, dashboardStrings.attentionActionLabel);
  const contractGoal = card.evidence.find((item) => item.kind === "contractGoal")?.detail;
  const evidence = card.evidence.filter((item) => item.kind !== "contractGoal");
  const run = (operation: () => void | Promise<void>) => {
    if (running) return;
    setRunning(true);
    setResult(null);
    void Promise.resolve().then(operation)
      .then(() => setResult("success"))
      .catch(() => setResult("error"))
      .finally(() => setRunning(false));
  };
  const runPrimaryAction = () => run(() => {
    switch (card.primaryAction.type) {
      case "openSession":
        return actions.openSession(card.primaryAction.session);
      case "answerQuestion":
        return actions.answerQuestion(card.primaryAction.session);
      case "retryWorkItem":
        return actions.retryWorkItem(card.primaryAction.workorder_id, card.primaryAction.work_item_id);
      case "reviewConflict":
      case "raiseBudget":
        return actions.openWorkOrder(card.primaryAction.workorder_id);
      case "acknowledgeGoalReached":
        return onResolve(card.id);
    }
  });
  return <article className="cmux-attention-card" data-attention-card={card.id}>
    <div className="cmux-attention-card-head">
      <div className="cmux-attention-card-head-main">
        <button type="button" className="cmux-attention-card-session-chip" onClick={() => run(() => actions.openCardSession(card))}>{actions.sessionLabel(card)}</button>
        <DashboardStatusMark state={card.kind === "workStopped" ? "stopped" : card.kind === "agentAsked" ? "needsHuman" : card.kind === "goalReached" ? "done" : "needsReview"} label={dashboardStrings.attentionKindLabel(card.kind)} />
      </div>
      <time>{clockLabel(card.lastSeenAt)}</time>
    </div>
    {contractGoal ? <div className="cmux-attention-card-subject" data-attention-contract-goal={card.id}>{contractGoal}</div> : null}
    <dl>
      <dt className="cmux-dashboard-sr-only" title={dashboardStrings.attentionWhyNow} aria-label={dashboardStrings.attentionWhyNow} /><dd title={dashboardStrings.attentionWhyNow}>{card.whyNow}</dd>
      <dt className="cmux-dashboard-sr-only" title={dashboardStrings.attentionImpact} aria-label={dashboardStrings.attentionImpact} /><dd title={dashboardStrings.attentionImpact}>{card.impact}</dd>
      <dt className="cmux-dashboard-sr-only" title={dashboardStrings.attentionEvidence} aria-label={dashboardStrings.attentionEvidence} /><dd title={dashboardStrings.attentionEvidence}>{evidence.map((item) => <div className="cmux-attention-card-evidence" key={`${item.source}:${item.refId}`}><span>{item.detail}</span></div>)}</dd>
      <dt className="cmux-dashboard-sr-only" title={dashboardStrings.attentionReplyRoute} aria-label={dashboardStrings.attentionReplyRoute} /><dd title={dashboardStrings.attentionReplyRoute} aria-label={`${dashboardStrings.attentionReplyRoute}: ${routeLabel(card)}`}>{routeLabel(card)}</dd>
      <dt className="cmux-dashboard-sr-only" title={dashboardStrings.attentionResolution} aria-label={dashboardStrings.attentionResolution} /><dd title={dashboardStrings.attentionResolution} aria-label={`${dashboardStrings.attentionResolution}: ${resolutionLabel(card)}`}>{resolutionLabel(card)}</dd>
    </dl>
    <div className="cmux-attention-card-action">
      {card.primaryAction.type === "acknowledgeGoalReached" || card.primaryAction.type === "retryWorkItem" ? <button type="button" aria-label={actionLabel} title={actionLabel} aria-busy={running || undefined} onClick={runPrimaryAction}>{card.primaryAction.type === "retryWorkItem" ? <RotateCcw aria-hidden="true" /> : <Check aria-hidden="true" />}{actionLabel}</button> : <DashboardIconButton icon={card.primaryAction.type === "answerQuestion" ? MessageSquareReply : card.primaryAction.type === "reviewConflict" || card.primaryAction.type === "raiseBudget" ? FileText : ExternalLink} label={actionLabel} aria-busy={running || undefined} onClick={runPrimaryAction} />}
      {result ? <span className={`cmux-attention-card-action-result is-${result}`} role="status"><DashboardStatusMark state={result === "success" ? "acknowledged" : "error"} label={result === "success" ? dashboardStrings.attentionActionSucceeded : dashboardStrings.attentionActionFailed} /></span> : null}
    </div>
  </article>;
}

function routeLabel(card: AttentionCard): string {
  if (card.replyRoute.type === "none") return dashboardStrings.attentionNoReplyRoute;
  return card.replyRoute.type === "session" ? dashboardStrings.attentionReplyToSession : dashboardStrings.attentionReplyToContract;
}

function resolutionLabel(card: AttentionCard): string {
  if (card.resolutionPredicate.type === "userAcknowledged") return dashboardStrings.attentionResolveByAcknowledgement;
  if (card.resolutionPredicate.type === "workOrderInactive") return dashboardStrings.attentionResolveWhenFinished;
  return dashboardStrings.attentionResolveWhenChanged;
}

function clockLabel(value: number): string {
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
