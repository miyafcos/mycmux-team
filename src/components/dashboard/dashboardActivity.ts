import { matchesReadObservation } from "../../stores/liveBriefStore";
import { dashboardStrings } from "./dashboardStrings";
import { resolveDisplayState, type DashboardCardModel } from "./dashboardModel";

const workKinds = ["command", "agent", "monitor"] as const;

/** A missing summary cannot be reconstructed from the wakeup-inclusive autonomy count. */
export function dashboardBackgroundWork(card: DashboardCardModel) {
  const { brief, attention, readObservation, tab } = card;
  const work = brief?.autonomy?.runningBackground;
  // While a cleared conversation has no record, only the verified process
  // can supply a running-work summary. It is not a successful transcript read.
  const waiting = card.telemetryHealth === "unavailable" && brief?.telemetryHealth === "unavailable"
    && brief.telemetryDetail === "recordNotFound" && (brief.agentKind === "claude" || brief.agentKind === "claude-codex");
  if (!work || !brief || (!waiting && (card.telemetryHealth !== "live" || brief.telemetryHealth !== "live"))
    || card.neverStarted || card.stall?.reason === "pty_dead" || card.volatileMetadata?.ptyAlive === false) return null;
  // The shell and its saved association can outlive the agent process.
  const live = card.volatileMetadata;
  if (live && live.liveAgentObservationKnown !== false) {
    const kind = live.liveAgentKind;
    if (kind === null || (kind && kind !== brief.agentKind
      && !(kind === "claude" && brief.agentKind === "claude-codex"))) return null;
    if (live.liveAgentSessionId && live.liveAgentSessionId !== brief.agentSessionId) return null;
  }
  const kind = card.metadata?.agentKind ?? tab.agentKind ?? card.agentKind;
  const conversation = card.metadata?.agentSessionId ?? tab.agentSessionId ?? tab.claudeSessionId;
  if (tab.sessionId !== brief.ptySessionId || kind !== brief.agentKind
    || (conversation && conversation !== brief.agentSessionId)
    || (attention && attention.sessionId !== tab.sessionId)
    || (attention?.sessionEpoch != null && attention.sessionEpoch !== brief.ptyGeneration)
    || (readObservation && !matchesReadObservation(brief, readObservation))) return null;
  const at = waiting ? brief.updatedAt : readObservation?.lastSuccessfulReadAt ?? brief.lastSuccessfulReadAt;
  const now = card.now ?? Date.now();
  if (!at || !Number.isFinite(at) || at > now + 15_000 || now - at > 30_000) return null;

  const kinds = workKinds.filter(key => Number.isSafeInteger(work[key]) && work[key] > 0);
  if (!kinds.length) return null;
  const exact = !work.partial && (kind === "claude" || kind === "claude-codex") && brief.autonomy?.backgroundState === "known"
    && workKinds.every(key => Number.isSafeInteger(work[key]) && work[key] >= 0);
  return { count: exact ? work.command + work.agent + work.monitor : null, kinds };
}

/** Keep list and conversation headers on the same description. */
export function dashboardActivity(card: DashboardCardModel): string | null {
  const state = resolveDisplayState(card);
  if (state === "delegated" && card.delegationParent) {
    return dashboardStrings.delegatedTo(card.delegationParent.label);
  }
  if (state === "delegationUnknown") return dashboardStrings.stateDelegationUnknown;
  if (state !== "running" || card.telemetryHealth !== "live") return null;
  const autonomy = card.brief?.autonomy;
  if ((autonomy?.openToolCount ?? 0) > 0) return card.activityText || dashboardStrings.stateRunning;
  if ((autonomy?.armedBackgroundCount ?? 0) > 0) {
    // Only the separate badge knows which jobs are running. This count includes wakeups.
    return dashboardStrings.stateRunning;
  }
  if (autonomy?.turnState === "unknown" || autonomy?.backgroundState === "unknown") return dashboardStrings.turnStateUnknown;
  if ((autonomy?.pendingNotificationCount ?? 0) > 0) return dashboardStrings.modelResponseWait;
  return autonomy ? dashboardStrings.modelResponseWait : card.activityText || dashboardStrings.stateRunning;
}
