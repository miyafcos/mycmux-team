import { describe, expect, it } from "vitest";
import { visibleUserText } from "../../src/components/dashboard/archiveUserMessage";

describe("user message presentation", () => {
  const wrap = '<pasted_content id="t1">\n本文\n</pasted_content id="t1">';
  it("strips only a complete outer wrapper, independently from available images", () => {
    const item = { text: "[Image #18] [Image #19] " + wrap, bodyRef: null };
    expect(visibleUserText(item, new Set([0, 1]))).toBe("本文");
    expect(visibleUserText(item, new Set([1]))).toBe("[Image #18] 本文");
    expect(visibleUserText(item)).toBe("[Image #18] [Image #19] 本文");
    expect(item.text).toBe("[Image #18] [Image #19] " + wrap);
  });
  it.each([wrap.replace("</pasted_content id=\"t1", "</pasted_content id=\"t2"), "例 " + wrap, wrap + " と書く", wrap.slice(0, 28)])("keeps literal text %s", text => {
    expect(visibleUserText({ text, bodyRef: null })).toBe(text);
  });
  it("recognizes a paste after an image without altering the text or accepting a mismatched id", () => {
    const body = "  one\r\ntwo\r\nthree\r\nfour  ";
    const text = '[Image #7]\r\n\r\n<pasted_content id="p1">\r\n' + body + '\r\n</pasted_content id="p1">\r\n';
    expect(visibleUserText({ text, bodyRef: null }, new Set([0]))).toBe(body);
    const other = text.replace('</pasted_content id="p1">', '</pasted_content id="p2">');
    expect(visibleUserText({ text: other, bodyRef: null })).toBe(other);
  });
  it("preserves a literal marker joined to the next word", () => {
    const item = { text: "[Image #18]本文", bodyRef: null };
    expect(visibleUserText(item, new Set([0]))).toBe(item.text);
  });
  it("requires the backend to have verified a clipped wrapper", () => {
    const item = { text: wrap.split("\n</")[0], bodyRef: "full" };
    expect(visibleUserText(item)).toBe(item.text);
    expect(visibleUserText({ ...item, wrappedPaste: true })).toBe("本文");
  });
});
