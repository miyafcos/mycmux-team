/** Stopping the reply that is running, the same way from every place that offers it. */
import { create } from "zustand";
import { waitsForAnswer } from "../components/dashboard/interventionRouting";
import { unresolvedQuestion } from "../components/dashboard/liveTimelineModel";
import { readPaneTail } from "../components/layout/socketCommands";
import { chunkedWrite } from "../components/terminal/terminalCache";
import { useAskQuestionStore } from "../stores/askQuestionStore";
import { useLiveBriefStore } from "../stores/liveBriefStore";
import { useSessionAttentionStore, type SessionAttention } from "../stores/sessionAttentionStore";
import { claudeAsks } from "./askQuestionScan";
import type { LiveSessionBrief } from "./livebrief";
import type { Seat } from "./seat";

// An answer can be pending before the seat catches up, even if typing is still allowed.
export function canStopReply(
  seat: Seat | undefined, attention: SessionAttention | undefined, brief: LiveSessionBrief | undefined, questionActive: boolean,
): boolean {
  return seat?.kind === "working" && seat.turn_active && !seat.ask && !seat.dormant && !seat.done_marked && !questionActive
    && attention?.kind !== "input" && attention?.kind !== "approval"
    && !(brief?.telemetryHealth === "live" && (brief.pendingInputKind || brief.pendingPrompt));
}

/** When the reply grok is working on began, or null. Ctrl+C also clears grok's idle prompt and arms its exit, so only a
 * reply the backend says is under way takes it: work left running after a reply does not. */
function grokTurnStart(sessionId: string): number | null {
  const seat = useSessionAttentionStore.getState().seatBySession[sessionId];
  return seat?.turn_active ? seat.turn_started_at : null;
}

/** The turn already stopped, per terminal: it outlives the screen that sent the key. */
const grokStoppedTurns = new Map<string, number>();

const ESC = "\x1b";
const BOX_RULE = /^\s*[─━]{8,}/;
const EDITOR_MODE = /^\s*-- ([A-Z][A-Z ]*) --(?:\s|$)/;
const SCREEN_ROWS = 60;
const LOOK_MS = 500;
const EDITOR_WAIT_MS = 2_000;
const EDITOR_POLL_MS = 50;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the vim editor mode of Claude Code names under its input box, "" when it names nothing; null without that box. */
export function inputBoxMode(screen: readonly string[]): string | null {
  const rows = screen.filter((row) => row.trim());
  const rules = rows.flatMap((row, at) => BOX_RULE.test(row) ? [at] : []);
  const [top, bottom] = rules.slice(-2);
  if (bottom === undefined || !/^\s*❯(?:\s|$)/.test(rows[top + 1])) return null;
  return rows.slice(bottom + 1).map((row) => EDITOR_MODE.exec(row)?.[1]).find(Boolean) ?? "";
}

/** The rows on the screen of a terminal, none when they cannot be read in time. */
async function readScreen(sessionId: string): Promise<readonly string[]> {
  try {
    return await Promise.race([readPaneTail(sessionId, SCREEN_ROWS, true), wait(LOOK_MS).then(() => [])]);
  } catch {
    return [];
  }
}

/**
 * Esc for Claude Code. While its vim editor mode takes text, the first one only ends that, and the reply goes on.
 * A question or a permission is on the screen before the session tells of it, and Esc would turn it down.
 */
async function pressEsc(sessionId: string, wanted: () => boolean): Promise<void> {
  const before = await readScreen(sessionId);
  if (!wanted() || claudeAsks(before)) return;
  chunkedWrite(sessionId, ESC);
  if (!inputBoxMode(before)) return;
  const until = Date.now() + EDITOR_WAIT_MS;
  while (Date.now() < until) {
    await wait(EDITOR_POLL_MS);
    const screen = await readScreen(sessionId);
    if (!wanted() || claudeAsks(screen)) return;
    if (inputBoxMode(screen) === "") {
      chunkedWrite(sessionId, ESC);
      return;
    }
  }
}

