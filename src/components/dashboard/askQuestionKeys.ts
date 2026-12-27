import { handleSocketCommand, readPaneTail } from "../layout/socketCommands";
import type { TranscriptDescriptor } from "../../lib/livebrief";
import { noteHumanSent } from "../../lib/humanSent";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { getSessionInputRevision } from "../../lib/ipc";
import { scanAskQuestion, screenContentKey, type AskScreen } from "../../lib/askQuestionScan";
import {
  askPromptId,
  hookLaunchId,
  isCurrentPromptLaunch,
  matchesQuestionConversation,
  tryAnswerPrompt,
} from "../../lib/askQuestionPrompt";
import { useSessionAttentionStore, type SessionAttention } from "../../stores/sessionAttentionStore";
import {
  ASK_QUESTION_TAIL_LINES,
  checkedOptionIndexes,
  getAskQuestionSession,
  ingestAskQuestionLines,
  screenStateKey,
  useAskQuestionStore,
  type AskStopReason,
} from "../../stores/askQuestionStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { canonicalPeerWindowTabs } from "./peerWindowTabs";
import { usePeerWindowTabsStore } from "./peerWindowTabsStore";

// One key at a time for the question on a terminal: each is sent only while the screen is still the one it was
// chosen on, and what it did is read back before the next. askQuestionRouting puts the keys of an answer together.

export type AskSentKey =
  | { kind: "text"; text: string }
  | { kind: "key"; key: string };

export interface AskSubmitResult {
  ok: boolean;
  stopReason: AskStopReason | null;
  keysSent: AskSentKey[];
  detail?: string;
}

export interface AskQuestionDeps {
  displayed?: TranscriptDescriptor;
  readTail: (sessionId: string, lines: number) => Promise<string[]>;
  readInputRevision: (sessionId: string) => Promise<number>;
  send: (args: Record<string, unknown>) => Promise<unknown>;
  attentionFor: (sessionId: string) => SessionAttention | undefined;
  sessionExists: (sessionId: string) => boolean;
  claimPrompt: (sessionId: string, promptId: string) => Promise<boolean>;
  isCurrentLaunch: (sessionId: string, launchId: string) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  waitTimeoutMs: number;
  pollMs: number;
}

const DEFAULT_WAIT_TIMEOUT_MS = 1_500;
const DEFAULT_POLL_MS = 50;
/** A question that is the last one has gone for good after this many looks without it. */
const GONE_POLLS = 6;

function defaultDeps(): AskQuestionDeps {
  return {
    readTail: (sessionId, lines) => readPaneTail(sessionId, lines, true),
    readInputRevision: (sessionId) => getSessionInputRevision(sessionId),
    send: (args) => handleSocketCommand("pane.send_text", args),
    attentionFor: (sessionId) => useSessionAttentionStore.getState().attentionBySession[sessionId],
    sessionExists: (sessionId) => useWorkspaceListStore.getState().workspaces.some((workspace) => (
      workspace.panes.some((pane) => pane.tabs.some((tab) => tab.sessionId === sessionId))
    )) || canonicalPeerWindowTabs(usePeerWindowTabsStore.getState().index, useWorkspaceListStore.getState().workspaces)
      .some(peer => peer.tab.sessionId === sessionId),
    claimPrompt: tryAnswerPrompt,
    isCurrentLaunch: isCurrentPromptLaunch,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    waitTimeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
    pollMs: DEFAULT_POLL_MS,
  };
}

export function mergeDeps(overrides?: Partial<AskQuestionDeps>): AskQuestionDeps {
  return { ...defaultDeps(), ...overrides };
}

export function emptyResult(stopReason: AskStopReason | null, keysSent: AskSentKey[] = []): AskSubmitResult {
  return { ok: false, stopReason, keysSent };
}

export function okResult(keysSent: AskSentKey[]): AskSubmitResult {
  return { ok: true, stopReason: null, keysSent };
}

/** Stops with a reason the card shows. */
export function stopped(sessionId: string, reason: AskStopReason, keysSent: AskSentKey[]): AskSubmitResult {
  useAskQuestionStore.getState().setStopReason(sessionId, reason);
  return emptyResult(reason, keysSent);
}

function gone(sessionId: string, reason: AskStopReason, keysSent: AskSentKey[]): AskSubmitResult {
  useAskQuestionStore.getState().clearScreen(sessionId, reason);
  return emptyResult(reason, keysSent);
}

