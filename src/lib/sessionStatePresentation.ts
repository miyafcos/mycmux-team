import type { Seat } from "./seat";

export type PresentedSessionState = "needsHuman" | "running" | "done" | "error" | "unknown" | "idle" | "stopped";

/** The backend's seat in the seven marks the list, the tab header and the live list draw. */
export function presentSessionState(seat: Seat | null | undefined): PresentedSessionState | null {
  if (!seat) return null;
  if (seat.dormant) return "idle";
  if (seat.done_marked) return "done";
  switch (seat.kind) {
    case "needs_answer": return "needsHuman";
    case "error":
    case "cut": return "error";
    case "limit": return seat.needs_you ? "error" : "idle";
    case "working":
    case "background": return "running";
    case "ended": return "done";
    case "idle": return "idle";
    case "stopped": return "stopped";
    case "unknown": return seat.needs_you ? "needsHuman" : "unknown";
  }
}