/** Writes the key that stops the running reply, as long as that is `wanted`. False when nothing was written. */
export function interruptConversation(sessionId: string, agentKind: string, wanted: () => boolean): boolean {
  if (agentKind === "claude" || agentKind === "claude-codex") {
    void pressEsc(sessionId, wanted);
    return true;
  }
  if (agentKind !== "grok") {
    chunkedWrite(sessionId, ESC);
    return true;
  }
  // grok's Esc neither cancels a turn nor answers its questions; it only moves focus in its TUI.
  const turn = grokTurnStart(sessionId);
  // A second Ctrl+C during or after the cancel prepares grok to exit: one turn takes one.
  if (turn === null || grokStoppedTurns.get(sessionId) === turn) return false;
  grokStoppedTurns.set(sessionId, turn);
  chunkedWrite(sessionId, "\x03");
  return true;
}

export const STOP_WAIT_MS = 5_000;

/** When the reply that is being stopped began, if that was known, and when the key went to it. */
interface StoppedReply { began: number | null; at: number }

/** Terminals whose reply is being stopped. */
export const useReplyStopStore = create<{ stopping: Record<string, StoppedReply | undefined> }>(() => ({ stopping: {} }));
const stopTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function endReplyStop(sessionId: string): void {
  clearTimeout(stopTimers.get(sessionId));
  stopTimers.delete(sessionId);
  useReplyStopStore.setState(({ stopping }) => ({ stopping: { ...stopping, [sessionId]: undefined } }));
}

/** Whether the key that stops a reply has gone to the one that is running. The next one can begin before the wait is over. */
export function isStopping(stopped: StoppedReply | undefined, seat: Seat | undefined): boolean {
  if (!stopped) return false;
  const began = seat?.turn_started_at ?? null;
  return began === null || (stopped.began === null ? began <= stopped.at : began === stopped.began);
}

/** Whether something waits for an answer in a terminal, on its screen or in its record. */
function hasQuestion(sessionId: string, attention: SessionAttention | undefined): boolean {
  const live = useLiveBriefStore.getState();
  const brief = live.briefsBySession[sessionId];
  const events = live.eventsBySession[sessionId] ?? live.listEventsBySession[sessionId];
  return Boolean(useAskQuestionStore.getState().bySession[sessionId]?.screen || waitsForAnswer(brief, attention)
    || brief?.telemetryHealth !== "ended" && events?.length && unresolvedQuestion(events));
}

/** Esc in a conversation stops the reply as its button does. In the terminal it would also turn down a question or a permission. */
export function escapeReply(sessionId: string, agentKind: string): boolean {
  // The key for grok turns nothing down, and has a guard of its own.
  if (agentKind === "grok") return interruptConversation(sessionId, agentKind, () => true);
  const { seatBySession, attentionBySession } = useSessionAttentionStore.getState();
  const seat = seatBySession[sessionId];
  if (seat && seat.kind !== "unknown") return stopReply(sessionId, agentKind, seat, attentionBySession[sessionId]?.sessionEpoch);
  // Without the state of its session there is no button either, and Esc is the only way.
  const asksNothing = () => {
    const attention = useSessionAttentionStore.getState().attentionBySession[sessionId];
    return attention?.kind !== "input" && attention?.kind !== "approval" && !hasQuestion(sessionId, attention);
  };
  return asksNothing() && interruptConversation(sessionId, agentKind, asksNothing);
}

/** The stop button. One press is one key: after stopping, Claude Code takes a second Esc as
 * a request for another screen, so the button stays off until the reply ends or a while passes. */
export function stopReply(sessionId: string, agentKind: string, expected: Seat, expectedEpoch: number | null | undefined): boolean {
  if (isStopping(useReplyStopStore.getState().stopping[sessionId], expected)) return true;
  const stillRuns = () => {
    const state = useSessionAttentionStore.getState();
    const seat = state.seatBySession[sessionId];
    const attention = state.attentionBySession[sessionId];
    // Without a start time only the original seat can identify the same turn.
    return attention?.sessionEpoch === expectedEpoch
      && (expected.turn_started_at === null ? seat === expected : seat?.turn_started_at === expected.turn_started_at)
      && canStopReply(seat, attention, useLiveBriefStore.getState().briefsBySession[sessionId], hasQuestion(sessionId, attention));
  };
  if (!stillRuns() || !interruptConversation(sessionId, agentKind, stillRuns)) return false;
  endReplyStop(sessionId);
  useReplyStopStore.setState(({ stopping }) => ({ stopping: { ...stopping, [sessionId]: { began: expected.turn_started_at, at: Date.now() } } }));
  stopTimers.set(sessionId, setTimeout(() => endReplyStop(sessionId), STOP_WAIT_MS));
  return true;
}