function sendRejected(result: unknown): result is { sent: false; reason?: string } {
  return Boolean(result && typeof result === "object" && "sent" in result && (result as { sent: unknown }).sent === false);
}

function sendUnconfirmed(result: unknown): boolean {
  return Boolean(
    result
    && typeof result === "object"
    && "ok" in result
    && (result as { ok: unknown }).ok === false,
  );
}

function lockStopReason(result: { sent: false; reason?: string }): AskStopReason {
  if (result.reason === "attention_id") return "attention_mismatch";
  if (
    result.reason === "session_revision"
    || result.reason === "session_epoch"
    || result.reason === "input_revision"
    || result.reason === "incomplete_expectations"
  ) {
    return "session_revision_mismatch";
  }
  if (result.reason === "unknown_session") return "target_disappeared";
  return "ambiguous";
}

export interface AskInputLock {
  expectedAttentionId: string;
  expectedSessionEpoch: number;
  expectedSessionRevision: number;
  expectedInputRevision: number;
}

export function captureLock(
  attention: SessionAttention | undefined,
  expectedInputRevision: number | null,
): AskInputLock | null {
  if (
    !attention?.attentionId
    || attention.kind !== "input"
    || !Number.isInteger(attention.sessionEpoch)
    || attention.sessionEpoch! < 0
    || !Number.isInteger(expectedInputRevision)
    || expectedInputRevision! < 0
  ) {
    return null;
  }
  return {
    expectedAttentionId: attention.attentionId,
    expectedSessionEpoch: attention.sessionEpoch!,
    expectedSessionRevision: attention.sessionRevision,
    expectedInputRevision: expectedInputRevision!,
  };
}

function lockArgs(
  sessionId: string,
  lock: AskInputLock,
): Record<string, unknown> {
  return {
    sessionId,
    expectedAttentionId: lock.expectedAttentionId,
    expectedSessionEpoch: lock.expectedSessionEpoch,
    expectedSessionRevision: lock.expectedSessionRevision,
    expectedInputRevision: lock.expectedInputRevision,
  };
}

/** The screen as it was just read, with what a key needs to be sent to it and no other. */
export interface Preflight {
  screen: AskScreen;
  lock: AskInputLock;
}

interface Expected {
  contentKey: string;
  activeTab?: string;
  checked?: number[];
  expectedAttentionId: string;
  expectedSessionEpoch: number;
  expectedSessionRevision: number;
  expectedInputRevision: number;
  launchId?: string;
}

