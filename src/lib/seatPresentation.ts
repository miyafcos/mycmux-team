/**
 * The one table that turns a `Seat` into words. The list, the tabs, the sidebar, the
 * counts, the character, the control API and the phone all use it (the phone reads the
 * same `tests/fixtures/seat_contract.json`), so a conversation is never described in two
 * ways. Nothing here decides a state: that is `src-tauri/src/session_state/seat.rs`.
 */
import { formatElapsedSince } from "./duration";
import { readSeat, type Seat } from "./seat";

/** The headings of the list when it is sorted by state, from top to bottom. */
export const SEAT_SECTIONS = [
  "needsAnswer", "review", "running", "ended", "idle", "limit", "done", "dormant", "stopped", "unknown",
] as const;
export type SeatSection = (typeof SEAT_SECTIONS)[number];

export const SEAT_SECTION_TITLES: Record<SeatSection, string> = {
  needsAnswer: "要回答",
  review: "要確認",
  running: "作業中",
  ended: "返答終了",
  idle: "待機",
  limit: "利用上限",
  done: "完了",
  dormant: "休止",
  stopped: "終了済み",
  unknown: "状態確認不能",
};

/** Colour is used only where it means something: waiting for you, failed, running, unread. */
export type SeatTone = "asking" | "failed" | "running" | "review" | "quiet";

export interface SeatPresentation {
  label: string;
  /** What follows the label, in order, joined with " · ". */
  details: string[];
  section: SeatSection;
  tone: SeatTone;
  /** Counted next to the bulb and on the phone's icon. Decided by the backend. */
  counted: boolean;
}

const two = (value: number): string => String(value).padStart(2, "0");

/** "18:00", or "12/27 9:00" when it is not today. */
export function seatClock(at: number, now: number): string {
  const then = new Date(at);
  const time = `${then.getHours()}:${two(then.getMinutes())}`;
  return new Date(now).toDateString() === then.toDateString() ? time : `${then.getMonth() + 1}/${then.getDate()} ${time}`;
}

const ago = (at: number | null, now: number): string | null => (at === null ? null : `${formatElapsedSince(now, at)}前`);

/** "実行中の処理 2 件", or "処理を実行中" when the number is not known. */
export function seatWorkLabel(shown: number | null): string {
  return shown === null ? "処理を実行中" : `実行中の処理 ${shown} 件`;
}

function answered(seat: Seat, now: number): string[] {
  const at = ago(seat.turn_ended_at, now);
  return at === null ? [] : [`返答 ${at}`];
}

/** Work that is still running next to a question, an error or a limit. */
function besideWork(seat: Seat): string[] {
  // A waiting seat carries no number even when nothing runs; its kinds tell the two apart.
  const none = seat.work.shown === 0 || (seat.work.shown === null && !seat.work.kinds.length);
  return none ? [] : [seatWorkLabel(seat.work.shown)];
}

function present(
  label: string, details: (string | null)[], section: SeatSection, tone: SeatTone, seat: Seat,
): SeatPresentation {
  return { label, details: details.filter((part): part is string => part !== null), section, tone, counted: seat.needs_you };
}

export function presentSeat(seat: Seat, now: number): SeatPresentation {
  if (seat.dormant) return present("休止", [], "dormant", "quiet", seat);
  if (seat.done_marked) return present("完了", [], "done", "quiet", seat);
  switch (seat.kind) {
    case "needs_answer":
      return present("要回答", [...(seat.turn_active && seat.ask?.blocking === false ? ["作業中"] : []), ...besideWork(seat)],
        "needsAnswer", "asking", seat);
    case "error":
      return present("エラー", besideWork(seat), "needsAnswer", "failed", seat);
    case "cut":
      return present("途中で停止", [ago(seat.since ?? seat.turn_ended_at, now)], "needsAnswer", "failed", seat);
    case "limit":
      return present(
        seat.limit_reset ? "上限が戻りました" : "利用上限",
        [...(seat.limit_reset || seat.reset_at === null ? [] : [`${seatClock(seat.reset_at, now)} に戻る`]), ...besideWork(seat)],
        seat.needs_you ? "needsAnswer" : "limit", seat.needs_you ? "failed" : "quiet", seat);
    case "working":
      return present("作業中", [seat.turn_started_at === null ? null : formatElapsedSince(now, seat.turn_started_at)],
        "running", "running", seat);
    case "background":
      return present(seatWorkLabel(seat.work.shown), answered(seat, now), "running", "running", seat);
    case "ended":
      if (seat.review) return present("要確認", answered(seat, now), "review", "review", seat);
      return present("返答終了", [
        seat.child_tabs > 0 ? `子のタブ ${seat.child_tabs} 件が作業中`
          : seat.resume_at !== null ? `${seatClock(seat.resume_at, now)} に再開`
            : ago(seat.turn_ended_at, now),
      ], "ended", "quiet", seat);
    case "idle":
      return present("待機", [], "idle", "quiet", seat);
    case "stopped":
      return present("終了済み", [], "stopped", "quiet", seat);
    case "unknown":
      // A newer backend may send a kind this build does not know. If it waits for the
      // user, say so instead of hiding it at the bottom of the list.
      return seat.needs_you
        ? present("要回答", [], "needsAnswer", "asking", seat)
        : present("状態確認不能", [], "unknown", "quiet", seat);
  }
}

export function seatText(presentation: SeatPresentation): string {
  return [presentation.label, ...presentation.details].join(" · ");
}

/** The sentence shown on hover (PC) and at the top of the talk (phone) for a stopped conversation. */
export function seatHint(seat: Seat): string | null {
  if (seat.kind !== "error") return null;
  if (seat.error_reason === "result_not_taken" || seat.error_reason === "schedule_not_taken") {
    return "処理の結果を受け取れずに止まっています。文を送ると続きます";
  }
  return "返事の途中で失敗して止まっています。文を送ると続きます";
}

/** How long after the window starts a row may stay without words while the first values arrive. */
export const SEAT_WAIT_MS = 10_000;
let waitEndsAt = Date.now() + SEAT_WAIT_MS;
const NOT_TOLD = readSeat({ kind: "unknown" }) as Seat;

export function seatWaitLeft(now = Date.now()): number {
  return Math.max(0, waitEndsAt - now);
}

export function restartSeatWaitForTests(now = Date.now()): void {
  waitEndsAt = now + SEAT_WAIT_MS;
}

/** The words of one conversation. Null while its first value may still be on the way. */
export function seatWords(seat: Seat | null | undefined, now: number): SeatPresentation | null {
  if (seat) return presentSeat(seat, now);
  return seatWaitLeft(now) > 0 ? null : presentSeat(NOT_TOLD, now);
}
