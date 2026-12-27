import type { Seat } from "../seat";
import { seatHint, seatText, seatWords, type SeatTone } from "../seatPresentation";

export interface LiveTailStateLine {
  text: string;
  tone: "waiting" | "progress" | "cmd" | "stopped" | "neutral";
  badge: string | null;
  /** Why a stopped conversation stopped. */
  hint?: string | null;
}

const SEAT_TONES: Record<SeatTone, LiveTailStateLine["tone"]> = {
  asking: "waiting", failed: "stopped", running: "progress", review: "neutral", quiet: "neutral",
};

/** The words of one sidebar row: what its seat says, and nothing the screen or the notifications suggest. */
export function liveTailStateLine(seat: Seat | null | undefined, now: number): LiveTailStateLine | null {
  const words = seatWords(seat, now);
  if (!words) return null;
  const badge = words.section === "needsAnswer" || words.section === "limit" ? words.label : null;
  return { text: seatText(words), tone: SEAT_TONES[words.tone], badge, hint: seat ? seatHint(seat) : null };
}
