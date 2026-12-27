import { sampleSeat } from "./sampleSeat";

// Supply both parts of one update. A later change to a notification must never rewrite the seat.
const notices = {
  working: { kind: "none", uiState: "working" },
  idle: { kind: "none", uiState: "idle" },
  needs_answer: { kind: "none", uiState: "waiting" },
  ended: { kind: "none", uiState: "done" },
  error: { kind: "error", uiState: "waiting" },
  limit: { kind: "rate_limited", uiState: "waiting" },
} as const;

export function sidebarSample(kind: keyof typeof notices, at = Date.now()) {
  const seat = sampleSeat(kind, kind === "working" ? { turn_active: true } : { since: at, turn_ended_at: at });
  return { ...notices[kind], seat };
}
