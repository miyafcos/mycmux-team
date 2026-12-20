import type { LiveReadObservation, LiveSessionBrief } from "./livebrief";
import type { SessionStatusSignals } from "./sessionStatusSignals";
import type { SessionAttention } from "../stores/sessionAttentionStore";

export type PresentedSessionState = "needsHuman" | "running" | "done" | "error" | "unknown" | "idle" | "stopped";
export const SESSION_STATE_LABELS: Record<PresentedSessionState, string> = {
  needsHuman: "要回答", running: "作業中", done: "返答終了", error: "エラー",
  unknown: "状態確認不能", idle: "待機", stopped: "終了済み",
};
const FRESH_MS = 30_000;
const recent = (at: number | null | undefined, now: number): boolean =>
  typeof at === "number" && Number.isFinite(at) && at > 0 && at <= now + 15_000 && now - at <= FRESH_MS;

export function hasActiveTurn(brief: LiveSessionBrief | undefined): boolean {
  const turn = brief?.autonomy;
  return brief?.telemetryHealth === "live" && (turn?.turnState === "active"
    || (turn?.openToolCount ?? 0) > 0 || (turn?.armedBackgroundCount ?? 0) > 0);
}

/** Same decision for the dashboard, workspace header and live list. */
export function presentSessionState({ attention, signals, brief, observation, identity, dashboardSentAt, ptyAlive, now = Date.now() }: {
  attention?: SessionAttention;
  signals?: SessionStatusSignals;
  brief?: LiveSessionBrief;
  observation?: LiveReadObservation;
  identity?: { sessionId: string; agentKind?: string; agentSessionId?: string };
  dashboardSentAt?: number;
  ptyAlive?: boolean;
  now?: number;
}): PresentedSessionState | null {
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
    // A pending question can outlive many monitor updates. Only the monitor
    // must still be fresh when the transcript cannot be read.
    if (ptyAlive !== false && signals?.health === "fresh"
      && (recent(signals.lastMonitorAt, now) || recent(signals.lastEvidenceAt, now))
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
  const fresh = signals?.health === "fresh" && (agent ||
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
