import { useEffect } from "react";
import type { SemanticEventEnvelope } from "../../lib/livebrief";
import { canRetryDashboardMessage, dashboardRetryBusy, useComposerStore, type DashboardOptimisticMessage } from "../../stores/composerStore";
import { OptimisticContent } from "./AttachmentImages";
import { DashboardStatusMark, DashboardUiScope } from "./DashboardUi";
import { dashboardStrings } from "./dashboardStrings";
import { SeatWorkLine } from "./SeatWorkLine";

const EMPTY: readonly DashboardOptimisticMessage[] = [];

/** Drops a sent message once the recent events hold it. An archive reports its own rows instead. */
export function useSentEchoes(sessionId: string, events: readonly SemanticEventEnvelope[] | null): void {
  const collapse = useComposerStore(state => state.collapseDashboardOptimisticMessages);
  useEffect(() => {
    const echoes = events?.flatMap(event => event.kind.type === "userMessage"
      ? [{ text: event.kind.text, occurredAt: event.occurredAt, occurrenceId: event.eventId, keepImages: true }] : []);
    if (echoes?.length) collapse(sessionId, echoes);
  }, [collapse, sessionId, events]);
}

function deliveryLabel(message: DashboardOptimisticMessage): string {
  if (message.state === "sending") return dashboardStrings.composerMessageSending;
  return message.error ? dashboardStrings.dispatchUnconfirmed : dashboardStrings.composerMessageSent;
}

/** Messages sent from here that the record does not hold yet. */
function SentMessages({ sessionId, retryDisabled }: { sessionId: string; retryDisabled: boolean }) {
  const messages = useComposerStore(state => state.dashboardOptimisticMessagesBySession[sessionId] ?? EMPTY);
  const retry = useComposerStore(state => state.requestDashboardOptimisticRetry);
  const retryBusy = useComposerStore(state => dashboardRetryBusy(state, sessionId));
  if (!messages.length) return null;
  return <div className="cmux-dashboard-optimistic-messages" aria-live="polite">
    {messages.map(message => <div key={message.id} className="cmux-own">
      {message.state === "failed" ? null
        : <DashboardStatusMark className="cmux-own-time" state={message.state === "sent" && message.error ? "unknown" : message.state}
          showUnknown label={deliveryLabel(message)} />}
      <div data-dashboard-optimistic-message={message.id} data-delivery-state={message.state}
        className={`cmux-dashboard-msg is-user is-optimistic is-${message.state}`}>
        <OptimisticContent message={message} />
        {message.state === "failed" ? <div className="cmux-dashboard-optimistic-retry">
          <span>{message.error ?? dashboardStrings.composerMessageFailed}</span>
          {canRetryDashboardMessage(message) ? <button type="button" disabled={retryDisabled || retryBusy}
            onClick={() => retry(sessionId, message.id)}>{dashboardStrings.composerRetry}</button> : null}
        </div> : null}
      </div>
    </div>)}
  </div>;
}

/** What follows the last record: messages on their way, then what the AI is doing. */
export function ConversationTail({ sessionId, agentKind, visible = true, ended = false, retryDisabled = false }: {
  sessionId: string; agentKind?: string; visible?: boolean; ended?: boolean; retryDisabled?: boolean;
}) {
  return <DashboardUiScope dashboard>
    <SentMessages sessionId={sessionId} retryDisabled={retryDisabled} />
    {ended ? null : <SeatWorkLine sessionId={sessionId} agentKind={agentKind} visible={visible} />}
  </DashboardUiScope>;
}
