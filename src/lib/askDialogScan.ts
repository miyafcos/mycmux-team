import type { AskAnswer, AskOption, AskScreen, AskTab } from "./askQuestionScan";
import { continuesRow, joinWrappedLines, joinWrappedRows } from "./wrappedRows";

// The question dialog of Claude Code 2.1.356 and later. Recorded from the real program in
// tests/fixtures/askDialogScreens.json. Rows can come without their indent and without the empty ones.
//
//   ──────────────────────────────────────────────
//     Ask  Subjects ✔   Digits   Submit                 one question: `Ask · Digits`
//
//     │ A question that takes more than one row has a
//     │ bar in front of each of them, the empty ones too.
//     ❯ 1. First choice                                 several answers: `1. [✔] First choice`
//          What it leads to.
//       2. Type something else                          always last: an answer in the user's own words
//                                                       several answers: a row `Submit` or `Next`
//     ↑/↓ to navigate · enter to select · esc to cancel
//
// While an answer is being written with the vim editor mode on, the hints are
//     -- INSERT -- · ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim
//
// A terminal too low for all of it leaves out some of the choices (`↓ 2. …` at the edge, `+2 more options` under
// them) or the rows at the top (`↑ 5 more lines` over the hints). That is not read: what is left could be taken
// for the whole question.

/** What the last choice says until something has been typed there. */
export const OWN_ANSWER_PROMPT = "Type something else";

const RULE = /^\s*\u2500{4,}\s*$/;
const TITLE = /^\s*Ask(?:\s\u00B7\s+(\S.*)|\s{2,}(\S.*))$/;
/** Plan mode has the path of the plan above the title. */
const PLAN = /^\s*Planning: \S/;
const PLAN_ROWS = 4;
const ALL_TITLES = /(?:^|\s{2,})Submit$/;
const TAB = /^(.+?)(\s\u2714)?$/;
const HINTS = "(?:(?:\\u2191/\\u2193|\\u2190/\\u2192|\\u2190|\\u2192|[a-z]+(?:\\+[a-z]+)?) to [A-Za-z ]+ \\u00B7 )*";
/** In the vim editor mode Esc ends the writing first, so it is not among the hints. */
const FOOTER = new RegExp(`^(?:${HINTS}esc to cancel|-- INSERT -- \\u00B7 ${HINTS}ctrl\\+g to edit in [A-Za-z ]+)$`);
/** How many rows the hints under the choices take in a narrow terminal. */
const FOOTER_ROWS = 4;
const TYPING = /\bctrl\+g to edit in\b/;
/** How much a low terminal leaves out, and the choice at its edge. */
const LEFT_OUT = /^\s*(?:\+\d+ more options?|[\u2191\u2193] \d+ more(?: lines?)?)$/;
const EDGE = /^\s*[\u2191\u2193] \d\. /;
const BAR = /^\s*\u2502\s?/;
const OPTION = /^ {0,4}(\u276F\s+)?(\d)\.\s(?:\[([ \u2714])\]\s)?(.*)$/;
const ACTION = /^\s*(\u276F\s+)?(Submit|Next)$/;
const REVIEW = /^\s*(?:\u276F\s+)?1\.\sSubmit answers$/;
const ANSWER = /^\s*(\S.*?):\s{2,}(\S.*)$/;
const NOT_ANSWERED = "Not answered";
const ANSWERED_MARK = /\s\u2714$/;
/** What the dialog draws for a line break in what a choice says. */
const DRAWN_BREAK = /\s*\uFFFD+\s*/g;
/** Cells beside a text: the margins of the dialog, with the bar, the number and the box in front of it. */
const BESIDE_QUESTION = 6;
const BESIDE_CHOICE = 9;
const BESIDE_CHECKED_CHOICE = 13;
/** Enough of a long answer to know it by. */
const TYPED_TAIL = 40;

const written = (lines: readonly string[]) => lines.map((line) => line.trimEnd()).filter((line) => line !== "");
const packed = (text: string) => text.replace(/\s+/g, "");

