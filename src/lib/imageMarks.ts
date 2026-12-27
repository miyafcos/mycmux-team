const SOURCE_LINE = /^[ \t]*(?:(?:user|assistant)[ \t]*:[ \t]*)?\[Image: source: [^\r\n]*(?:\r?\n|$)/gim;
const MARK = /\[Image #\d+\][ \t]*/g;

/**
 * The words a person typed with a picture, for a conversation's title. The CLI puts "[Image #1]" in front of them and
 * records one more turn that only names the file. A turn without words keeps its mark, so the title is never empty.
 */
export function withoutImageMarks(raw: string): string {
  const named = raw.replace(SOURCE_LINE, "").trimEnd();
  const words = named.replace(MARK, "");
  return /[^\s]/.test(words.replace(/^\s*(?:user|assistant)[ \t]*:/i, "")) ? words : named || raw;
}
