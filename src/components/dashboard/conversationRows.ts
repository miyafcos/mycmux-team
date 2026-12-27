import { sameWithoutSpaces } from "../../lib/wrappedRows";
import type { ArchiveItem } from "../../lib/livebrief";
import { foldConversationTurns, type TurnFold, type TurnItem } from "../../lib/conversationTurns";
import { dashboardStrings } from "./dashboardStrings";

/** Tools whose target is the file they write. */
const WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** A reply that handed back to the person, with what its line and its list of files need. */
export interface FinishedReply extends TurnFold {
  /** Separate blocks retain their own search targets and full text. */
  parts: readonly ArchiveItem[];
  /** When it was written. */
  at: number | null;
  /** When the work behind it began. Null while its start is not loaded. */
  since: number | null;
  /** Files the tools of that work wrote. */
  written: readonly string[];
}

export function finishedReplies(
  items: readonly ArchiveItem[], options: { startLoaded: boolean; active: boolean },
): ReadonlyMap<string, FinishedReply> {
  // A single reply can have several consecutive text blocks marked as final.
  const turns: (TurnItem & { item: ArchiveItem; parts?: ArchiveItem[] })[] = [];
  for (const item of items) {
    const previous = turns[turns.length - 1];
    if (item.kind === "assistant" && item.turnEnd && previous?.kind === "agent" && previous.turnEnd) {
      (previous.parts ??= [previous.item]).push(item);
      previous.at = item.timestamp;
      continue;
    }
    turns.push({
      item, id: item.occurrenceId,
      kind: item.kind === "assistant" ? "agent" : item.kind === "user" ? "user" : "other",
      at: item.timestamp, turnEnd: item.turnEnd,
    });
  }
  const folds = new Map(foldConversationTurns(turns, options).map(fold => [fold.head, fold]));
  const replies = new Map<string, FinishedReply>();
  let since: number | null = null, written: string[] = [];
  for (const { item, parts, at } of turns) {
    if (item.kind === "user") { since = item.timestamp; written = []; }
    if (item.kind === "toolCall" && item.target && WRITERS.has(item.tool ?? "")) written.push(item.target);
    const fold = item.kind === "assistant" ? folds.get(item.occurrenceId) : undefined;
    if (!fold) continue;
    replies.set(fold.head, { ...fold, parts: parts ?? [item], at, since, written });
    // A later reply can start with a notice.
    since = at;
    written = [];
  }
  return replies;
}

export interface AskedQuestion {
  question: string;
  options: string[];
}

/** The record writes each question as one block: its text, then one choice per line. */
export function askedQuestions(text: string): AskedQuestion[] {
  return text.split("\n\n").flatMap(block => {
    const [question, ...options] = block.split("\n").map(withLineBreaks);
    return question.trim() ? [{ question, options: options.filter(option => option.trim()) }] : [];
  });
}

/** A line break inside a question or a choice is U+2028 there. */
export function withLineBreaks(recorded: string): string {
  return recorded.replace(/\u2028/g, "\n");
}

/** The answers in the order of their questions. One left open beside others says so, or the next would be read as its answer. */
function inOrder(given: readonly (string | null)[]): string | null {
  return given.some(Boolean) ? given.map(answer => answer || dashboardStrings.askQuestionUnanswered).join("\n") : null;
}

/** What can come between an answer and the next one. The rest of the sentence has no quotes, and an answer can. */
const BESIDE_ANSWER = /"(?= selected preview:| (?:user )?notes: )/;

/** The person's answer as its tool recorded it, or null when the record says something else. `ids` are those of the questions. */
export function recordedAnswer(asked: string, result: string, ids?: readonly string[]): string | null {
  try {
    // Codex: {"answers":{"<id>":{"answers":["..."]}}}, in no particular order.
    const { answers } = JSON.parse(result) as { answers?: Record<string, unknown> };
    if (!answers || typeof answers !== "object") return null;
    return inOrder((ids ?? Object.keys(answers)).map(id => {
      const value = answers[id];
      const said = Array.isArray(value) ? value : (value as { answers?: unknown } | null | undefined)?.answers;
      return Array.isArray(said) ? said.filter(line => typeof line === "string" && line.trim() !== "").join("\n") : null;
    }));
  } catch {
    // Claude: one sentence of "question"="answer" pairs, in the order they were asked.
    const marks = askedQuestions(asked).map(({ question }) => `"${question}"="`);
    let from = 0;
    return inOrder(marks.map((mark, index) => {
      const at = result.indexOf(mark, from);
      if (at < 0) return null;
      from = at + mark.length;
      const later = marks.slice(index + 1).map(next => result.indexOf(`, ${next}`, from)).filter(next => next >= 0);
      const rest = result.slice(from, later.length ? Math.min(...later) : undefined);
      const beside = rest.search(BESIDE_ANSWER);
      const end = beside < 0 ? rest.lastIndexOf("\"") : beside;
      return rest.slice(0, Math.max(0, end));
    }));
  }
}

/**
 * The card asks the questions of a call one after another and lists the answers before they go out,
 * so the conversation repeats none of them while it is up or about to come.
 * `prompt` is what the card asks: empty while it lists the answers, null before it is up.
 */
export function omitPendingQuestion(
  rows: ArchiveItem[], answers: ReturnType<typeof questionAnswers>, prompt: string | null, promptId: string | null,
): ArchiveItem[] {
  for (let index = rows.length - 1; index >= 0; index--) {
    const item = rows[index];
    if (!promptId && item.kind === "user") break;
    if (item.kind !== "question" || (promptId && promptId !== `question:${item.callId}`)) continue;
    const onCard = !prompt || !!promptId || askedQuestions(item.text).some(({ question }) => sameWithoutSpaces(question, prompt));
    if (onCard && !answers.has(item.occurrenceId)) rows.splice(index, 1);
    break;
  }
  return rows;
}

/** Whether the record ends with a question that has no answer yet. */
export function endsWithOpenQuestion(rows: readonly ArchiveItem[], answers: ReturnType<typeof questionAnswers>): boolean {
  for (let index = rows.length - 1; index >= 0; index--) {
    if (rows[index].kind === "question") return !answers.has(rows[index].occurrenceId);
    // A reply that was stopped there does not wait any more.
    if (rows[index].kind === "user" || rows[index].kind === "boundary") return false;
  }
  return false;
}

export interface QuestionAnswer {
  text: string;
  timestamp: number | null;
}

/** A result closes the question even when it contains no readable answer. */
export function questionAnswers(items: readonly ArchiveItem[]): ReadonlyMap<string, QuestionAnswer | null> {
  const asked = new Map<string, ArchiveItem>();
  const answers = new Map<string, QuestionAnswer | null>();
  for (const item of items) {
    if (item.kind === "question" && item.callId) asked.set(item.callId, item);
    const question = item.kind === "toolResult" && item.callId ? asked.get(item.callId) : undefined;
    if (!question) continue;
    const text = recordedAnswer(question.text, item.text, question.target?.split("\n"));
    answers.set(question.occurrenceId, text ? { text, timestamp: item.timestamp } : null);
  }
  return answers;
}
