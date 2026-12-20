import { normalizeComposerText } from "./composerSend";

// Only consecutive absolute image paths at the end of the paste are attachments.
export const IMAGE_PATH_LINE = /^(?:[a-z]:[\\/]|\\\\[^\\/\r\n]+[\\/][^\\/\r\n]+[\\/]|\/)[^\r\n]*\.(?:png|jpe?g|gif|webp)$/i;

export function matchComposerMessage(draft: string, recorded: string): "exact" | "rewritten" | null {
  const sent = normalizeComposerText(draft);
  const observed = recorded.replace(/\r\n?/g, "\n").trim();
  if (sent.trim() === observed) return "exact";
  if (!observed.startsWith("[Image #") && !observed.startsWith("<pasted_content ")) return null;

  const lines = sent.split("\n");
  let end = lines.length;
  while (end && IMAGE_PATH_LINE.test(lines[end - 1])) end--;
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
  // The full-width spaces people leave around a message are trimmed in the record.
  const expected = lines.slice(0, end).join("\n").trim();
  if (count && body.trim() === expected) return "rewritten";
  const pasted = /^(?:\n\n)?<pasted_content id="([^"<>\s]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/.exec(body);
  return pasted && pasted[2].trim() === expected ? "rewritten" : null;
}
