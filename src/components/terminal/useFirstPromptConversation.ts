import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type MutableRefObject } from "react";
import { flushSync } from "react-dom";
import { useComposerStore } from "../../stores/composerStore";
import type { DashboardCardModel } from "../dashboard/dashboardModel";
import { agentTabStrings } from "./agentTabStrings";
import { isTerminalParsingCurrentOutput } from "./terminalCache";
import { writes } from "./useTerminalVisit";
import { awaitsFirstPrompt, showsStartupDialog, type ConversationFallback } from "./agentTabConversationModel";

export const FIRST_PROMPT_POLL_MS = 500;
/** A first send whose record never appears goes back to the terminal, where the reply is. */
export const FIRST_RECORD_WAIT_MS = 60_000;
/** Enough rows for the newest banner and all the CLI drew under it. */
export const FIRST_PROMPT_ROWS = 40;
const SEND_READ_TIMEOUT_MS = 2_000;

export interface FirstPromptSource {
  /** Names the conversation shown without a record. It outlives the panel, which unmounts while hidden. */
  latch: MutableRefObject<string | null>;
  /** The rows of the terminal while it is drawn. */
  readScreen: () => readonly string[];
}

/** Why a message was not typed, in the words of a refusal from the terminal itself: the draft comes back. */
export interface FirstPromptRefusal {
  sent: false; confirmed: false; restoreDraft: true; reason: "prompt_unavailable"; message: string;
}

// A conversation hides the terminal under it, and a hidden terminal is not written to: what it last drew can
// be minutes old. The backend keeps the output, so the rows of a covered terminal come from there.
async function readCoveredScreen(sessionId: string, polling: boolean): Promise<readonly string[] | null> {
  try {
    const { readPaneTail } = await import("../layout/socketCommands");
    return await readPaneTail(sessionId, FIRST_PROMPT_ROWS, false,
      polling ? { purpose: "observation" } : { headlessFetchTimeoutMs: SEND_READ_TIMEOUT_MS });
  } catch {
    return null;
  }
}

/** Opens a new tab's conversation before its record exists, for as long as the terminal screen allows it. */
export function useFirstPromptConversation(source: FirstPromptSource | undefined, { sessionId, tabId, agentKind, card, fallback, live }: {
  sessionId: string; tabId: string | null; agentKind: string; card: DashboardCardModel | null;
  /** Why the record cannot be shown; null once it can. */
  fallback: ConversationFallback | null;
  live: boolean;
}) {
  const key = `${tabId}\n${sessionId}\n${agentKind}`;
  const latest = useRef({ source, sessionId, key, agentKind, card, fallback });
  latest.current = { source, sessionId, key, agentKind, card, fallback };
  const streak = useRef(0);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const open = Boolean(source && fallback !== null && source.latch.current === key);

  // One timer read is a `tick`: two of them must agree before the view changes, unless a dialog is up.
  // True keeps the view, false has closed it, and null means the screen could not be read.
  const read = useCallback(async (tick: boolean): Promise<boolean | null> => {
    const { source, sessionId, key, agentKind, card, fallback } = latest.current;
    if (!source) return true;
    const turn = (on: boolean) => { source.latch.current = on ? key : null; streak.current = 0; redraw(); };
    const held = source.latch.current === key;
    if (fallback === null) { if (held) turn(false); return true; }
    // Taken before the rows are: the message this read is asked about must not count as already sent.
    const sentAt = useComposerStore.getState().dashboardSentAtBySession[sessionId];
    if (held && (fallback === "unsupported" || sentAt !== undefined && Date.now() - sentAt >= FIRST_RECORD_WAIT_MS)) {
      turn(false);
      return false;
    }
    // The last parsed frame can still show the empty prompt while a dialog is queued.
    const drawn = isTerminalParsingCurrentOutput(sessionId);
    if (!held) {
      // What was just typed may not be in the input box on the screen yet, so the box still looks empty.
      const ready = tick && drawn && !writes(sessionId)
        && card?.beforeFirstInstruction && !card.tab.launchEnv?.MYCMUX_RESUME
        && (fallback === "empty" || fallback === "missing") && awaitsFirstPrompt(agentKind, source.readScreen());
      if (!ready) { if (tick) streak.current = 0; }
      else if (++streak.current >= 2) turn(true);
      return true;
    }
    const rows = drawn ? source.readScreen() : await readCoveredScreen(sessionId, tick);
    // The tab can move on, or the record can arrive, while the rows are on their way.
    if (latest.current.key !== key) return false;
    if (latest.current.fallback === null) return true;
    if (!rows) return null;
    let keep: boolean;
    if (sentAt !== undefined) {
      keep = !showsStartupDialog(rows);
      streak.current = 0;
    } else if (fallback !== "empty" && fallback !== "missing" && fallback !== "loading") {
      keep = false;
    } else if (awaitsFirstPrompt(agentKind, rows)) {
      keep = true;
      streak.current = 0;
    } else {
      keep = tick && !showsStartupDialog(rows) && ++streak.current < 2;
    }
    if (!keep) turn(false);
    return keep;
  }, []);

  // Shown again: the screen may have changed while nothing was reading it.
  useLayoutEffect(() => {
    if (live && latest.current.source?.latch.current === latest.current.key) void read(false);
  }, [live]);
  useEffect(() => { if (fallback === null) void read(false); }, [fallback]);
  const watching = Boolean(source && live && fallback !== null && (open || card?.beforeFirstInstruction));
  useEffect(() => {
    streak.current = 0;
    if (!watching) return;
    let reading = false;
    const timer = window.setInterval(() => {
      if (reading) return;
      reading = true;
      void read(true).finally(() => { reading = false; });
    }, FIRST_PROMPT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [watching, key]);

  // Asked right before anything is typed, so a dialog drawn since the last tick is not answered by it.
  const beforeSend = useCallback(async (): Promise<FirstPromptRefusal | null> => {
    const { source, key } = latest.current;
    const kept = source?.latch.current === key ? await read(false) : true;
    // The composer closes with the conversation. Gone before it hears why, it leaves the reason to a notice.
    if (kept === false) flushSync(redraw);
    return kept ? null : { sent: false, confirmed: false, restoreDraft: true, reason: "prompt_unavailable",
      message: kept === null ? agentTabStrings.screenUnread : agentTabStrings.promptUnavailable };
  }, []);
  return { open, beforeSend };
}
