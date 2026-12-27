import { useEffect, useState } from "react";
import type { LiveSessionBrief, SemanticEventEnvelope } from "../../lib/livebrief";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
import type { SessionAttention } from "../../stores/sessionAttentionStore";
import { dashboardStrings } from "./dashboardStrings";
import { ANSWER_SETTLES_MS, justAnswered as isJustAnswered, questionModel, waitsForAnswer } from "./interventionRouting";
import { isInitialQuestionReadFailure } from "./QuestionCard";
import { QUESTION_CARD_WAIT_MS, useHeldFor } from "./questionCardWait";

/** `justAnswered` for a component: it says so again once the time is over. */
export function useJustAnswered(sessionId: string | undefined, attention: SessionAttention | undefined): boolean {
  const ask = useAskQuestionStore(state => sessionId ? state.bySession[sessionId] : undefined);
  const answered = ask?.answered;
  const [, expire] = useState(0);
  useEffect(() => {
    const left = answered ? answered.at + ANSWER_SETTLES_MS - Date.now() : 0;
    if (left <= 0) return;
    const timer = window.setTimeout(() => expire(count => count + 1), left);
    return () => window.clearTimeout(timer);
  }, [answered]);
  return isJustAnswered(ask, attention, Date.now());
}

export interface TerminalAnswer {
  kind: "approval" | "question";
  /** What is asked, when neither the conversation above nor the card shows it. */
  question?: string;
}

/** What waits for an answer that no card in the conversation can take; null while there is nothing like that. */
export function useTerminalAnswer(
  sessionId: string, brief: LiveSessionBrief | undefined, events: readonly SemanticEventEnvelope[] | undefined,
  attention: SessionAttention | undefined,
  /** Whether the conversation above is the one read from the whole record. The other one leaves questions out. */
  archived: boolean,
): TerminalAnswer | null {
  const ask = useAskQuestionStore(state => state.bySession[sessionId]);
  const onCard = Boolean(ask?.screen && (!attention || attention.kind === "input"));
  const unread = isInitialQuestionReadFailure(ask);
  const model = questionModel(brief, events, attention);
  const justAnswered = useJustAnswered(sessionId, attention);
  const inTerminal = waitsForAnswer(brief, attention) && !justAnswered && !onCard && (unread || !model?.canSend);
  const approval = attention?.kind === "approval";
  const noCardCame = useHeldFor(inTerminal && !approval, QUESTION_CARD_WAIT_MS);
  if (!inTerminal || !approval && !noCardCame) return null;
  if (approval) return { kind: "approval" };
  // The record's own question is drawn above with all its choices, and an answer that stopped leaves its question on the card.
  const shown = archived && brief?.promptEventId?.startsWith("question:") || ask?.stopReason && !unread;
  return { kind: "question", question: shown ? undefined : model?.prompt };
}

/** Says what waits, with the way to the terminal where it is answered. */
export function TerminalAnswerRow({ answer, disabled, title, onTerminal }: {
  answer: TerminalAnswer; disabled?: boolean; title?: string; onTerminal: () => void;
}) {
  return <div className="cmux-terminal-answer" role="status">
    <span>{answer.kind === "approval" ? dashboardStrings.approvalWaits : answer.question ?? dashboardStrings.questionWaits}</span>
    <button type="button" disabled={disabled} title={title} onClick={event => { event.stopPropagation(); onTerminal(); }}>
      {dashboardStrings.answerInTerminal}
    </button>
  </div>;
}
