// A program wraps a text at the width of its box, and the rows on the screen no longer say whether a space was there.

const WIDE_CHARACTER = /[\u2FF0-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/; // Kana, kanji and full-width forms.
const TWO_CELLS = /[\u2FF0-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Emoji_Presentation}/u;
/** A longer run of letters is an address, which is cut at the edge instead of being moved to the next row. */
const LONGEST_WORD = 20;
const ADDRESS_AT_END = new RegExp(`[!-~]{${LONGEST_WORD + 1}}$`);

function cells(text: string): number {
  let total = 0;
  for (const character of text) total += TWO_CELLS.test(character) ? 2 : 1;
  return total;
}

function hadRoom(row: string, next: string, columns: number): boolean {
  const [first] = next;
  return cells(row) + cells(first) <= columns;
}

/** Whether `next` is the rest of `row` rather than a text of its own, going by the room that was left. */
export function continuesRow(row: string, next: string, columns: number): boolean {
  const word = /^[!-~]+/.exec(next)?.[0] ?? "";
  return !hadRoom(row, next, columns)
    || word.length > 0 && word.length <= LONGEST_WORD && cells(row) + 1 + word.length > columns;
}

/**
 * One text from the rows it was wrapped into. A row that still had room for the next character was broken at
 * a space. A full one was too when the next is not Japanese, which breaks between any two characters.
 */
export function joinWrappedRows(rows: readonly string[], columns: number): string {
  const trimmed = rows.map((row) => row.trim());
  return trimmed.reduce((text, row, index) => {
    const spaced = hadRoom(trimmed[index - 1], row, columns)
      || !WIDE_CHARACTER.test(text.slice(-1)) && !WIDE_CHARACTER.test(row[0]) && !ADDRESS_AT_END.test(text);
    return spaced ? `${text} ${row}` : text + row;
  });
}

/**
 * A text of several lines. Its author ended the ones that still had room for the next word, and the empty ones.
 * Two that a long word would have separated anyway stay joined: nothing on the screen tells them from one.
 */
export function joinWrappedLines(rows: readonly string[], columns: number): string {
  const lines: string[][] = [];
  let previous = "";
  for (const row of rows.map((text) => text.trim())) {
    const word = row.split(/\s/, 1)[0];
    if (!previous || !row || cells(previous) + 1 + cells(word) <= columns) lines.push([row]);
    else lines[lines.length - 1].push(row);
    previous = row;
  }
  return lines.map((line) => joinWrappedRows(line, columns)).join("\n");
}

/** Compares a text on the screen with the one in the record: a wrapped text can have lost the space at its break. */
export function sameWithoutSpaces(left: string, right: string): boolean {
  return left.replace(/\s+/g, "") === right.replace(/\s+/g, "");
}
