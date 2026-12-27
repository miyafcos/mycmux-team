import { readSeat, type Seat, type SeatKind } from "../../src/lib/seat";

/** A seat as the backend sends it, with the fields a test cares about replaced. */
export function sampleSeat(kind: SeatKind, over: Partial<Seat> = {}): Seat {
  return {
    ...(readSeat({ kind }) as Seat),
    work: { count: 0, shown: 0, kinds: [] },
    needs_you: kind === "needs_answer" || kind === "error" || kind === "cut" || kind === "limit",
    ...over,
  };
}
