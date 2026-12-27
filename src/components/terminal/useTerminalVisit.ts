import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { getSessionTypedAt } from "../../lib/agentDormancy";
import { sessionDraft } from "../../lib/inputLineDraft";
import { useAgentTabViewStore } from "../../stores/agentTabViewStore";
import { useComposerStore } from "../../stores/composerStore";
import { connectLiveBriefStore, useLiveBriefStore } from "../../stores/liveBriefStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { liveTerms } from "./terminalCache";

/** An answer counts as taken once nothing has asked for this long: one permission often follows another. */
export const VISIT_ANSWERED_MS = 700;
/** A key typed this recently may be followed by another. */
const TYPED_KEY_WAIT_MS = 1_000;
/** The same for a line begun in the terminal and not sent. A key pressed for a menu leaves one too, so it has an end. */
const TYPED_LINE_WAIT_MS = 10_000;
const WRITING_POLL_MS = 500;

const seatOf = (sessionId: string) => useSessionAttentionStore.getState().seatBySession[sessionId];

/** Words being converted in the terminal would be dropped with it. */
const converts = (sessionId: string) => Boolean(liveTerms.get(sessionId)?.element?.querySelector(".composition-view.active"));

/** A draft in the input below would move to the reply, where the Enter meant to accept a conversion sends it. */
function draftsBelow(sessionId: string): boolean {
  const below = document.activeElement?.closest<HTMLElement>("[data-composer-session]");
  return below?.dataset.composerSession === sessionId && Boolean(useComposerStore.getState().draftBySession[sessionId]);
}

/** Covering the terminal now would interrupt a message. */
const isWriting = (sessionId: string) => converts(sessionId) || draftsBelow(sessionId);

export function writes(sessionId: string): boolean {
  const wait = sessionDraft(sessionId).text ? TYPED_LINE_WAIT_MS : TYPED_KEY_WAIT_MS;
  return isWriting(sessionId) || Date.now() - (getSessionTypedAt(sessionId) ?? 0) < wait;
}

/**
 * True while a conversation that has become readable waits, because a message is being written in the terminal
 * it would cover, or below it. `checked` says that the terminal has been read, and nothing is being written.
 * `request` counts the times a person asked for the conversation, and `asked` is set until a key or a press
 * follows the last one: what a person asked for does not wait.
 */
export function useWritingHold(sessionId: string, readable: boolean, checked: boolean, request: number, asked: RefObject<boolean>): boolean {
  // The clock and the keyboard are read when something changes, and the answer is kept. Read in every render, they
  // would change it in one React sees no change in, and the effects of that render are never run.
  const [last, setLast] = useState({ readable, request, held: false });
  let held = last.held && !checked;
  if (last.readable !== readable || last.request !== request || last.held !== held) {
    held = readable && !checked && last.request === request && !asked.current && writes(sessionId);
    setLast({ readable, request, held });
  }
  useEffect(() => {
    if (!held) return;
    const timer = window.setInterval(() => {
      if (!writes(sessionId)) setLast(kept => ({ ...kept, held: false }));
    }, WRITING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [held, sessionId]);
  return held;
}

function asks(sessionId: string): boolean {
  const seat = seatOf(sessionId);
  const kind = useSessionAttentionStore.getState().attentionBySession[sessionId]?.kind;
  const brief = useLiveBriefStore.getState().briefsBySession[sessionId];
  return Boolean(seat?.kind === "needs_answer" || seat?.ask || kind === "input" || kind === "approval"
    || brief?.telemetryHealth === "live" && (brief.pendingInputKind || brief.pendingPrompt));
}

/** Shows the terminal of a tab that is on its conversation, for the one thing only the terminal can do. */
export function beginTerminalVisit(tabId: string, sessionId: string): void {
  useAgentTabViewStore.getState().setVisit(tabId, { turn: seatOf(sessionId)?.turn_started_at ?? null, asked: asks(sessionId) });
}

/**
 * `visiting` while the tab is on such a visit. It ends by itself when the question it was for has been answered,
 * or when the next reply starts. A choice of the terminal made on the switch is no visit, and stays.
 * `returned` is set when one has ended by itself; whoever then places the keyboard clears it.
 */
export function useTerminalVisit(tabId: string | null | undefined, sessionId: string): { visiting: boolean; returned: MutableRefObject<boolean> } {
  const visiting = useAgentTabViewStore(state => Boolean(tabId && state.visits[tabId]));
  const returned = useRef(false);
  // The conversation that kept the record coming is gone while the terminal shows, and the record says when its question is over.
  useEffect(() => visiting ? connectLiveBriefStore() : undefined, [visiting]);
  useEffect(() => {
    if (!tabId || !visiting) return;
    returned.current = false;
    const views = useAgentTabViewStore.getState;
    const end = () => { returned.current = true; views().setVisit(tabId, null); };
    let timer: number | undefined;
    // The reply whose start is being judged, and whether a question was up at the last look.
    let reply: number | null = null;
    let asking = false;
    const stopWaiting = () => { window.clearTimeout(timer); timer = undefined; reply = null; };
    // Someone who types on keeps the terminal until that message starts a reply.
    const stay = () => { stopWaiting(); views().setVisit(tabId, { turn: seatOf(sessionId)?.turn_started_at ?? null, asked: false }); };
    // `since` is when the reply was seen to start, or the question to be over.
    const settle = (since: number) => {
      timer = undefined;
      const typedAt = getSessionTypedAt(sessionId) ?? 0;
      if (converts(sessionId) || typedAt > since) return stay();
      const askedLine = views().visits[tabId]?.askedLine;
      const length = sessionDraft(sessionId).text.length;
      // A menu answered with a key leaves that key on the line, so after a question only a longer line was begun.
      const begun = askedLine === undefined ? length > 0 : length >= askedLine + 2;
      const quiet = Date.now() - typedAt;
      if (draftsBelow(sessionId) || begun && quiet < TYPED_LINE_WAIT_MS || length > 0 && quiet < TYPED_KEY_WAIT_MS) {
        timer = window.setTimeout(() => settle(since), WRITING_POLL_MS);
      } else end();
    };
    const check = () => {
      const visit = views().visits[tabId];
      if (!visit) return stopWaiting();
      if (asks(sessionId)) {
        // Once answered it ends like any question, not as the start of the reply that asked it.
        const turn = reply ?? visit.turn;
        stopWaiting();
        if (!asking) views().setVisit(tabId, { turn, asked: true, askedLine: sessionDraft(sessionId).text.length });
        asking = true;
        return;
      }
      asking = false;
      const seat = seatOf(sessionId);
      if (seat?.turn_active && seat.turn_started_at !== null && seat.turn_started_at !== visit.turn) {
        if (seat.turn_started_at === reply) return;
        stopWaiting();
        reply = seat.turn_started_at;
        settle(Date.now());
      } else if (visit.asked && timer === undefined) {
        const answeredAt = Date.now();
        timer = window.setTimeout(() => settle(answeredAt), VISIT_ANSWERED_MS);
      }
    };
    check();
    const stops = [useSessionAttentionStore.subscribe(check), useLiveBriefStore.subscribe(check)];
    return () => { stopWaiting(); for (const stop of stops) stop(); };
  }, [tabId, visiting, sessionId]);
  return { visiting, returned };
}
