// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownView } from "../../src/components/dashboard/MarkdownView";
import { parseMarkdown } from "../../src/components/dashboard/markdownModel";
import type { TrialItem } from "../../src/lib/agentWireConversation";
import { TrialShineContext } from "../../src/lib/trialShine";

// C3f1 stage review, round 2 (C3D/C3f1-stage-r2-fix-plan.md, screen group): F1A2-07 (a row fades from the block
// after the ones it had when it came by a snapshot), F1B2-02 (only a row that shines follows the cover of the
// view) and F1B2-03 (a numbered list keeps its first number and its gutter follows the widest number).
const labels = vi.hoisted(() => ({ calls: 0 }));
vi.mock(import("../../src/lib/trialWorkLog"), async original => {
  const actual = await original();
  return { ...actual, trialToolLabel: (item: Parameters<typeof actual.trialToolLabel>[0]) => { labels.calls += 1; return actual.trialToolLabel(item); } };
});
const { TrialTranscript } = await import("../../src/components/dashboard/TrialTranscript");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  labels.calls = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

type Props = Partial<Parameters<typeof TrialTranscript>[0]>;
const show = (props: Props & { items: readonly TrialItem[] }) =>
  act(() => root.render(<TrialTranscript omitted={false} history={[]} {...props} />));

let counter = 0;
beforeEach(() => { counter = 0; });
function at(turn: string | null, item: string, fields: Partial<TrialItem> = {}): TrialItem {
  counter += 1;
  return { id: JSON.stringify([turn, item]), position: String(counter), sequence: String(counter), role: "detail",
    title: "", text: "", details: [], complete: true, truncated: false, ...fields };
}
const answering = (text: string, fields: Partial<TrialItem> = {}) => at("t1", "m", { role: "assistant", text, complete: false, ...fields });
const marked = () => host.querySelector("article[data-trial-role='assistant'] [data-trial-markdown]")!.hasAttribute("data-streaming");

// ---------------------------------------------------------------- F1A2-07

const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
const saved = [{ start: "0", text: line("response_item", { type: "message", role: "user", content: [{ type: "output_text", text: "保存された依頼" }] }) }];

it("F1A2-07 does not fade a message that a resync brought, however it came after saved history was shown", () => {
  const props = { activeTurnId: "t1", turning: true };
  show({ items: [], history: saved, ...props });
  // The store gave the row the two blocks it had when the snapshot brought it.
  show({ items: [answering("一つ目\n\n二つ目", { restoredBlocks: 2 })], history: saved, ...props });
  expect(marked()).toBe(false);
  expect(host.querySelectorAll("article[data-trial-role='assistant'] [data-trial-markdown] > *")).toHaveLength(2);
  // A block added after that fades.
  show({ items: [answering("一つ目\n\n二つ目\n\n三つ目", { restoredBlocks: 2 })], history: saved, ...props });
  expect(marked()).toBe(true);
});

it("F1A2-07 fades the first block of a live message that comes as the first row after an empty list", () => {
  const props = { activeTurnId: "t1", turning: true };
  show({ items: [], ...props });
  show({ items: [answering("始まった応答")], ...props });
  expect(marked()).toBe(true);
});

// ---------------------------------------------------------------- F1B2-02

it("F1B2-02 draws again only the row that shines when the cover of the view changes", () => {
  const rows = [at(null, "a", { title: "コマンド" }), at(null, "b", { title: "コマンド" }), at(null, "c", { title: "コマンド" }),
    at("t1", "run", { title: "コマンド", complete: false,
      tool: { kind: "command", command: "npm test", exitCode: null, status: "inProgress", paths: [] } })];
  const view = (shown: boolean) => <TrialShineContext.Provider value={shown}>
    <TrialTranscript items={rows} omitted={false} history={[]} activeTurnId="t1" turning />
  </TrialShineContext.Provider>;
  act(() => root.render(view(true)));
  // Each unidentified tool keeps a separate record. Only T1 can shine, and only when visible.
  const records = Array.from(host.querySelectorAll<HTMLElement>("[data-trial-fold^='turn:']"));
  expect(records).toHaveLength(4);
  expect(new Set(records.map(row => row.dataset.trialFold)).size).toBe(4);
  const work = host.querySelector<HTMLElement>("[data-trial-fold='turn:t1']")!;
  const line = work.querySelector<HTMLButtonElement>(":scope > button.trial-fold__line")!;
  expect(line.getAttribute("aria-expanded")).toBe("false");
  const shines = () => work.querySelectorAll(".trial-fold__rows .trial-live-shine");
  expect(shines()).toHaveLength(0);
  labels.calls = 0;
  act(() => root.render(view(false)));
  expect(labels.calls).toBe(0);
  act(() => root.render(view(true)));
  act(() => line.click());
  expect(line.getAttribute("aria-expanded")).toBe("true");
  expect(shines()).toHaveLength(1);
  labels.calls = 0;
  act(() => root.render(view(false)));
  // The three rows that do not shine are not drawn again; the one that shines is, to pause.
  expect(labels.calls).toBe(1);
  expect(host.querySelectorAll("article")).toHaveLength(4);
  expect(shines()).toHaveLength(1);
});

// ---------------------------------------------------------------- F1B2-03

