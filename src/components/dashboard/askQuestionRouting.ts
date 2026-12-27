import { screenContentKey, type AskOption, type AskScreen } from "../../lib/askQuestionScan";
import { endsWithTypedAnswer, OWN_ANSWER_PROMPT } from "../../lib/askDialogScan";
import { buildComposerPayload } from "../../lib/composerSend";
import { sameWithoutSpaces } from "../../lib/wrappedRows";
import {
  checkedOptionIndexes,
  getAskQuestionSession,
  ingestAskQuestionLines,
  questionKey,
  screenStateKey,
  useAskQuestionStore,
} from "../../stores/askQuestionStore";
import {
  answerQuestion,
  captureLock,
  closesWithAnswer,
  emptyResult,
  look,
  mergeDeps,
  okResult,
  pressUntil,
  recheck,
  sendAnswer,
  sendOnce,
  stopped,
  type AskQuestionDeps,
  type AskSentKey,
  type AskSubmitResult,
  type Attempt,
  type Preflight,
  type WaitOutcome,
} from "./askQuestionKeys";

export type { AskQuestionDeps, AskSentKey, AskSubmitResult } from "./askQuestionKeys";

/** Time for the terminal to draw one more character of an answer. */
const TYPING_MS = 5;

export function findNumberedOption(screen: AskScreen, index: number): AskOption | undefined {
  if (!Number.isInteger(index) || index < 1 || index > 9) return undefined;
  return screen.options.find((option) => option.index === index && option.role === "option");
}

export function findSubmitOption(screen: AskScreen): AskOption | undefined {
  return screen.options.find((option) => option.role === "submit" && option.index === null);
}

/** The last choice of a dialog, which takes an answer in the user's own words. */
export function findOwnAnswer(screen: AskScreen): AskOption | undefined {
  return screen.dialog ? screen.options.find((option) => option.role === "typeSomething") : undefined;
}

const ownWords = (screen: AskScreen) => findOwnAnswer(screen)?.label ?? "";
const cursorRow = (screen: AskScreen) => screen.options.findIndex((option) => option.current);