export function scanAskDialog(lines: readonly string[]): AskScreen | null {
  const rows = written(lines);
  const end = footerStart(rows);
  if (end === null) return null;
  let start = end - 1;
  while (start > 0 && !RULE.test(rows[start]) && (!TITLE.test(rows[start]) || ruleAbove(rows, start) === null)) start -= 1;
  const rule = start > 0 && TITLE.test(rows[start]) ? ruleAbove(rows, start) : null;
  if (rule === null || rows.slice(start, end).some((row) => LEFT_OUT.test(row) || EDGE.test(row))) return null;
  const columns = rows[rule].trim().length;

  const [, only, bar] = TITLE.exec(rows[start])!;
  let tabs: AskTab[] = [];
  let at = start + 1;
  if (bar) {
    // The bar wraps in a narrow terminal, and always ends with its own Submit.
    let titles = bar;
    while (!ALL_TITLES.test(titles)) {
      if (at >= end) return null;
      titles = `${titles}   ${rows[at].trim()}`;
      at += 1;
    }
    tabs = titles.split(/\s{2,}/).slice(0, -1).map((title) => {
      const [, label, answered] = TAB.exec(title)!;
      return { label, answered: Boolean(answered), active: false };
    });
  }
  const body = rows.slice(at, end);
  const review = body.findIndex((row) => REVIEW.test(row));
  if (review >= 0) {
    const options = readChoices(body.slice(review), columns)?.options;
    if (options?.length !== 2 || options[1].label !== "Cancel" || !oneCursor(options)) return null;
    options[0].role = "submit";
    const answers = readAnswers(body.slice(0, review), columns);
    return { kind: "review", dialog: true, multiSelect: false, tabs, question: "", options, answers };
  }

  const first = body.findIndex((row, index) => index > 0 && OPTION.exec(row)?.[2] === "1");
  const choices = first < 0 ? null : readChoices(body.slice(first), columns);
  if (!choices) return null;
  const { options } = choices;
  const numbered = options.filter((option) => option.index !== null);
  if (numbered.length < 2 || !oneCursor(options)) return null;
  numbered[numbered.length - 1].role = "typeSomething";
  const active = activeTab(tabs, options, choices.answered);
  const header = only ?? tabs[active]?.label;
  return {
    kind: bar ? "tabbed" : "single",
    dialog: true,
    multiSelect: options.some((option) => option.checked !== undefined),
    tabs: tabs.map((tab, index) => ({ ...tab, active: index === active })),
    ...(header === undefined ? {} : { header }),
    question: joinWrappedLines(body.slice(0, first).map((row) => row.replace(BAR, "")), columns - BESIDE_QUESTION),
    options,
  };
}

/**
 * Whether the screen ends with this answer being typed. A long one pushes the question off the screen, and with
 * it all that `scanAskDialog` goes by.
 */
export function endsWithTypedAnswer(lines: readonly string[], answer: string): boolean {
  const rows = written(lines).filter((line) => !LEFT_OUT.test(line));
  const end = footerStart(rows);
  if (end === null || !TYPING.test(rows.slice(end).map((row) => row.trim()).join(" "))) return false;
  const typed = packed(answer);
  let seen = "";
  for (let at = ACTION.test(rows[end - 1]) ? end - 2 : end - 1; at >= 0; at -= 1) {
    const [, cursor, , , start] = OPTION.exec(rows[at]) ?? [];
    if (cursor) return packed(start) + seen === typed;
    const longer = packed(rows[at]) + seen;
    if (!typed.endsWith(longer)) break;
    seen = longer;
  }
  return seen.length >= Math.min(typed.length, TYPED_TAIL);
}

/** Where the rule over a title is; null when the row is not the title of a dialog. */
function ruleAbove(rows: readonly string[], title: number): number | null {
  for (let at = title - 1; at >= 0 && at >= title - 1 - PLAN_ROWS; at -= 1) {
    if (RULE.test(rows[at])) return at === title - 1 || PLAN.test(rows[at + 1]) ? at : null;
  }
  return null;
}