async function preflight(
  sessionId: string,
  expected: Expected,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<Preflight | AskSubmitResult> {
  function checkTarget(): AskSubmitResult | null {
    if (!deps.sessionExists(sessionId)) return gone(sessionId, "target_disappeared", keysSent);

    const attention = deps.attentionFor(sessionId);
    if (!attention?.attentionId || attention.kind !== "input" || attention.attentionId !== expected.expectedAttentionId) {
      return stopped(sessionId, "attention_mismatch", keysSent);
    }
    // The state is reported again for many reasons, the click of this answer among them. The request is what counts.
    if (attention.sessionEpoch !== expected.expectedSessionEpoch
      || attention.sessionRevision < expected.expectedSessionRevision) {
      return stopped(sessionId, "session_revision_mismatch", keysSent);
    }
    return null;
  }
  const targetFailure = checkTarget();
  if (targetFailure) return targetFailure;
  if (expected.launchId !== undefined) {
    let current = false;
    try {
      current = await deps.isCurrentLaunch(sessionId, expected.launchId);
    } catch {
      current = false;
    }
    if (!current) return stopped(sessionId, "superseded_launch", keysSent);
  }

  let lines: string[];
  let observedInputRevision: number;
  try {
    observedInputRevision = await deps.readInputRevision(sessionId);
    lines = await deps.readTail(sessionId, ASK_QUESTION_TAIL_LINES);
  } catch {
    return gone(sessionId, "read_failure", keysSent);
  }

  let screen = ingestAskQuestionLines(sessionId, lines, deps.now(), observedInputRevision);
  if (!screen) return gone(sessionId, "null_scan", keysSent);
  if (screenContentKey(screen) !== expected.contentKey) return stopped(sessionId, "stale_question", keysSent);
  if (expected.activeTab !== undefined) {
    const active = screen.tabs.find((tab) => tab.active)?.label;
    if (active !== expected.activeTab) return stopped(sessionId, "stale_question", keysSent);
  }
  if (expected.checked) {
    const actual = checkedOptionIndexes(screen);
    if (actual.length !== expected.checked.length || actual.some((value, index) => value !== expected.checked![index])) {
      return stopped(sessionId, "ambiguous", keysSent);
    }
  }

  let inputRevision = expected.expectedInputRevision;
  if (observedInputRevision !== inputRevision) {
    const firstRevision = observedInputRevision;
    const firstState = screenStateKey(screen);
    // One bounded settle interval, followed by the second revision/screen read.
    await deps.sleep(deps.pollMs);
    const settledTargetFailure = checkTarget();
    if (settledTargetFailure) return settledTargetFailure;
    try {
      observedInputRevision = await deps.readInputRevision(sessionId);
      lines = await deps.readTail(sessionId, ASK_QUESTION_TAIL_LINES);
    } catch {
      return gone(sessionId, "read_failure", keysSent);
    }
    const rereadTargetFailure = checkTarget();
    if (rereadTargetFailure) return rereadTargetFailure;
    screen = ingestAskQuestionLines(sessionId, lines, deps.now(), observedInputRevision);
    if (!screen) return gone(sessionId, "null_scan", keysSent);
    if (screenContentKey(screen) !== expected.contentKey) return stopped(sessionId, "stale_question", keysSent);
    if (observedInputRevision !== firstRevision) return stopped(sessionId, "session_revision_mismatch", keysSent);
    if (screenStateKey(screen) !== firstState) return stopped(sessionId, "ambiguous", keysSent);
    useAskQuestionStore.getState().rebindInputRevision(sessionId, inputRevision, observedInputRevision);
    inputRevision = observedInputRevision;
  }

  const lock = captureLock(
    deps.attentionFor(sessionId),
    getAskQuestionSession(sessionId).expectedInputRevision,
  );
  if (!lock || lock.expectedAttentionId !== expected.expectedAttentionId) {
    return stopped(sessionId, "attention_mismatch", keysSent);
  }
  if (
    expected.expectedSessionEpoch !== lock.expectedSessionEpoch
    || lock.expectedSessionRevision < expected.expectedSessionRevision
    || inputRevision !== lock.expectedInputRevision
  ) {
    return stopped(sessionId, "session_revision_mismatch", keysSent);
  }

  return { screen, lock };
}

/** Reads the terminal again and checks that it still shows the same request, in the state it was left in. */
export async function recheck(
  sessionId: string,
  { screen, lock }: Preflight,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<Preflight | AskSubmitResult> {
  const expected = expectedFromStore(sessionId, deps);
  if ("ok" in expected) return expected;
  // The same words can be asked again: an answer stays with the request it was begun for.
  if (expected.expectedAttentionId !== lock.expectedAttentionId || expected.expectedSessionEpoch !== lock.expectedSessionEpoch) {
    return stopped(sessionId, "attention_mismatch", keysSent);
  }
  return preflight(sessionId, {
    ...expected,
    contentKey: screenContentKey(screen),
    checked: checkedOptionIndexes(screen),
  }, deps, keysSent);
}

/** How often a refused key is tried again with the newest state of its session. */
const MOST_RENEWALS = 5;

export async function sendOnce(
  sessionId: string,
  key: AskSentKey,
  lock: AskInputLock,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<AskSubmitResult | null> {
  const send = (current: AskInputLock) => deps.send({
    ...lockArgs(sessionId, current),
    ...(deps.displayed ? {
      expectedAgentKind: deps.displayed.expectedAgentKind,
      expectedAgentSessionId: deps.displayed.expectedAgentSessionId,
    } : {}),
    ...(key.kind === "text" ? { text: key.text } : { text: "", key: key.key }),
  });
  try {
    let result = await send(lock);
    // Refused before anything was written. The same request without any input since then is still the same question.
    for (let renewed = 0; renewed < MOST_RENEWALS && sendRejected(result) && result.reason === "session_revision"; renewed += 1) {
      await deps.sleep(deps.pollMs);
      const current = captureLock(deps.attentionFor(sessionId), lock.expectedInputRevision);
      if (current?.expectedAttentionId !== lock.expectedAttentionId
        || current.expectedSessionEpoch !== lock.expectedSessionEpoch) break;
      result = await send(current);
    }
    if (sendRejected(result)) {
      return { ...stopped(sessionId, lockStopReason(result), keysSent), ...(result.reason ? { detail: result.reason } : {}) };
    }
    if (sendUnconfirmed(result)) {
      keysSent.push(key);
      return stopped(sessionId, "unchanged_screen", keysSent);
    }
    useAskQuestionStore.getState().advanceInputRevision(
      sessionId,
      lock.expectedInputRevision,
    );
    keysSent.push(key);
    return null;
  } catch {
    return stopped(sessionId, "transport", keysSent);
  }
}

/** One look at the terminal after a key. */
export async function look(
  sessionId: string, deps: AskQuestionDeps, keysSent: AskSentKey[],
): Promise<{ lines: string[]; revision: number; screen: AskScreen | null } | AskSubmitResult> {
  await deps.sleep(deps.pollMs);
  if (!deps.sessionExists(sessionId)) return gone(sessionId, "target_disappeared", keysSent);
  try {
    const revision = await deps.readInputRevision(sessionId);
    const lines = await deps.readTail(sessionId, ASK_QUESTION_TAIL_LINES);
    return { lines, revision, screen: scanAskQuestion(lines) };
  } catch {
    return gone(sessionId, "read_failure", keysSent);
  }
}

export type WaitOutcome =
  | { kind: "screen"; screen: AskScreen }
  | { kind: "gone" }
  | { kind: "stop"; result: AskSubmitResult };

/** Whether an answer here closes the dialog, instead of bringing up the next question or the review. */
export function closesWithAnswer(screen: AskScreen): boolean {
  return screen.kind === "review" || screen.kind === "single" && (!screen.multiSelect || Boolean(screen.dialog));
}

/** `unread` tells a screen that cannot be read but is still the same from one without the question. */
export async function waitForScreenChange(
  sessionId: string,
  before: AskScreen,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
  unread: (lines: readonly string[]) => boolean = () => false,
): Promise<WaitOutcome> {
  const beforeState = screenStateKey(before);
  const polls = Math.max(1, Math.ceil(deps.waitTimeoutMs / deps.pollMs));
  const closes = closesWithAnswer(before);
  let without = 0;
  for (let poll = 0; poll < polls; poll += 1) {
    const seen = await look(sessionId, deps, keysSent);
    if ("ok" in seen) return { kind: "stop", result: seen };
    const { screen, lines, revision } = seen;
    if (!screen) {
      const still = unread(lines);
      without = still ? 0 : without + 1;
      if (without < Math.min(polls, GONE_POLLS) || !closes && poll + 1 < polls) continue;
      ingestAskQuestionLines(sessionId, lines, deps.now(), revision);
      return { kind: "gone" };
    }
    without = 0;
    if (screenStateKey(screen) !== beforeState) {
      ingestAskQuestionLines(sessionId, lines, deps.now(), revision);
      return { kind: "screen", screen };
    }
  }
  return { kind: "stop", result: stopped(sessionId, "timed_out", keysSent) };
}

/** More keys than any walk through the choices takes: someone else is typing there. */
const MOST_KEYS = 40;

/**
 * Presses one key at a time until the screen is as wanted. `next` names the key for the screen as it is, and
 * null when there is nothing left to do; `did` says whether that key did what it is for.
 */
export async function pressUntil(
  sessionId: string,
  start: Preflight,
  next: (screen: AskScreen) => AskSentKey | AskStopReason | null,
  did: (before: AskScreen, after: AskScreen) => boolean,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
): Promise<Preflight | AskSubmitResult> {
  let at = start;
  for (let pressed = 0; pressed < MOST_KEYS; pressed += 1) {
    const wanted = next(at.screen);
    if (wanted === null) return at;
    if (typeof wanted === "string") return stopped(sessionId, wanted, keysSent);
    const ready = await recheck(sessionId, at, deps, keysSent);
    if ("ok" in ready) return ready;
    if (screenStateKey(ready.screen) !== screenStateKey(at.screen)) {
      at = ready;
      continue;
    }
    const failed = await sendOnce(sessionId, wanted, ready.lock, deps, keysSent);
    if (failed) return failed;
    const wait = await waitForScreenChange(sessionId, ready.screen, deps, keysSent);
    if (wait.kind === "gone") return gone(sessionId, "target_disappeared", keysSent);
    if (wait.kind === "stop") return wait.result;
    if (screenContentKey(wait.screen) !== screenContentKey(ready.screen)) {
      return stopped(sessionId, "stale_question", keysSent);
    }
    if (!did(ready.screen, wait.screen)) return stopped(sessionId, "unchanged_screen", keysSent);
    const lock = captureLock(deps.attentionFor(sessionId), getAskQuestionSession(sessionId).expectedInputRevision) ?? ready.lock;
    const { expectedAttentionId, expectedSessionEpoch } = ready.lock;
    at = { screen: wait.screen, lock: { ...lock, expectedAttentionId, expectedSessionEpoch } };
  }
  return stopped(sessionId, "ambiguous", keysSent);
}

function noteAnswer(sessionId: string, displayed?: TranscriptDescriptor): void {
  if (displayed && displayed.ptySessionId !== sessionId) return;
  noteHumanSent(sessionId, displayed?.expectedAgentSessionId ?? usePaneMetadataStore.getState().metadata[sessionId]?.agentSessionId);
}

function expectedFromStore(sessionId: string, deps: AskQuestionDeps): Expected & { promptId: string } | AskSubmitResult {
  const session = getAskQuestionSession(sessionId);
  if (!session.screen) return emptyResult("null_scan");
  if (session.expectedInputRevision === null) return stopped(sessionId, "session_revision_mismatch", []);
  const lock = captureLock(deps.attentionFor(sessionId), session.expectedInputRevision);
  if (!lock) return stopped(sessionId, "attention_mismatch", []);
  const activeTab = session.screen.tabs.find((tab) => tab.active)?.label;
  const launchId = hookLaunchId(lock.expectedAttentionId);
  return {
    contentKey: screenContentKey(session.screen),
    ...(activeTab !== undefined ? { activeTab } : {}),
    ...lock,
    promptId: askPromptId(sessionId, lock.expectedAttentionId, session.screen),
    ...(launchId !== undefined ? { launchId } : {}),
  };
}

/** Questions claimed here whose answer stopped before the key that gives it, so it may be tried again. */
const unanswered = new Set<string>();

async function claim(sessionId: string, promptId: string, deps: AskQuestionDeps): Promise<AskSubmitResult | null> {
  const store = useAskQuestionStore.getState();
  const { displayed } = deps;
  if (displayed && (sessionId !== displayed.ptySessionId
    || !await matchesQuestionConversation(sessionId, displayed.expectedAgentKind, displayed.expectedAgentSessionId))) {
    return stopped(sessionId, "stale_question", []);
  }
  let claimed = unanswered.delete(promptId);
  try {
    claimed = claimed || await deps.claimPrompt(sessionId, promptId);
  } catch {
    return stopped(sessionId, "transport", []);
  }
  if (!claimed) {
    // The answer on its way says itself how it goes.
    return getAskQuestionSession(sessionId).inFlight ? emptyResult("already_answered") : stopped(sessionId, "already_answered", []);
  }
  store.setInFlight(sessionId, true);
  store.setStopReason(sessionId, null);
  return null;
}

export interface Attempt {
  /** The key that gives the answer may have arrived, so the question is not to be answered again. */
  answered: boolean;
}

/** Runs one answer to the question on the screen, with no other answer beside it. */
export async function answerQuestion(
  sessionId: string,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
  give: (start: Preflight, attempt: Attempt) => Promise<AskSubmitResult>,
): Promise<AskSubmitResult> {
  noteAnswer(sessionId, deps.displayed);
  const expected = expectedFromStore(sessionId, deps);
  if ("ok" in expected) return expected;
  const { screen } = getAskQuestionSession(sessionId);
  const ready = await preflight(sessionId, { ...expected, checked: checkedOptionIndexes(screen!) }, deps, keysSent);
  if ("ok" in ready) return ready;
  const busy = await claim(sessionId, expected.promptId, deps);
  if (busy) return busy;
  const attempt: Attempt = { answered: false };
  try {
    const result = await give(ready, attempt);
    if (result.ok && !getAskQuestionSession(sessionId).screen) {
      useAskQuestionStore.getState().noteAnswered(sessionId, expected.expectedAttentionId);
    }
    return result;
  } finally {
    if (!attempt.answered) unanswered.add(expected.promptId);
    useAskQuestionStore.getState().setInFlight(sessionId, false);
  }
}

/** Sends the key that gives the answer. Only one that was refused leaves the question open. */
export async function sendAnswer(
  sessionId: string,
  key: AskSentKey,
  at: Preflight,
  attempt: Attempt,
  deps: AskQuestionDeps,
  keysSent: AskSentKey[],
  unread?: (lines: readonly string[]) => boolean,
): Promise<WaitOutcome> {
  const before = keysSent.length;
  attempt.answered = true;
  const failed = await sendOnce(sessionId, key, at.lock, deps, keysSent);
  if (!failed) return waitForScreenChange(sessionId, at.screen, deps, keysSent, unread);
  attempt.answered = keysSent.length > before || failed.stopReason === "transport";
  return { kind: "stop", result: failed };
}
