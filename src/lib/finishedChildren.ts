/**
 * Whether a tab another conversation asked for has finished, decided from the `seat`
 * alone. The tab sweep and the list's "finished children" row share it. What depends on
 * the window (on screen, focused, drafts, `humanSentAnswer`) stays with the caller.
 */
import type { PaneTab } from "../types";
import type { Seat } from "./seat";

export const FINISHED_CHILD_WAIT_MS = 3 * 60_000;

/**
 * "just_finished": finished, but for less than the wait.
 * "work_unknown": the reply ended that long ago, but work it left running cannot be ruled
 * out: never fold it away, and never tick it for closing in advance.
 */
export type FinishedChildState = "finished" | "just_finished" | "work_unknown" | "not_finished";

/** Only these CLIs tell how a reply ended and what it left running. */
const CHILD_CLIS: ReadonlySet<string> = new Set(["claude", "claude-codex", "codex", "grok"]);

type ChildTab = Pick<PaneTab, "delegatedByTabId" | "delegatedByAgentSessionId" | "origin" | "agentKind">;

export function finishedChildState(tab: ChildTab, seat: Seat | null, now: number): FinishedChildState {
  if (!CHILD_CLIS.has(tab.agentKind ?? "") || !tab.delegatedByTabId || !tab.delegatedByAgentSessionId || tab.origin?.kind === "human") {
    return "not_finished";
  }
  if (!seat || seat.kind !== "ended" || seat.turn_ended_at === null || seat.scheduled || seat.child_tabs > 0) {
    return "not_finished";
  }
  const left = seat.work.count;
  if (left !== null && left > 0) return "not_finished";
  const waited = now - Math.max(seat.turn_ended_at, seat.since ?? 0) >= FINISHED_CHILD_WAIT_MS;
  // Grok's records do not count the commands it leaves running, so its zero proves nothing.
  if (left === null || tab.agentKind === "grok") return waited ? "work_unknown" : "not_finished";
  return waited ? "finished" : "just_finished";
}

export function isFinishedChild(tab: ChildTab, seat: Seat | null, now: number): boolean {
  return finishedChildState(tab, seat, now) === "finished";
}