it("F1B2-03 keeps the number a list starts at, and says nothing about it for a list that starts at 1 or is not numbered", () => {
  const first = (text: string) => parseMarkdown(text)[0] as { type: string; ordered: boolean; start?: number };
  expect(first("100. 甲\n101. 乙")).toMatchObject({ type: "list", ordered: true, start: 100 });
  expect(first("0. 零")).toMatchObject({ ordered: true, start: 0 });
  expect("start" in first("1. 甲\n2. 乙")).toBe(false);
  expect("start" in first("- 点\n- 点2")).toBe(false);
  expect("start" in first("99999999999999999999. 大")).toBe(false);
  const nested = parseMarkdown("1. 一\n   7. 入れ子\n2. 二")[0] as { items: { children: { start?: number }[] }[] };
  expect(nested.items[0]!.children[0]!.start).toBe(7);
});

// What the dashboard's own MarkdownView drew before this change: it passes no mark, so nothing may differ.
const OFF: Record<string, [string, string]> = {
  plain: ["段落です。\n\n1. 甲\n2. 乙\n\n- 点\n- 点2",
    '<div class="cmux-dashboard-markdown"><p class="cmux-dashboard-markdown-paragraph">段落です。</p><ol class="cmux-dashboard-markdown-list"><li>甲</li><li>乙</li></ol><ul class="cmux-dashboard-markdown-list"><li>点</li><li>点2</li></ul></div>'],
  high: ["100. 甲\n101. 乙",
    '<div class="cmux-dashboard-markdown"><ol class="cmux-dashboard-markdown-list"><li>甲</li><li>乙</li></ol></div>'],
  nested: ["1. 一\n   1. 入れ子\n      - 点\n2. 二\n\n- [ ] 未\n- [x] 済",
    '<div class="cmux-dashboard-markdown"><ol class="cmux-dashboard-markdown-list"><li>一<ol class="cmux-dashboard-markdown-list"><li>入れ子<ul class="cmux-dashboard-markdown-list"><li>点</li></ul></li></ol></li><li>二</li></ol><ul class="cmux-dashboard-markdown-list is-checklist"><li class="cmux-dashboard-markdown-checkitem"><span class="cmux-dashboard-markdown-check " role="img" aria-label="未完了"></span>未</li><li class="cmux-dashboard-markdown-checkitem"><span class="cmux-dashboard-markdown-check is-checked" role="img" aria-label="完了">✓</span>済</li></ul></div>'],
  table: ["| 列 | 値 |\n| --- | --- |\n| あ | 1 |\n\n> 引用\n\n```ts\nconst a = 1;\n```\n\n---\n\n# 見出し",
    '<div class="cmux-dashboard-markdown"><div class="cmux-dashboard-markdown-table-scroll" tabindex="0" aria-label="表"><table class="cmux-dashboard-markdown-table"><thead><tr><th scope="col" data-align="left">列</th><th scope="col" data-align="left" data-numeric="true">値</th></tr></thead><tbody><tr><td data-align="left">あ</td><td data-align="left" data-numeric="true">1</td></tr></tbody></table></div><blockquote class="cmux-dashboard-markdown-quote">引用</blockquote><pre class="cmux-dashboard-markdown-code"><code>const a = 1;</code></pre><hr class="cmux-dashboard-markdown-rule"/><h1>見出し</h1></div>'],
};

it("F1B2-03 draws the dashboard's own Markdown exactly as before (off-same: the mark is not passed)", () => {
  for (const [name, [text, html]] of Object.entries(OFF)) expect(renderToStaticMarkup(<MarkdownView text={text} />), name).toBe(html);
});

const olOf = (text: string) => {
  const html = renderToStaticMarkup(<TrialTranscript items={[at("t1", "m", { role: "assistant", text })]} omitted={false} history={[]} />);
  return Array.from(html.matchAll(/<ol[^>]*>/g), match => match[0]);
};

it("F1B2-03 draws 100 and 101 in the conversation view with the digits of the widest number", () => {
  expect(olOf("100. 甲\n101. 乙")).toEqual(['<ol class="cmux-dashboard-markdown-list" start="100" style="--trial-ol-digits:3">']);
  // A list that starts at 1 has no start, and its digits come from how many items it has.
  expect(olOf("1. 甲\n2. 乙")).toEqual(['<ol class="cmux-dashboard-markdown-list" style="--trial-ol-digits:1">']);
  const long = Array.from({ length: 10_001 }, (_, index) => `${index + 1}. 項目`).join("\n");
  expect(olOf(long)).toEqual(['<ol class="cmux-dashboard-markdown-list" style="--trial-ol-digits:5">']);
  // The widest number is the last one, not the first: 9998 .. 10002.
  expect(olOf("9998. a\n9999. b\n10000. c\n10001. d\n10002. e")[0]).toContain("--trial-ol-digits:5");
  expect(olOf("1. 一\n   98. 入れ子\n   99. 入れ子\n   100. 入れ子\n2. 二")).toEqual([
    '<ol class="cmux-dashboard-markdown-list" style="--trial-ol-digits:1">',
    '<ol class="cmux-dashboard-markdown-list" start="98" style="--trial-ol-digits:3">',
  ]);
});
