import { useEffect, useLayoutEffect, type ComponentProps, type RefObject } from "react";
import { useComposerStore } from "../../stores/composerStore";
import type { LiveSessionBrief, SemanticEventEnvelope, TranscriptDescriptor } from "../../lib/livebrief";
import type { SessionAttention } from "../../stores/sessionAttentionStore";
import type { DashboardCardModel } from "../dashboard/dashboardModel";
import { QuestionCard } from "../dashboard/QuestionCard";
import { answerWithDigit, plainDigit } from "../dashboard/askQuestionDigits";
import { TerminalAnswerRow, useJustAnswered, useTerminalAnswer } from "../dashboard/TerminalAnswerRow";
import { watchAskQuestions } from "../dashboard/askQuestionWatch";
import { ReplyComposer } from "../dashboard/ReplyComposer";
import { agentTabStrings } from "./agentTabStrings";
import { questionModel, waitsForAnswer } from "../dashboard/interventionRouting";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
import { useArchiveDescriptor } from "../dashboard/useTranscriptHistory";

/** Something waits for an answer and its card is not up yet, so look again soon. */
const QUESTION_CARD_DUE_POLL_MS = 500;

// A screen question may arrive before either the archive poll or the brief.
// Mount a fresh check for each question, before rendering or marking it read.
function TabQuestion(props: ComponentProps<typeof QuestionCard>) {
  const { displayed } = props;
  const current = useArchiveDescriptor(displayed?.ptySessionId ?? null, displayed?.tabId ?? null, !!displayed, displayed?.expectedAgentKind);
  if (displayed && current?.expectedAgentSessionId !== displayed.expectedAgentSessionId) return null;
  return <QuestionCard {...props} />;
}

export function AgentTabConversationControls({ sessionId, agentKind, brief, events, attention, card, cards, inputRef, active, onTerminal, displayed, archived, switchPending, beforeSend }: {
  /** Whether the conversation is read from the whole record. */
  archived: boolean;
  displayed?: TranscriptDescriptor; switchPending?: boolean; beforeSend?: ComponentProps<typeof ReplyComposer>["beforeSend"];
  sessionId: string; agentKind: string; brief?: LiveSessionBrief; events: readonly SemanticEventEnvelope[]; attention?: SessionAttention;
  card: DashboardCardModel | null; cards: readonly DashboardCardModel[]; inputRef: RefObject<HTMLTextAreaElement | null>; active: boolean; onTerminal: () => void;
}) {
  useLayoutEffect(() => {
    const input = inputRef.current;
    // When this optional chunk finishes loading, complete the panel's focus
    // request without taking focus from a search, question, or global dialog.
    if (active && input && !input.disabled && input.closest("[data-terminal-transcript-panel]") === document.activeElement) input.focus();
  }, [active, inputRef]);
  const ask = useAskQuestionStore(s => s.bySession[sessionId]);
  const model = questionModel(brief, events, attention);
  const askHandled = Boolean(ask?.screen && (!attention || attention.kind === "input"));
  const ended = brief?.telemetryHealth === "ended";
  const terminalAnswer = useTerminalAnswer(sessionId, brief, events, attention, archived);
  const justAnswered = useJustAnswered(sessionId, attention);
  // The conversation covers the terminal, so nothing else reads the question on its screen, or sees it go.
  const cardShown = Boolean(ask?.screen);
  const readsQuestion = !ended && (agentKind === "claude" || agentKind === "claude-codex")
    && (cardShown || attention?.kind !== "approval" && waitsForAnswer(brief, attention));
  useEffect(() => readsQuestion ? watchAskQuestions([sessionId], cardShown ? undefined : QUESTION_CARD_DUE_POLL_MS) : undefined,
    [sessionId, readsQuestion, cardShown]);
  return <>
    <div className="cmux-conversation-ask" onKeyDown={event => {
      if (!ask?.screen || !/^[1-9]$/.test(event.key) || event.ctrlKey || event.metaKey || event.altKey
        || !(event.target as Element).closest("[data-ask-question-session]")) return;
      // On its card a digit chooses. The panel around it would type the digit into the input.
      event.preventDefault();
      event.stopPropagation();
      const digit = plainDigit(event.nativeEvent);
      if (digit) answerWithDigit(sessionId, digit, ...(displayed ? [{ displayed }] as const : []));
    }}>
      {!switchPending && terminalAnswer ? <TerminalAnswerRow answer={terminalAnswer} onTerminal={onTerminal} /> : null}
      {!switchPending && !ended ? <TabQuestion
        key={askHandled && displayed ? JSON.stringify([displayed.expectedAgentSessionId, ask?.revision, attention?.attentionId]) : undefined}
        displayed={askHandled ? displayed : undefined}
        sessionId={sessionId} brief={brief} events={events} attention={attention} besideTerminalRow onTerminal={onTerminal}
        targetLabel={card?.label ?? agentTabStrings.conversation} onFocusComposer={question => {
          useComposerStore.getState().beginAnswer(sessionId, question);
          inputRef.current?.focus();
        }} /> : null}
    </div>
    <ReplyComposer beforeSend={beforeSend} tabSessionId={sessionId} tabAgentKind={agentKind} displayed={displayed} switchPending={switchPending} onSlashCommandSent={onTerminal} card={card} inputRef={inputRef} mentionTargets={cards} questionActive={!ended && !justAnswered && (waitsForAnswer(brief, attention) || askHandled || !!model)} showSuggestions={false} showsSentBubbles />
  </>;
}