/** Walks the cursor to a row, one row at a time. */
function moveTo(
  sessionId: string,
  start: Preflight,
  goal: (screen: AskScreen) => AskOption | undefined,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<Preflight | AskSubmitResult> {
  const left = (screen: AskScreen): number => {
    const option = goal(screen);
    return option && cursorRow(screen) >= 0 ? screen.options.indexOf(option) - cursorRow(screen) : Number.NaN;
  };
  return pressUntil(sessionId, start, (screen) => {
    const rows = left(screen);
    return Number.isNaN(rows) ? "ambiguous" : rows === 0 ? null : { kind: "key", key: rows > 0 ? "down" : "up" };
  }, (before, after) => cursorRow(after) - cursorRow(before) === Math.sign(left(before)), deps, keysSent);
}

/** With the cursor on the user's own answer, a digit is typed there instead of choosing. */
async function leaveOwnAnswer(
  sessionId: string,
  start: Preflight,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<Preflight | AskSubmitResult> {
  if (!start.screen.dialog || !(findOwnAnswer(start.screen)?.current || findSubmitOption(start.screen)?.current)) return start;
  return moveTo(sessionId, start, (screen) => {
    const choices = screen.options.filter((option) => option.role === "option");
    return choices[choices.length - 1];
  }, deps, keysSent);
}

/** Per terminal, the question whose answer was written there but never seen on the screen, and after which input. */
const undrawn = new Map<string, string>();

/** Types an answer in the user's own words, and waits until the terminal shows all of it. */
async function typeOwnAnswer(
  sessionId: string,
  start: Preflight,
  text: string,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<Preflight | AskSubmitResult> {
  const own = findOwnAnswer(start.screen);
  if (!own?.current) return stopped(sessionId, "ambiguous", keysSent);
  // An attempt that stopped can have left it there.
  if (own.label !== OWN_ANSWER_PROMPT) {
    return sameWithoutSpaces(own.label, text) ? start : stopped(sessionId, "typed_in_terminal", keysSent);
  }
  const ready = await recheck(sessionId, start, deps, keysSent);
  if ("ok" in ready) return ready;
  if (screenStateKey(ready.screen) !== screenStateKey(start.screen)) return stopped(sessionId, "ambiguous", keysSent);
  // Written before and still not drawn: a busy terminal draws it late, and writing it again would double it.
  let typedAt = ready.lock.expectedInputRevision;
  const mark = () => JSON.stringify([ready.lock.expectedAttentionId, screenContentKey(ready.screen), typedAt]);
  if (undrawn.get(sessionId) !== mark()) {
    const { body } = buildComposerPayload({ text, target: "claude" });
    const failed = await sendOnce(sessionId, { kind: "text", text: body }, ready.lock, deps, keysSent);
    if (failed) return failed;
    typedAt += 1;
    undrawn.set(sessionId, mark());
  }
  const polls = Math.max(1, Math.ceil((deps.waitTimeoutMs * 2 + text.length * TYPING_MS) / deps.pollMs));
  for (let poll = 0; poll < polls; poll += 1) {
    const seen = await look(sessionId, deps, keysSent);
    if ("ok" in seen) return seen;
    const { screen, lines, revision } = seen;
    if (screen && screenContentKey(screen) !== screenContentKey(ready.screen)) return stopped(sessionId, "stale_question", keysSent);
    const typed = screen && findOwnAnswer(screen);
    if (typed ? !typed.current || !sameWithoutSpaces(typed.label, text) : !endsWithTypedAnswer(lines, text)) continue;
    undrawn.delete(sessionId);
    if (screen) ingestAskQuestionLines(sessionId, lines, deps.now(), revision);
    const lock = captureLock(deps.attentionFor(sessionId), typedAt);
    if (lock?.expectedAttentionId !== ready.lock.expectedAttentionId || lock.expectedSessionEpoch !== ready.lock.expectedSessionEpoch) {
      return stopped(sessionId, "attention_mismatch", keysSent);
    }
    return { screen: screen ?? ready.screen, lock };
  }
  return stopped(sessionId, "unconfirmed_text", keysSent);
}

/** What the terminal shows after an answer: nothing more of the question, the next one, or the review. */
function settle(sessionId: string, before: AskScreen, wait: WaitOutcome, keysSent: AskSentKey[]): AskSubmitResult {
  if (wait.kind === "stop") return wait.result;
  const store = useAskQuestionStore.getState();
  if (wait.kind === "gone") {
    const closed = closesWithAnswer(before);
    store.clearScreen(sessionId, closed ? null : "ambiguous");
    return closed ? okResult(keysSent) : emptyResult("ambiguous", keysSent);
  }
  const next = wait.screen;
  if (screenContentKey(next) === screenContentKey(before)) return stopped(sessionId, "unchanged_screen", keysSent);
  if (next.kind === "review") {
    store.setConfirmedStage(sessionId, "review");
    return okResult(keysSent);
  }
  const { confirmedKeys } = getAskQuestionSession(sessionId);
  if (confirmedKeys.includes(questionKey(next)) || confirmedKeys.includes("review")) return okResult(keysSent);
  store.setStopReason(sessionId, "needs_confirmation");
  store.setConfirmedStage(sessionId, "awaiting_confirmation");
  return emptyResult("needs_confirmation", keysSent);
}

/**
 * Send one numbered choice for the currently visible question. Never invents
 * answers for tabs that have not been shown, and never retries a key.
 */
export async function submitAskQuestionChoice(
  sessionId: string,
  optionIndex: number,
  overrides?: Partial<AskQuestionDeps>,
): Promise<AskSubmitResult> {
  const deps = mergeDeps(overrides);
  const keysSent: AskSentKey[] = [];
  const { screen } = getAskQuestionSession(sessionId);
  if (!screen) return emptyResult("null_scan", keysSent);
  if (screen.kind === "review" || !findNumberedOption(screen, optionIndex)) {
    return stopped(sessionId, "ambiguous", keysSent);
  }
  return answerQuestion(sessionId, deps, keysSent, async (start, attempt) => {
    const store = useAskQuestionStore.getState();
    store.setDraft(sessionId, questionKey(screen), optionIndex);
    store.confirmQuestion(sessionId, questionKey(screen));
    const ready = await leaveOwnAnswer(sessionId, start, deps, keysSent);
    if ("ok" in ready) return ready;
    const wait = await sendAnswer(sessionId, { kind: "text", text: String(optionIndex) }, ready, attempt, deps, keysSent);
    return settle(sessionId, ready.screen, wait, keysSent);
  });
}

/** One choice given in the user's own words. */
async function giveOwnAnswer(
  sessionId: string,
  text: string,
  start: Preflight,
  attempt: Attempt,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<AskSubmitResult> {
  // Its number only moves the cursor there.
  const there = await pressUntil(sessionId, start, (screen) => {
    const own = findOwnAnswer(screen);
    return !own ? "ambiguous" : own.current ? null : { kind: "text", text: String(own.index) };
  }, (_, after) => Boolean(findOwnAnswer(after)?.current), deps, keysSent);
  if ("ok" in there) return there;
  const typed = await typeOwnAnswer(sessionId, there, text, deps, keysSent);
  if ("ok" in typed) return typed;
  const wait = await sendAnswer(sessionId, { kind: "key", key: "enter" }, typed, attempt, deps, keysSent,
    (lines) => endsWithTypedAnswer(lines, text));
  return settle(sessionId, typed.screen, wait, keysSent);
}

/** The ticked choices, with an answer in the user's own words beside them when there is one. */
async function giveSeveral(
  sessionId: string,
  text: string | null,
  start: Preflight,
  attempt: Attempt,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<AskSubmitResult> {
  const key = questionKey(start.screen);
  const wanted = getAskQuestionSession(sessionId).draftChecked[key] ?? checkedOptionIndexes(start.screen);
  useAskQuestionStore.getState().confirmQuestion(sessionId, key);

  let at = await leaveOwnAnswer(sessionId, start, deps, keysSent);
  if ("ok" in at) return at;
  at = await pressUntil(sessionId, at, (screen) => {
    const ticked = checkedOptionIndexes(screen);
    const wrong = screen.options.find(({ index, role }) => (
      index !== null && role === "option" && wanted.includes(index) !== ticked.includes(index)
    ));
    return wrong ? { kind: "text", text: String(wrong.index) } : null;
  }, (before, after) => checkedOptionIndexes(before).length !== checkedOptionIndexes(after).length, deps, keysSent);
  if ("ok" in at) return at;
  if (text) {
    at = await moveTo(sessionId, at, findOwnAnswer, deps, keysSent);
    if ("ok" in at) return at;
    at = await typeOwnAnswer(sessionId, at, text, deps, keysSent);
    if ("ok" in at) return at;
  }
  at = await moveTo(sessionId, at, findSubmitOption, deps, keysSent);
  if ("ok" in at) return at;
  const ready = await recheck(sessionId, at, deps, keysSent);
  if ("ok" in ready) return ready;
  if (!findSubmitOption(ready.screen)?.current) return stopped(sessionId, "ambiguous", keysSent);
  // What someone has typed at the terminal meanwhile would go along with the ticked choices.
  if (!sameWithoutSpaces(ownWords(ready.screen), text ?? ownWords(start.screen))) return stopped(sessionId, "typed_in_terminal", keysSent);

  const wait = await sendAnswer(sessionId, { kind: "key", key: "enter" }, ready, attempt, deps, keysSent);
  if (ready.screen.dialog || ready.screen.tabs.length > 1 || wait.kind !== "screen") return settle(sessionId, ready.screen, wait, keysSent);
  // The earlier dialog asks once more even after a single question. The review of several is for the person to send.
  if (wait.screen.kind !== "review") return stopped(sessionId, "ambiguous", keysSent);
  const review = await recheck(sessionId, { screen: wait.screen, lock: ready.lock }, deps, keysSent);
  return "ok" in review ? review : giveReview(sessionId, review, attempt, deps, keysSent);
}

/**
 * Apply the operator's multiSelect draft: toggle the symmetric difference,
 * walk to the unnumbered Submit row and press Enter once.
 */
export async function submitAskQuestionMultiSelect(
  sessionId: string,
  overrides?: Partial<AskQuestionDeps>,
): Promise<AskSubmitResult> {
  const deps = mergeDeps(overrides);
  const keysSent: AskSentKey[] = [];
  const { screen } = getAskQuestionSession(sessionId);
  if (!screen) return emptyResult("null_scan", keysSent);
  if (!screen.multiSelect) return stopped(sessionId, "ambiguous", keysSent);
  return answerQuestion(sessionId, deps, keysSent, (start, attempt) => (
    giveSeveral(sessionId, null, start, attempt, deps, keysSent)
  ));
}

/** Answers in the user's own words; with several answers, the ticked choices go along. */
export async function submitAskQuestionText(
  sessionId: string,
  answer: string,
  overrides?: Partial<AskQuestionDeps>,
): Promise<AskSubmitResult> {
  const deps = mergeDeps(overrides);
  const keysSent: AskSentKey[] = [];
  const { screen } = getAskQuestionSession(sessionId);
  if (!screen) return emptyResult("null_scan", keysSent);
  // A tab or another control character would leave the row instead of being typed there.
  const text = answer.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "").trim();
  if (!text || !findOwnAnswer(screen)) return stopped(sessionId, "ambiguous", keysSent);
  return answerQuestion(sessionId, deps, keysSent, (start, attempt) => (
    (screen.multiSelect ? giveSeveral : giveOwnAnswer)(sessionId, text, start, attempt, deps, keysSent)
  ));
}

async function giveReview(
  sessionId: string,
  start: Preflight,
  attempt: Attempt,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<AskSubmitResult> {
  if (!start.screen.options.some((option) => option.index === 1 && option.role === "submit")) {
    return stopped(sessionId, "ambiguous", keysSent);
  }
  const wait = await sendAnswer(sessionId, { kind: "text", text: "1" }, start, attempt, deps, keysSent);
  return settle(sessionId, start.screen, wait, keysSent);
}

export async function submitAskQuestionReview(
  sessionId: string,
  overrides?: Partial<AskQuestionDeps>,
): Promise<AskSubmitResult> {
  const deps = mergeDeps(overrides);
  const keysSent: AskSentKey[] = [];
  if (getAskQuestionSession(sessionId).screen?.kind !== "review") return emptyResult("null_scan", keysSent);
  return answerQuestion(sessionId, deps, keysSent, (start, attempt) => {
    useAskQuestionStore.getState().confirmQuestion(sessionId, "review");
    return giveReview(sessionId, start, attempt, deps, keysSent);
  });
}

export function toggleAskQuestionDraft(sessionId: string, optionIndex: number): void {
  const session = getAskQuestionSession(sessionId);
  if (!session.screen) return;
  const key = questionKey(session.screen);
  const current = session.draftChecked[key] ?? checkedOptionIndexes(session.screen);
  const next = current.includes(optionIndex)
    ? current.filter((value) => value !== optionIndex)
    : [...current, optionIndex].sort((left, right) => left - right);
  useAskQuestionStore.getState().setDraftChecked(sessionId, key, next);
}

export function isAskQuestionBusy(sessionId: string): boolean {
  return getAskQuestionSession(sessionId).inFlight;
}
