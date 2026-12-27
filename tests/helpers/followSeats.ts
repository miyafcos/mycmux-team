import type { Seat } from "../../src/lib/seat";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";

/** Publish one explicit backend change without replacing seats for other tabs. */
export function publishSeat(sessionId: string, seat: Seat): void {
  useSessionAttentionStore.setState(state => ({ seatBySession: { ...state.seatBySession, [sessionId]: seat } }));
}
