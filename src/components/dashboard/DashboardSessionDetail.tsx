import { activityAgeMinutes } from "../../lib/activityAge";
import { Info } from "lucide-react";
import { useContext } from "react";
import { DashboardColumnContext } from "./dashboardColumnContext";
import { DashboardGlyph, DashboardStatusMark } from "./DashboardUi";
import { useRecentInputStore } from "../../stores/recentInputStore";
import { attentionDetail } from "../../stores/sessionAttentionStore";
import { stallLabel } from "./DashboardSessionList";
import { terminalAgentKind, type DashboardCardModel } from "./dashboardModel";
import { isRecordlessAgentKind } from "../../lib/agentDisplayKind";
import { dashboardStrings } from "./dashboardStrings";

function SummaryLine({ label, value }: { label: string; value: string }) {
  return <div className="cmux-dashboard-telemetry-fallback-line">
    <DashboardGlyph icon={Info} label={label} className="cmux-dashboard-telemetry-fallback-label" />
    <span>{value}</span>
  </div>;
}

/** telemetry が生きていない時に、xterm 側から拾える分だけ中央チャット面に出す。 */
export function DashboardTelemetryFallback({ card, now, quiet = false }: { card: DashboardCardModel; now: number; quiet?: boolean }) {
  const shell = useContext(DashboardColumnContext) === "shell";
  const recentInput = useRecentInputStore((store) => shell ? undefined : store.recentBySession[card.tab.sessionId]);
  const asking = attentionDetail(card.attention);
  const stallMinutes = activityAgeMinutes(card.stall?.since, now);
  if (shell) {
    const since = stallMinutes === null ? null : dashboardStrings.stallSince(stallMinutes);
    const detail = [asking, since].filter(Boolean).join(" · ");
    return detail ? <div className="cmux-conversation-mark">{detail}</div> : null;
  }
  if (quiet && !recentInput && !asking && stallMinutes === null && !card.lastLog) return null;
  const reason = card.neverStarted
    ? dashboardStrings.notStartedDetail
    : isRecordlessAgentKind(terminalAgentKind(card))
      ? dashboardStrings.recordUnsupported
    : card.telemetryHealth === "unavailable"
      ? dashboardStrings.telemetryUnavailable
      : dashboardStrings.telemetryUnlinked;
  return <section className="cmux-dashboard-telemetry-fallback" aria-label={dashboardStrings.fallbackTitle} title={quiet ? undefined : reason}>
    {!quiet ? <DashboardStatusMark state={card.neverStarted ? "notStarted" : "unknown"} label={reason} /> : null}
    <div className="cmux-dashboard-telemetry-fallback-lines" title={dashboardStrings.fallbackTitle} aria-label={dashboardStrings.fallbackTitle}>
      {recentInput ? <SummaryLine label={dashboardStrings.myInstructionLabel} value={recentInput.text} /> : null}
      {asking ? <SummaryLine label={dashboardStrings.agentAskingLabel} value={asking} /> : null}
      {card.stall && stallMinutes !== null
        ? <SummaryLine label={stallLabel(card.stall.reason, stallMinutes)} value={dashboardStrings.stallSince(stallMinutes)} />
        : null}
      {card.lastLog ? <div className="cmux-dashboard-telemetry-fallback-log">{card.lastLog}</div> : null}
    </div>
    {!quiet ? <DashboardGlyph icon={Info} label={dashboardStrings.fallbackHint} /> : null}
  </section>;
}
