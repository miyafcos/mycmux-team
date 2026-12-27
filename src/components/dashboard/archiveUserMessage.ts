import type { ArchiveItem } from "../../lib/livebrief";
import type { TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";

// Claude can add two initial newlines and a newline after the closing tag.
// Match only those delimiters; whitespace inside the paste belongs to the user.
const PASTE_START = /(?:^|\r?\n\r?\n)<pasted_content id="([^"<>\s]+)">\r?\n/;
export const PASTE_END = /\r?\n<\/pasted_content id="([^"<>\s]+)">(?:\r?\n)?$/;

// Presentation only. Receipt matching and navigation must keep the original
// markers, paths and paste tags, including the numbering chosen by the agent.
export function visibleUserText(item: Pick<ArchiveItem, "text" | "bodyRef" | "wrappedPaste">, hidden: ReadonlySet<number> = new Set()): string {
  let rest = item.text, prefix = "", index = 0;
  for (;;) {
    const marker = /^\[Image #\d+\](?: |(?=\r?\n)|$)/.exec(rest);
    if (!marker) break;
    if (!hidden.has(index)) prefix += marker[0];
    rest = rest.slice(marker[0].length);
    index++;
  }
  const opening = PASTE_START.exec(rest);
  if (opening) {
    const before = rest.slice(0, opening.index);
    const body = rest.slice(opening.index + opening[0].length);
    if (item.bodyRef) {
      if (item.wrappedPaste) rest = before + body;
    } else {
      const closing = PASTE_END.exec(body);
      if (closing && closing[1] === opening[1]) rest = before + body.slice(0, closing.index);
    }
  }
  return prefix + rest;
}

// A prefix cannot distinguish a long send from a shorter send or a sibling
// with the same opening. Read only contemporaneous candidates, in chunks.
export async function readReceiptText(reader: TranscriptHistoryReader, item: ArchiveItem, signal: AbortSignal): Promise<string | null> {
  let cursor: string | null = null;
  let text = "";
  for (let page = 0; page < 34 && !signal.aborted; page++) {
    const part = await reader.readBody(item, cursor, signal);
    if (part.sourceText || !part.text || signal.aborted) return null;
    text += part.text;
    if (!part.cursor) return text.startsWith(item.text) ? text : null;
    if (part.cursor === cursor || text.length > 1024 * 1024) return null;
    cursor = part.cursor;
  }
  return null;
}
