import { isRecordlessAgentKind } from "./agentDisplayKind";
import type { LiveReadObservation, LiveSessionBrief } from "./livebrief";
import type { SessionStatusSignals } from "./sessionStatusSignals";
import type { SessionAttention } from "../stores/sessionAttentionStore";

export type PresentedSessionState = "needsHuman" | "running" | "done" | "error" | "unknown" | "idle" | "stopped";
export const SESSION_STATE_LABELS: Record<PresentedSessionState, string> = {
  needsHuman: "要回答", running: "作業中", done: "返答終了", error: "エラー",
  unknown: "状態確認不能", idle: "待機", stopped: "終了済み",
};
const FRESH_MS = 30_000;
const PROCESS_OBSERVATION_TTL_MS = 120_000;
const recent = (at: number | null | undefined, now: number): boolean =>
  typeof at === "number" && Number.isFinite(at) && at > 0 && at <= now + 15_000 && now - at <= FRESH_MS;

export function hasActiveTurn(brief: LiveSessionBrief | undefined): boolean {
  const turn = brief?.autonomy;
  return brief?.telemetryHealth === "live" && (turn?.turnState === "active"
    || (turn?.openToolCount ?? 0) > 0 || (turn?.armedBackgroundCount ?? 0) > 0);
}

/** Same decision for the dashboard, workspace header and live list. */
export function presentSessionState({ attention, signals, brief: reportedBrief, observation, identity: savedIdentity, dashboardSentAt, ptyAlive, liveAgentKind, liveAgentObservedAt, now = Date.now() }: {
  attention?: SessionAttention;
  signals?: SessionStatusSignals;
  brief?: LiveSessionBrief;
  observation?: LiveReadObservation;
  identity?: { sessionId: string; agentKind?: string; agentSessionId?: string };
  dashboardSentAt?: number;
  ptyAlive?: boolean;
  liveAgentKind?: string | null;
  liveAgentObservedAt?: number;
  now?: number;
}): PresentedSessionState | null {
  // The monitor names the pane's outermost agent. When that is a CLI without a
  // record, a kind, id or brief still left from the CLI before it is not about
  // this process.
  const recordless = isRecordlessAgentKind(liveAgentKind);
  const identity: typeof savedIdentity = recordless && savedIdentity ? { sessionId: savedIdentity.sessionId } : savedIdentity;
  const brief = recordless && reportedBrief?.agentKind !== liveAgentKind ? undefined : reportedBrief;
  const kind = identity?.agentKind || brief?.agentKind;
  const agent = kind === "claude" || kind === "claude-codex" || kind === "codex" || kind === "grok";
  const conflicts = (left?: string, right?: string) => !!left && !!right && left !== right;
  if (brief && (conflicts(identity?.sessionId, brief.ptySessionId)
    || conflicts(identity?.agentKind, brief.agentKind)
    || conflicts(identity?.agentSessionId, brief.agentSessionId)
    || conflicts(attention?.sessionId, brief.ptySessionId)
    || (attention?.sessionEpoch != null && attention.sessionEpoch !== brief.ptyGeneration))) return "unknown";
  if (brief?.telemetryHealth === "ended") {
    if (brief.telemetryDetail !== "readFailed") return "stopped";
    // Only a newer shell observation retires an agent request. A quiet
    // foreground agent can have an idle UI without its activity changing.
    if (agent && signals?.activity === "idle" && attention
      && (signals.lastMonitorAt ?? 0) > attention.stateSince) return "unknown";
    // Process metadata has a periodic observation time even on a quiet
    // terminal. Missing timestamps on older clients are not proof of a stall.
    if (agent && liveAgentObservedAt !== undefined && liveAgentObservedAt > 0
      && now - Math.max(liveAgentObservedAt, attention?.stateSince ?? 0,
        signals?.lastMonitorAt ?? 0, signals?.lastEvidenceAt ?? 0) >= PROCESS_OBSERVATION_TTL_MS) return "unknown";
    // Agent notifications are change events. Silence does not expire a
    // pending request while the monitor still reports a healthy session.
    if (ptyAlive !== false && signals?.health === "fresh"
      && (agent || recent(signals.lastMonitorAt, now) || recent(signals.lastEvidenceAt, now))
      && attention?.sessionId === brief.ptySessionId && attention.sessionEpoch === brief.ptyGeneration
      && (attention.kind === "input" || attention.kind === "approval")) return "needsHuman";
    return "unknown";
  }

  // A brief or monitor notification is a change event. Only the sampled read
  // time advances on every successful sweep of an unchanged conversation.
  const live = brief?.telemetryHealth === "live";
  const sampled = observation && live && observation.serviceEpoch === brief.serviceEpoch
    && observation.ptySessionId === brief.ptySessionId && observation.agentKind === brief.agentKind
    && observation.agentSessionId === brief.agentSessionId && observation.ptyGeneration === brief.ptyGeneration
    && observation.ptyInstanceId === brief.ptyInstanceId;
  if (live && observation && (!sampled || !recent(observation.lastSuccessfulReadAt, now))) return "unknown";
  const readOK = live && (sampled || recent(brief.lastSuccessfulReadAt, now));
  // Monitor evidence is sent on changes only. A CLI without a record has no
  // other clock than the periodic process observation while it stays quiet.
  const observedCli = !agent && ptyAlive !== false && recordless
    && liveAgentObservedAt !== undefined && now - liveAgentObservedAt < PROCESS_OBSERVATION_TTL_MS;
  const fresh = signals?.health === "fresh" && (agent || observedCli ||
    recent(Math.max(signals.lastMonitorAt ?? 0, signals.lastEvidenceAt ?? 0), now));
  const sent = agent && recent(dashboardSentAt, now) ? dashboardSentAt! : 0;
  const hook = signals?.hookTurnActiveAt ?? 0;
  const start = Math.max(sent, hook);
  const failed = live && brief.autonomy?.turnState === "error" && (!start || (brief.lastEventAt ?? 0) >= start);
  if (attention && fresh) {
    if (attention.kind === "input" || attention.kind === "approval") return "needsHuman";
    if (attention.kind === "error" || attention.kind === "rate_limited") return "error";
    if (failed) return "error";
    if ((attention.kind === "done" || attention.uiState === "done") && (!start || attention.stateSince >= start)) {
      const work = live && agent ? brief.autonomy : null;
      if (work && (work.openToolCount > 0 || work.armedBackgroundCount > 0)
        && (work.latestWorkStartedAt ?? 0) > attention.stateSince) return "running";
      // A delivered terminal notice can restart this parent before its next
      // tool. A read, a child's activity or an ordinary active turn cannot.
      const resumed = work?.notificationTurnStartedAt;
      // Consecutive Done hooks share the first completion's identity and stateSince.
      const completedAt = Math.max(attention.stateSince, signals?.doneObservedAt ?? 0);
      if (work?.turnState === "active" && resumed != null && resumed === work.turnStartedAt
        && attention.stateSince > 0 && resumed > completedAt && resumed <= now + 15_000
        && (kind === "claude" || kind === "claude-codex") && ptyAlive !== false
        && brief && identity?.sessionId === brief.ptySessionId && identity.agentSessionId
        && identity.agentSessionId === brief.agentSessionId && attention.sessionId === brief.ptySessionId
        && attention.sessionEpoch === brief.ptyGeneration) return "running";
      return "done";
    }
    if (!agent) {
      if (attention.uiState === "idle") return "idle";
      if (attention.uiState === "working") return "running";
      return "unknown";
    }
  }
  if (!fresh && ((attention && signals) || signals?.health === "stale" || signals?.health === "degraded")
    && !(readOK && (!attention || (identity?.agentKind && identity.agentSessionId)))) return "unknown";
  if (agent && brief && !live && brief.telemetryHealth !== "unlinked" && brief.telemetryDetail !== "recordNotFound"
      && kind !== "grok") return "unknown";
  if (live && brief.operationalState === "needsHuman") return "needsHuman";
  if (failed) return "error";
  if (hasActiveTurn(brief)) return "running";
  if (kind === "grok" && !brief?.autonomy && fresh && attention?.uiState === "working") return "running";
  const complete = live && brief.autonomy?.turnState === "complete";
  if (start && (!complete || (brief.lastEventAt ?? 0) < start)) {
    if (sent && (brief?.lastEventAt ?? 0) < sent) return "running";
    if (hook) return recent(hook, now) ? "running" : "unknown";
  }
  if (complete) return "done";
  if (kind === "grok" && !brief?.autonomy) {
    if (fresh && attention?.uiState === "idle") return "idle";
    if (live && brief.operationalState === "running") return "running";
  }
  if (agent) return "idle";
  if (!brief) return null;
  if (!readOK) return "unknown";
  if (brief.autonomy?.turnState === "idle") return "idle";
  return brief.operationalState === "running" ? "running" : "unknown";
}
