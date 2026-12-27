import { expect } from "vitest";
import { groupCardsByAttentionSection } from "../../src/components/dashboard/dashboardAttentionOrder";
import { resolveDisplayState, type DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { Seat } from "../../src/lib/seat";
import { sampleSeat } from "./sampleSeat";

/** Run each recorded brief against different seats so it cannot decide the answer. */
export function expectRecordingSeats(build: (seat: Seat) => DashboardCardModel) {
  for (const [seat, display] of [
    [sampleSeat("working", { turn_active: true }), "running"],
    [sampleSeat("ended", { review: true, unread: true }), "done"],
    [sampleSeat("ended", { review: false }), "acknowledged"],
    [sampleSeat("idle"), "idle"],
  ] as const) {
    const item = build(seat);
    expect(resolveDisplayState(item)).toBe(display);
    expect(groupCardsByAttentionSection([item]).needsReview).toEqual(display === "done" ? [item] : []);
  }
}
