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
  it.each(["\n", "\r\n"])("joins the prefix to a verified trailing Claude paste with %j line breaks", nl => {
    const prefix = "先に入力した文。";
    const body = "  途中" + nl + "最後  ";
    const open = nl + nl + '<pasted_content id="8b25">' + nl;
    const end = nl + '</pasted_content id="8b25">' + nl;
    const text = prefix + open + body + end;
    expect(visibleUserText({ text, bodyRef: null })).toBe(prefix + body);
    const preview = { text: prefix + open + body, bodyRef: "full" };
    expect(visibleUserText(preview)).toBe(preview.text);
    expect(visibleUserText({ ...preview, wrappedPaste: true })).toBe(prefix + body);
    for (const literal of [text.replace("8b25", "8b26"), prefix + open.trimStart() + body + end,
      prefix + nl + open.trimStart() + body + end, text + "と書く"]) {
      expect(visibleUserText({ text: literal, bodyRef: null })).toBe(literal);
    }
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
