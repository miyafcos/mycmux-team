import type { Seat } from "../../lib/seat";
import { presentSeat, seatHint, seatText, seatWorkLabel } from "../../lib/seatPresentation";
import { formatTrialDuration } from "../../lib/trialWorkLog";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { ReplyElapsed } from "./ReplyElapsed";

/** A moving clock keeps its seconds past an hour, so that it can be seen to move. */
const clock = (ms: number) => formatTrialDuration(ms) + (ms < 3_600_000 ? "" : `${String(Math.floor(ms / 1_000) % 60).padStart(2, "0")}秒`);

/** Codex's records only say that a child is running; Grok and Gemini say nothing about work. */
function workText(seat: Seat, agentKind: string): string | null {
  const left = seat.work.kinds.reduce((sum, item) => sum + item.count, 0);
  if (agentKind === "claude" || agentKind === "claude-codex") {
    let shown = seat.work.shown;
    // While working or waiting the backend sends no number, only the kinds of work that are left.
    if (shown === null && seat.kind !== "background") shown = left;
    return shown === 0 ? null : seatWorkLabel(shown);
  }
  return agentKind === "codex" && left > 0 ? seatWorkLabel(null) : null;
}

/** The one line under a conversation while something runs, waits for an answer, or has stopped short. */
export function SeatWorkLine({ sessionId, agentKind = "none", visible = true, className = "" }: {
  sessionId?: string | null; agentKind?: string; visible?: boolean; className?: string;
}) {
  const seat = useSessionAttentionStore(state => sessionId ? state.seatBySession[sessionId] : undefined);
  if (!sessionId || !seat || seat.dormant || seat.done_marked) return null;
  const working = seat.kind === "working", asking = seat.kind === "needs_answer";
  const stopped = seat.kind === "error" || seat.kind === "cut" || seat.kind === "limit";
  if (!working && !asking && !stopped && seat.kind !== "background") return null;
  const shown = presentSeat(seat, Date.now());
  const fullLabel = seat.kind === "limit" || (asking && agentKind === "codex");
  const label = fullLabel ? seatText(shown)
    : stopped ? seatHint(seat) ?? shown.label
    : working || asking ? shown.label : null;
  const work = fullLabel ? null : workText(seat, agentKind);
  if (!label && !work) return null;
  return <div className={`cmux-dashboard-thinking ${className}`.trim()} data-tone={shown.tone} role="status">
    {asking || stopped ? null : <span aria-hidden="true" />}
    <div>
      {label}
      {working && seat.turn_started_at !== null ? <ReplyElapsed visible={visible} format={clock}
        timing={{ start: seat.turn_started_at, pausedMs: seat.turn_waited_ms }} /> : null}
      {label && work ? "・" : null}{work}
    </div>
  </div>;
}
