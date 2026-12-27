import { expandCodexTabs, normalizeComposerText } from "./composerSend";

// Only consecutive absolute image paths at the end of the paste are attachments.
export const IMAGE_PATH_LINE = /^(?:[a-z]:[\\/]|\\\\[^\\/\r\n]+[\\/][^\\/\r\n]+[\\/]|\/)[^\r\n]*\.(?:png|jpe?g|gif|webp)$/i;

export function matchComposerMessage(
  draft: string, recorded: string, source: "draft" | "submitted" = "draft",
): "exact" | "rewritten" | null {
  const sent = normalizeComposerText(draft);
  const observed = recorded.replace(/\r\n?/g, "\n").trim();
  if (sent.trim() === observed || draft.replace(/\r\n?/g, "\n").trim() === observed) return "exact";
  // Dashboard drafts precede tab expansion. An editor check already has the bytes we wrote.
  const expandTabs = source === "draft" && draft.includes("\t");
  const table = expandTabs ? normalizeComposerText(draft, true) : sent;
  if (expandTabs && expandCodexTabs(table).trim() === observed) return "rewritten";
  const lines = sent.split("\n");
  let end = lines.length;
  while (end && IMAGE_PATH_LINE.test(lines[end - 1])) end--;
  const expected = lines.slice(0, end).join("\n").trim();
  // Codex inserts each attachment at the caret, after the caption.
  if (end < lines.length && observed.endsWith("]")) {
    let rest = observed;
    const ids = new Set<string>();
    for (let i = end; i < lines.length; i++) {
      const marker = /\[Image #(\d+)\]$/.exec(rest);
      if (!marker || ids.has(marker[1])) break;
      ids.add(marker[1]);
      rest = rest.slice(0, marker.index).trimEnd();
    }
    if (ids.size === lines.length - end && (rest === expected
      || (expandTabs && rest === expandCodexTabs(table.split("\n").slice(0, end).join("\n")).trim()))) return "rewritten";
  }
  if (!observed.startsWith("[Image #") && !observed.startsWith("<pasted_content ")) return null;
  // Compare counts, not image numbers. Numbering spans multiple messages.
  let body = observed;
  let count = 0;
  while (body.startsWith("[Image #")) {
    const marker = /^\[Image #\d+\](?: |(?=\n)|$)/.exec(body);
    if (!marker) break;
    body = body.slice(marker[0].length);
    count++;
  }
  if (count !== lines.length - end) return null;
  if (count && body.trim() === expected) return "rewritten";
  const pasted = /^(?:\n\n)?<pasted_content id="([^"<>\s]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/.exec(body);
  return pasted && pasted[2].trim() === expected ? "rewritten" : null;
}

// A structured Codex message can carry the images separately from its caption.
export function matchCodexImageMessage(draft: string, recorded: string, count: number): "rewritten" | null {
  const lines = normalizeComposerText(draft, true).split("\n");
  const end = lines.length - count;
  if (!Number.isInteger(count) || count < 1 || end < 0 || !lines.slice(end).every(line => IMAGE_PATH_LINE.test(line))) return null;
  const caption = lines.slice(0, end).join("\n").trim();
  const observed = recorded.replace(/\r\n?/g, "\n").trim();
  if (observed === caption || (caption.includes("\t") && matchComposerMessage(caption, observed))) return "rewritten";
  // Do not count a path in the caption as another attachment.
  if (!observed.endsWith("]") || (end > 0 && IMAGE_PATH_LINE.test(lines[end - 1]))) return null;
  return matchComposerMessage(draft, recorded) === "rewritten" ? "rewritten" : null;
}
