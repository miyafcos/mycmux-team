import type { AskQuestionDeps } from "./askQuestionKeys";
import {
  findNumberedOption,
  isAskQuestionBusy,
  submitAskQuestionChoice,
  submitAskQuestionReview,
  toggleAskQuestionDraft,
} from "./askQuestionRouting";
import { getAskQuestionSession } from "../../stores/askQuestionStore";

/** The digit of a key that was pressed once and by itself, or 0. A held key would answer the next question too. */
export function plainDigit(event: KeyboardEvent): number {
  return /^[1-9]$/.test(event.key) && !event.repeat && !event.isComposing && event.keyCode !== 229
    && !event.ctrlKey && !event.metaKey && !event.altKey ? Number(event.key) : 0;
}

/** Answers with a digit pressed on the card of a question. False when no question is on the screen. */
export function answerWithDigit(sessionId: string, digit: number, ...how: [] | [Partial<AskQuestionDeps>]): boolean {
  const { screen } = getAskQuestionSession(sessionId);
  if (!screen) return false;
  if (isAskQuestionBusy(sessionId)) return true;
  if (screen.kind === "review") {
    if (digit === 1 && screen.options.some((option) => option.index === 1 && option.role === "submit")) {
      void submitAskQuestionReview(sessionId, ...how);
    }
  } else if (findNumberedOption(screen, digit)) {
    if (screen.multiSelect) toggleAskQuestionDraft(sessionId, digit);
    else void submitAskQuestionChoice(sessionId, digit, ...how);
  }
  return true;
}
