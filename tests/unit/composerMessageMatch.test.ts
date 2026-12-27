import { beforeEach, describe, expect, it } from "vitest";
import { matchComposerMessage } from "../../src/lib/composerMessageMatch";
import { useComposerStore } from "../../src/stores/composerStore";

const session = "echo";
const store = useComposerStore.getState;
const add = (text: string) => store().addDashboardOptimisticMessage(session, text);
const remaining = () => store().dashboardOptimisticMessagesBySession[session]?.map(item => item.id) ?? [];
const echo = (text: string, occurrenceId = "first", occurredAt = Date.now()) =>
  store().collapseDashboardOptimisticMessages(session, [{ text, occurrenceId, occurredAt }]);

beforeEach(() => {
  useComposerStore.setState({ dashboardOptimisticMessagesBySession: {}, dashboardEchoesBySession: {} });
});

describe("composer transcript matches", () => {
  const win = "C:\\Album\\test image.PNG";
  const unc = "\\\\host\\share\\photo.jpeg";
  const jpg = "/var/tmp/foo.jpg";
  const webp = "D:/test/sample.webp";
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `${i + 1} 行目`).join("\n");
  const wrap = (body: string, closingId = "023e") =>
    `\n\n<pasted_content id="023e">\n${body}\n</pasted_content id="${closingId}">\n`;
  const long = "文".repeat(900);
  it.each([
    ["one Windows image", "本文\n" + win, "[Image #1] 本文"],
    ["four paths and a noninitial number", ["本文", win, jpg, unc, webp].join("\n"), "[Image #5] [Image #6] [Image #7] [Image #8] 本文"],
    ["image only", unc, "[Image #9]"],
    ["two lines with GIF", lines(2) + "\n/home/a.gif", "[Image #10] " + lines(2)],
    ["twelve lines with image", lines(12) + "\n" + webp, "[Image #11] " + wrap(lines(12))],
    ["unreadable image keeps path", "本文\n" + jpg, "本文\n" + jpg],
    ["Codex suffix", "本文\n" + win, "本文[Image #12]"],
    ["Codex three attachments", [lines(2), win, jpg, unc].join("\n"), lines(2) + "\n[Image #1] [Image #2][Image #3]"],
    ["Codex images only", [win, jpg].join("\n"), "[Image #1][Image #2]"],
    ...[1, 2, 3].map(n => [`plain ${n} lines`, lines(n), lines(n)]),
    ...[4, 6, 12].map(n => [`pasted ${n} lines`, lines(n), wrap(lines(n))]),
    ["pasted 900 characters", long, wrap(long)],
    ["full-width spaces around text with an image", "　本文　\n" + win, "[Image #1] 　本文　"],
    ["full-width spaces around a long paste", "　" + lines(4) + "　", wrap("　" + lines(4) + "　")],
    ["no space between the last marker and a long paste", [lines(4), win, jpg].join("\n"), "[Image #3] [Image #4]" + wrap(lines(4))],
    ["literal tags preserved", "<code> text </code>", "<code> text </code>"],
    ["literal marker as text", "[Image #7] 本文", "[Image #7] 本文"],
  ])("%s", (_, sent, recorded) => {
    add(sent);
    echo(recorded);
    expect(remaining()).toEqual([]);
  });

  it.each([
    ["missing Codex marker", ["本文", win, jpg].join("\n"), "本文 [Image #4]"],
    ["repeated Codex marker", ["本文", win, jpg].join("\n"), "本文 [Image #4] [Image #4]"],
    ["extra Codex marker", "本文\n" + win, "本文 [Image #4] [Image #5]"],
    ["text after Codex marker", "本文\n" + win, "本文 [Image #4] 余分"],
    ["different Codex body", "本文\n" + win, "本文2 [Image #4]"],
    ["missing image", ["本文", win, jpg].join("\n"), "[Image #4] 本文"],
    ["extra image", "本文\n" + win, "[Image #4] [Image #5] 本文"],
    ["no path", "本文", "[Image #1] 本文"],
    ["no marker", "本文\n" + win, "本文"],
    ["relative path", "本文\nimages/a.png", "[Image #1] 本文"],
    ["drive relative path", "本文\nC:a.jpg", "[Image #1] 本文"],
    ["unsupported extension", "本文\n/image.bmp", "[Image #1] 本文"],
    ["path in middle", "本文\n" + jpg + "\n後", "[Image #1] 本文\n後"],
    ["non-numeric image", win, "[Image #x]"],
    ["wrong wrapper id", lines(4), wrap(lines(4), "abc")],
    ["extra text before wrapper", lines(4), "before" + wrap(lines(4))],
    ["extra text after wrapper", lines(4), wrap(lines(4)) + "after"],
    ["different tag", "本文", wrap("本文").replaceAll("pasted_content", "other")],
    ["preserve case", "Hello\n" + win, "[Image #1] hello"],
    ["preserve inner spaces", "one  two", wrap("one two")],
    ["preserve blank lines", "one\n\ntwo", wrap("one\ntwo")],
  ])("%s", (_, sent, recorded) => {
    const id = add(sent);
    echo(recorded);
    expect(remaining()).toEqual([id]);
  });

  it.each([1, 3])("collapses only the matching Codex caption with %i structured images", count => {
    const paths = [win, jpg, unc].slice(0, count);
    const text = ["look here", ...paths].join("\n");
    const plain = add("look here");
    const other = add(["look here", ...paths, webp].join("\n"));
    const different = add(["look there", ...paths].join("\n"));
    add(text);
    const recorded = { text: "look here", occurredAt: Date.now(), occurrenceId: "image", codexImageCount: count };
    store().collapseDashboardOptimisticMessages(session, [recorded]);
    expect(remaining()).toEqual([plain, other, different]);
    const next = add(text);
    store().collapseDashboardOptimisticMessages(session, [recorded]);
    expect(remaining()).toEqual([plain, other, different, next]);
  });

  it("does not let trailing markers override a different recorded image count", () => {
    const id = add(["look", win, jpg].join("\n"));
    const record = { text: "look[Image #2][Image #3]", occurredAt: Date.now(), occurrenceId: "images" };
    store().collapseDashboardOptimisticMessages(session, [{ ...record, codexImageCount: 1 }]);
    expect(remaining()).toEqual([id]);
    store().collapseDashboardOptimisticMessages(session, [{ ...record, codexImageCount: 2 }]);
    expect(remaining()).toEqual([]);
  });

  it("compares the sent draft after composer line-end cleanup", () => {
    add("a  \r\nb\t\r\nC:\\sample.jpg");
    echo("[Image #12] a\nb");
    expect(remaining()).toEqual([]);
    add("a \nb\t\n");
    echo("a\nb", "second");
    expect(remaining()).toEqual([]);
  });

  it.each([true, false])("removes only the matching send, image first = %s", imageFirst => {
    const plain = add("task");
    const image = add("task\n/tmp/sample.png");
    const withImage = "[Image #12] task";
    echo(imageFirst ? withImage : "task");
    expect(remaining()).toEqual([imageFirst ? plain : image]);
    echo(imageFirst ? "task" : withImage, "other");
    expect(remaining()).toEqual([]);
  });

  it("replaces a dashboard table once, preferring an exact send over a tab expansion", () => {
    const table = "item\tvalue\na\t1\nb\t2\nc\t3\nd\t4";
    const expanded = table.replace(/\t/g, "    ");
    const first = add(table);
    add(expanded);
    echo(expanded);
    expect(remaining()).toEqual([first]);
    echo(expanded);
    echo(table.replace(/\t/g, "   "), "wrong width");
    expect(remaining()).toEqual([first]);
    echo(expanded, "next");
    expect(remaining()).toEqual([]);
  });

  it("matches an empty final column once, with exactly four spaces per tab", () => {
    const table = "item\tvalue\na\t1\nb\t\nc\t3\nd\t4";
    const expanded = table.replace(/\t/g, "    ");
    const pending = add(table);
    echo(expanded.replace("b    ", "b   "), "short");
    expect(remaining()).toEqual([pending]);
    echo(expanded, "full");
    expect(remaining()).toEqual([]);
    expect(matchComposerMessage(expanded, expanded, "submitted")).toBe("exact");
  });

  it("does not relax the editor check for an already submitted tab", () => {
    expect(matchComposerMessage("a\tb", "a    b", "submitted")).toBeNull();
    expect(matchComposerMessage("a\tb", "a\tb", "submitted")).toBe("exact");
  });

  it("matches a Codex caption with expanded tabs and an image", () => {
    add("left\tright\n" + win);
    echo("left    right[Image #4]");
    expect(remaining()).toEqual([]);
  });

  it("prefers a literal full message over an earlier possible rewrite", () => {
    const earlier = add("task\n/tmp/sample.png");
    add("[Image #2] task");
    echo("[Image #2] task");
    expect(remaining()).toEqual([earlier]);
  });

  it("does not reuse evidence, accept older records or remove failed sends", () => {
    const text = "task\n/tmp/sample.png";
    const first = add(text), second = add(text), failed = add(text);
    store().setDashboardOptimisticMessageState(session, failed, "failed");
    echo("[Image #2] task", "old", store().dashboardOptimisticMessagesBySession[session][0].createdAt - 1);
    expect(remaining()).toEqual([first, second, failed]);
    echo("[Image #3] task");
    echo("[Image #3] task");
    expect(remaining()).toEqual([second, failed]);
    echo("[Image #4] task", "next");
    echo("[Image #5] task", "unrelated");
    expect(remaining()).toEqual([failed]);
  });
});
