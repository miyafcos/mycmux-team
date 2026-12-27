/**
 * What the app says about one conversation, as decided by the backend
 * (`src-tauri/src/session_state/seat.rs`). Nothing on this side works out a state of
 * its own; `seatPresentation.ts` only turns a `Seat` into words.
 *
 * Times are Unix milliseconds.
 */

export const SEAT_KINDS = [
  "working", "background", "needs_answer", "error", "cut", "limit", "ended", "idle", "stopped", "unknown",
] as const;
export type SeatKind = (typeof SEAT_KINDS)[number];

export type SeatErrorReason = "api" | "result_not_taken" | "schedule_not_taken";
export type SeatAskKind = "input" | "approval";
export type SeatWorkKind =
  | "subagent" | "workflow" | "teammate" | "cloud_session" | "monitor" | "command" | "waiting" | "other";

export interface SeatAsk {
  kind: SeatAskKind;
  since: number;
  count: number;
  /** False when the reply keeps running behind the question; text may still be sent. */
  blocking: boolean;
}

export interface SeatWork {
  /** Everything that is left. Dormancy, the tab sweep and finished children look at this. Null: not known. */
  count: number | null;
  /** The number to show. Null: show "running" without a number. */
  shown: number | null;
  kinds: { kind: SeatWorkKind; count: number }[];
}

export interface Seat {
  v: number;
  kind: SeatKind;
  since: number | null;
  turn_active: boolean;
  turn_started_at: number | null;
  /** How long that reply has waited for answers, without the wait that is still on. */
  turn_waited_ms: number;
  turn_ended_at: number | null;
  work: SeatWork;
  ask: SeatAsk | null;
  error_reason: SeatErrorReason | null;
  /** When it continues by itself, if that is within an hour. */
  resume_at: number | null;
  /** It continues by itself, however far away that is. */
  scheduled: boolean;
  reset_at: number | null;
  limit_reset: boolean;
  unread: boolean;
  review: boolean;
  child: boolean;
  child_tabs: number;
  done_marked: boolean;
  dormant: boolean;
  needs_you: boolean;
  basis: string;
  checked_at: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function time(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Reads the `seat` of one status. Null when the backend has not decided yet, or when it
 * predates seats. A kind this build does not know reads as "unknown", so a newer backend
 * never makes a row disappear; `needs_you` is kept, and the words follow it.
 */
export function readSeat(raw: unknown): Seat | null {
  if (!isRecord(raw)) return null;
  const work = isRecord(raw.work) ? raw.work : {};
  const ask = isRecord(raw.ask) ? raw.ask : null;
  const kind = (SEAT_KINDS as readonly unknown[]).includes(raw.kind) ? raw.kind as SeatKind : "unknown";
  return {
    v: count(raw.v) ?? 1,
    kind,
    since: time(raw.since),
    turn_active: raw.turn_active === true,
    turn_started_at: time(raw.turn_started_at),
    turn_waited_ms: count(raw.turn_waited_ms) ?? 0,
    turn_ended_at: time(raw.turn_ended_at),
    work: {
      count: count(work.count),
      shown: count(work.shown),
      kinds: Array.isArray(work.kinds)
        ? work.kinds.filter(isRecord).map((item) => ({
            kind: String(item.kind) as SeatWorkKind,
            count: count(item.count) ?? 0,
          }))
        : [],
    },
    ask: ask === null ? null : {
      kind: ask.kind === "approval" ? "approval" : "input",
      since: time(ask.since) ?? 0,
      count: count(ask.count) ?? 1,
      blocking: ask.blocking !== false,
    },
    error_reason: raw.error_reason === "api" || raw.error_reason === "result_not_taken" || raw.error_reason === "schedule_not_taken"
      ? raw.error_reason
      : null,
    resume_at: time(raw.resume_at),
    scheduled: raw.scheduled === true,
    reset_at: time(raw.reset_at),
    limit_reset: raw.limit_reset === true,
    unread: raw.unread === true,
    review: raw.review === true,
    child: raw.child === true,
    child_tabs: count(raw.child_tabs) ?? 0,
    done_marked: raw.done_marked === true,
    dormant: raw.dormant === true,
    needs_you: raw.needs_you === true,
    basis: typeof raw.basis === "string" ? raw.basis : "none",
    checked_at: time(raw.checked_at) ?? 0,
  };
}

/** The reply is over and nothing is asked, so words like a prompt belong to the conversation. */
export function isTurnOver(seat: Seat | undefined): boolean {
  return !!seat && !seat.ask && !seat.turn_active
    && (seat.turn_ended_at != null || seat.kind === "ended" || seat.kind === "cut");
}

/** The reply, or work it started, is running. */
export function isSeatRunning(seat: Seat): boolean {
  return seat.kind === "working" || seat.kind === "background";
}

/**
 * Must not be put to sleep, swept or folded away as finished: it is running, waits for an
 * answer, stopped on the way, or may still have work left.
 */
export function isSeatHeld(seat: Seat): boolean {
  return (seat.kind !== "ended" && seat.kind !== "idle" && seat.kind !== "stopped") || seat.work.count !== 0;
}

function agentStatusOf(seat: Seat): "working" | "waiting" | "done" | "idle" | null {
  switch (seat.kind) {
    case "working":
    case "background": return "working";
    // A question the reply does not wait for is not "waiting": text may still be sent.
    case "needs_answer": return seat.ask?.blocking !== false ? "waiting" : seat.turn_active ? "working" : "done";
    case "ended":
    case "limit":
    case "error":
    case "cut": return "done";
    case "idle":
    case "stopped": return "idle";
    case "unknown": return null;
  }
}

/**
 * How the control API tells the state of a tab: the values `agentStatus` had before
 * seats, answered as `seat_compat.rs` answers `ui_state`, and the seat itself.
 */
export function seatForControl(seat: Seat | null | undefined) {
  return {
    agentStatus: seat ? agentStatusOf(seat) : null,
    agentStatusAt: seat?.since ?? null,
    agentStatusStale: !seat || seat.kind === "unknown",
    seat: seat ?? null,
  };
}
