import { ptyReadGeneration } from "../ptyReadGeneration";
import { seatForControl, type Seat } from "../seat";
import { useSessionAttentionStore, type SessionAttention } from "../../stores/sessionAttentionStore";
import type { LiveTailTarget } from "../../stores/liveTailStore";

/** Acquisition and process liveness do not establish task state. */
function trustedAttention(sessionId: string): SessionAttention | undefined {
  const generation = ptyReadGeneration(sessionId);
  const attention = useSessionAttentionStore.getState().attentionBySession[sessionId];
  if (!generation.available || generation.epoch === undefined || attention?.sessionEpoch !== generation.epoch) return undefined;
  return attention;
}

/** A replacement can be readable before its first frame or matching notification sets the epoch. */
export function hasPreviousPtyAttention(sessionId: string): boolean {
  const generation = ptyReadGeneration(sessionId);
  const epoch = useSessionAttentionStore.getState().attentionBySession[sessionId]?.sessionEpoch;
  if (!generation.available || epoch == null) return false;
  // An unopened tab starts at revision zero and may have no terminal at all.
  return generation.epoch === undefined ? generation.revision > 0 : generation.epoch !== epoch;
}

/** Value identity survives duplicate feed objects, but changes with accepted state. */
export function trustedLiveTailAttentionKey(sessionId: string): string | null {
  const attention = trustedAttention(sessionId);
  return attention ? JSON.stringify([attention.sessionEpoch, attention.sessionRevision, attention.attentionId,
    attention.kind, attention.detail, attention.uiState, attention.stateSince, attention.occurrenceOrder]) : null;
}

/** The backend also decides seats for tabs without a terminal. Only output depends on the PTY epoch. */
export function trustedLiveTailSeat(sessionId: string): Seat | undefined {
  return useSessionAttentionStore.getState().seatBySession[sessionId];
}

export function liveTailStatus(sessionId: string): LiveTailTarget["status"] | undefined {
  const seat = trustedLiveTailSeat(sessionId);
  if (!seat) return undefined;
  if (seat.dormant || seat.done_marked) return "idle";
  const status = seatForControl(seat).agentStatus;
  return status === "done" ? "idle" : status ?? "unknown";
}
