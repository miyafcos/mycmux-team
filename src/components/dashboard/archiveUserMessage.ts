import type { ArchiveItem } from "../../lib/livebrief";
import type { TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";

// Presentation only. Receipt matching and navigation must keep the original
// markers, paths and paste tags, including the numbering chosen by the agent.
export function visibleUserText(item: Pick<ArchiveItem, "text" | "bodyRef" | "wrappedPaste">, hidden: ReadonlySet<number> = new Set()): string {
  let rest = item.text, prefix = "", index = 0;
  for (;;) {
    const marker = /^\[Image #\d+\](?: |(?=\n)|$)/.exec(rest);
    if (!marker) break;
    if (!hidden.has(index)) prefix += marker[0];
    rest = rest.slice(marker[0].length);
    index++;
  }
  const wrapped = /^(?:\n\n)?<pasted_content id="([^"<>\s]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/.exec(rest);
  if (wrapped && !item.bodyRef) rest = wrapped[2];
  else if (item.bodyRef && item.wrappedPaste) {
    rest = rest.replace(/^(?:\n\n)?<pasted_content id="[^"<>\s]+">\n/, "");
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
