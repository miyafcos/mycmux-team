import { OptimisticContent } from "../dashboard/AttachmentImages";
import { useEffect, useLayoutEffect, type ComponentProps, type RefObject } from "react";
import { canRetryDashboardMessage, dashboardRetryBusy, useComposerStore, type DashboardOptimisticMessage } from "../../stores/composerStore";
import type { LiveSessionBrief, SemanticEventEnvelope, TranscriptDescriptor } from "../../lib/livebrief";
import type { SessionAttention } from "../../stores/sessionAttentionStore";
import type { DashboardCardModel } from "../dashboard/dashboardModel";
import { isInitialQuestionReadFailure, QuestionCard } from "../dashboard/QuestionCard";
import { ReplyComposer } from "../dashboard/ReplyComposer";
import { DashboardStatusMark } from "../dashboard/DashboardUi";
import { dashboardStrings } from "../dashboard/dashboardStrings";
import { agentTabStrings } from "./agentTabStrings";
import { questionModel } from "../dashboard/interventionRouting";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
import { useArchiveDescriptor } from "../dashboard/useTranscriptHistory";
import { AgentTabLiveStrip } from "./AgentTabLiveStrip";

const EMPTY: readonly DashboardOptimisticMessage[] = [];
export function AgentTabOptimisticMessages({ sessionId, events, archiveEnabled, switchPending }: {
  switchPending?: boolean;
  sessionId: string; events: readonly SemanticEventEnvelope[]; archiveEnabled: boolean;
}) {
  const messages = useComposerStore(s => s.dashboardOptimisticMessagesBySession[sessionId] ?? EMPTY);
  const collapse = useComposerStore(s => s.collapseDashboardOptimisticMessages);
  const retry = useComposerStore(s => s.requestDashboardOptimisticRetry);
  const retryBusy = useComposerStore(s => dashboardRetryBusy(s, sessionId));
  useEffect(() => {
    if (!archiveEnabled) collapse(sessionId, events.flatMap(event =>
      event.kind.type === "userMessage" ? [{ text: event.kind.text, occurredAt: event.occurredAt, occurrenceId: event.eventId, keepImages: true }] : []));
  }, [collapse, sessionId, events, archiveEnabled]);
  return messages.length ? <div className="cmux-dashboard-optimistic-messages" aria-live="polite">
    {messages.map(message => <div key={message.id} data-dashboard-optimistic-message={message.id} data-delivery-state={message.state}
      className={`cmux-dashboard-msg is-user is-optimistic is-${message.state}`}>
      <div className="cmux-dashboard-msg-who"><DashboardStatusMark
        state={message.state === "sent" && message.error ? "unknown" : message.state}
        label={message.state === "sending" ? dashboardStrings.composerMessageSending : message.state === "sent" ? message.error ? dashboardStrings.dispatchUnconfirmed : dashboardStrings.composerMessageSent : dashboardStrings.composerMessageFailed} /></div>
      <OptimisticContent message={message} />
      {message.state === "failed" ? <div className="cmux-dashboard-optimistic-retry">
        <span>{message.error ?? dashboardStrings.composerMessageFailed}</span>
        {canRetryDashboardMessage(message) ? <button type="button" disabled={switchPending || retryBusy} onClick={() => retry(sessionId, message.id)}>{dashboardStrings.composerRetry}</button> : null}
      </div> : null}
    </div>)}
  </div> : null;
}

// A screen question may arrive before either the archive poll or the brief.
// Mount a fresh check for each question, before rendering or marking it read.
function TabQuestion(props: ComponentProps<typeof QuestionCard>) {
  const { displayed } = props;
  const current = useArchiveDescriptor(displayed?.ptySessionId ?? null, displayed?.tabId ?? null, !!displayed, displayed?.expectedAgentKind);
  if (displayed && current?.expectedAgentSessionId !== displayed.expectedAgentSessionId) return null;
  return <QuestionCard {...props} />;
}

export function AgentTabConversationControls({ sessionId, tabId, agentKind, live, brief, events, attention, card, cards, inputRef, active, onTerminal, displayed, switchPending }: {
  displayed?: TranscriptDescriptor; switchPending?: boolean;
  sessionId: string; tabId: string | null; agentKind: string; live: boolean; brief?: LiveSessionBrief; events: readonly SemanticEventEnvelope[]; attention?: SessionAttention;
  card: DashboardCardModel | null; cards: readonly DashboardCardModel[]; inputRef: RefObject<HTMLTextAreaElement | null>; active: boolean; onTerminal: () => void;
}) {
  useLayoutEffect(() => {
    const input = inputRef.current;
    // When this optional chunk finishes loading, complete the panel's focus
    // request without taking focus from a search, question, or global dialog.
    if (active && input && !input.disabled && input.closest("[data-terminal-transcript-panel]") === document.activeElement) input.focus();
  }, [active, inputRef]);
  const ask = useAskQuestionStore(s => s.bySession[sessionId]);
  const model = questionModel(brief, events);
  const askHandled = Boolean(ask?.screen && (!attention || attention.kind === "input"));
  const ended = brief?.telemetryHealth === "ended";
  const needsInput = !ended && Boolean(brief?.pendingInputKind || brief?.pendingPrompt || attention?.kind === "input" || attention?.kind === "approval");
  const needsTerminal = needsInput && !askHandled && (!model?.canSend || isInitialQuestionReadFailure(ask));
  return <>
    <div className="agent-tab-conversation-question">
      {!switchPending && needsTerminal ? <button type="button" className="agent-tab-terminal-required" onClick={onTerminal}>{agentTabStrings.terminalRequired}</button> : null}
      {!switchPending && !ended ? <TabQuestion
        key={askHandled && displayed ? JSON.stringify([displayed.expectedAgentSessionId, ask?.revision, attention?.attentionId]) : undefined}
        displayed={askHandled ? displayed : undefined}
        sessionId={sessionId} brief={brief} events={events} attention={attention} terminalActionShown={needsTerminal}
        targetLabel={card?.label ?? agentTabStrings.conversation} onFocusComposer={question => {
          useComposerStore.getState().beginAnswer(sessionId, question);
          inputRef.current?.focus();
        }} /> : null}
    </div>
    <AgentTabLiveStrip sessionId={sessionId} tabId={tabId} agentKind={agentKind} live={live} needsInput={needsInput} />
    <ReplyComposer tabSessionId={sessionId} tabAgentKind={agentKind} displayed={displayed} switchPending={switchPending} onSlashCommandSent={onTerminal} card={card} inputRef={inputRef} mentionTargets={cards} questionActive={!ended && (needsInput || askHandled || !!model)} showSuggestions={false} showsSentBubbles />
  </>;
}
