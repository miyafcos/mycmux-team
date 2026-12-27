import { ASK_QUESTION_POLL_MS, refreshAskQuestionFromTail, useAskQuestionStore } from "../../stores/askQuestionStore";
import { isTerminalParsingCurrentOutput } from "../terminal/terminalCache";

/**
 * Keeps the questions of these sessions up to date from what the backend kept of their screens. A terminal that
 * is drawn reads its own; one under the dashboard or its conversation is not drawn, so it cannot.
 */
export function watchAskQuestions(sessionIds: readonly string[], everyMs = ASK_QUESTION_POLL_MS): () => void {
  if (!sessionIds.length) return () => {};
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      for (const sessionId of sessionIds) {
        if (stopped) return;
        // An answer being sent reads the screen itself, step by step.
        if (useAskQuestionStore.getState().bySession[sessionId]?.inFlight || isTerminalParsingCurrentOutput(sessionId)) continue;
        await refreshAskQuestionFromTail(sessionId);
      }
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = window.setInterval(() => { void tick(); }, everyMs);
  return () => { stopped = true; window.clearInterval(timer); };
}