/** Where the hints begin, when they are the last thing on the screen: an older dialog has other rows below it. */
function footerStart(rows: readonly string[]): number | null {
  let found: number | null = null;
  let text = "";
  for (let at = rows.length - 1; at >= Math.max(1, rows.length - FOOTER_ROWS); at -= 1) {
    text = text ? `${rows[at].trim()} ${text}` : rows[at].trim();
    if (FOOTER.test(text)) found = at;
    else if (found !== null) break;
  }
  return found;
}

const CURSOR = /^\s*\u276F/;

/** A dialog always has its cursor on one row. Anything else was read while it was being drawn. */
const oneCursor = (options: readonly AskOption[]) => options.filter((option) => option.current).length === 1;

/** The rows under the question, and whether one of them is marked as the answer given before. */
function readChoices(rows: readonly string[], columns: number): { options: AskOption[]; answered: boolean } | null {
  const options: AskOption[] = [];
  const texts: string[][] = [];
  let doubled = false;
  for (const row of rows) {
    const [, cursor, index, box, label] = OPTION.exec(row) ?? [];
    const action = ACTION.exec(row);
    const last = options[options.length - 1];
    if (last?.index === null) return null;
    // Without its indent, a description that starts with a number looks like the next choice until the real one comes.
    if (Number(index) > 1 && Number(index) === options.length) doubled = true;
    if (index && Number(index) === options.length + 1) {
      if (doubled) return null;
      options.push({
        index: Number(index), label, current: Boolean(cursor), role: "option",
        ...(box === undefined ? {} : { checked: box !== " " }),
      });
      texts.push([label.trim()]);
    } else if (action && last?.checked !== undefined) {
      options.push({ index: null, label: action[2], current: Boolean(action[1]), role: "submit" });
    } else if (last && !CURSOR.test(row)) {
      texts[texts.length - 1].push(row.trim());
    } else return null;
  }
  let answered = false;
  texts.forEach((text, at) => {
    const option = options[at];
    const width = columns - (option.checked === undefined ? BESIDE_CHOICE : BESIDE_CHECKED_CHOICE);
    let labelRows = 1;
    // The last one has no description: every row is what has been typed, with a cell kept for the cursor.
    if (at === texts.length - 1) labelRows = text.length;
    while (labelRows < text.length && continuesRow(text[labelRows - 1], text[labelRows], width)) labelRows += 1;
    const label = joinWrappedRows(text.slice(0, labelRows), at === texts.length - 1 ? width - 1 : width);
    answered = answered || ANSWERED_MARK.test(label);
    option.label = label.replace(ANSWERED_MARK, "");
    if (labelRows < text.length) {
      option.description = joinWrappedRows(text.slice(labelRows), width).replace(DRAWN_BREAK, "\n");
    }
  });
  return { options, answered };
}

function readAnswers(rows: readonly string[], columns: number): AskAnswer[] {
  const answers: AskAnswer[] = [];
  for (const row of rows) {
    const [, label, answer] = ANSWER.exec(row) ?? [];
    const last = answers[answers.length - 1];
    if (label) answers.push({ label, answer: answer === NOT_ANSWERED ? null : answer });
    else if (last?.answer) last.answer = joinWrappedRows([last.answer, row], columns);
  }
  return answers;
}

/**
 * The bar marks the shown question by its colour only. They come one after the other, so it is the first one
 * without an answer; one with boxes counts as answered from its first tick. -1 when it cannot be told.
 */
function activeTab(tabs: readonly AskTab[], options: readonly AskOption[], answered: boolean): number {
  const ticked = options.some((option) => option.checked);
  if (!ticked && !answered) return tabs.findIndex((tab) => !tab.answered);
  const last = tabs.map((tab) => tab.answered).lastIndexOf(true);
  return ticked || last === tabs.findIndex((tab) => tab.answered) ? last : -1;
}
