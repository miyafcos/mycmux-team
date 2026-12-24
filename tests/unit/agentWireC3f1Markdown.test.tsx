// @vitest-environment jsdom

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MdBlock } from "../../src/components/dashboard/markdownModel";

// C3f1 step 3 (DESIGN-C3 §8.1): the conversation view parses the message with the dashboard's own
// parser and draws again only the blocks whose content changed; a block that appears fades in.
const drawn = vi.hoisted(() => [] as string[]);
vi.mock(import("../../src/components/dashboard/MarkdownView"), async original => {
  const actual = await original();
  return {
    ...actual,
    MarkdownBlock: (props: Parameters<typeof actual.MarkdownBlock>[0]) => {
      drawn.push(JSON.stringify(props.block));
      return actual.MarkdownBlock(props);
    },
  };
});
const { TrialMarkdown } = await import("../../src/components/dashboard/TrialMarkdown");
const { MarkdownView } = await vi.importActual<typeof import("../../src/components/dashboard/MarkdownView")>(
  "../../src/components/dashboard/MarkdownView");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  drawn.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(text: string) {
  act(() => root.render(<TrialMarkdown text={text} />));
}

function drawnTypes() {
  return drawn.map(block => (JSON.parse(block) as MdBlock).type);
}

it("C3f1 step 3 draws again only the block that grew", () => {
  show("one\n\ntwo");
  expect(drawnTypes()).toEqual(["paragraph", "paragraph"]);
  drawn.length = 0;
  show("one\n\ntwo, longer");
  expect(drawn).toHaveLength(1);
  expect(drawn[0]).toContain("two, longer");
});

it("C3f1 step 3 draws a new block alone", () => {
  show("one\n\ntwo");
  drawn.length = 0;
  show("one\n\ntwo\n\n- three");
  expect(drawnTypes()).toEqual(["list"]);
  expect(host.querySelectorAll("[data-trial-markdown] > *")).toHaveLength(3);
});

it("C3f1 step 3 keeps a closed code block while the text after it grows", () => {
  show("```ts\nconst sample = 1;\n```\n\nafter");
  drawn.length = 0;
  show("```ts\nconst sample = 1;\n```\n\nafter, longer");
  expect(drawnTypes()).toEqual(["paragraph"]);
});

it("C3f1 step 3 draws the same markup as the dashboard's MarkdownView", () => {
  const sample = [
    "# 見出し", "", "本文の **太字** と `code` と [link](https://example.test/)", "",
    "- 一つ目", "  - 入れ子", "- [x] 済み", "", "1. 順番", "", "> 引用", "", "---", "",
    "| 列 | 数 |", "| :-- | --: |", "| サンプル企画 | 3 |", "", "```", "fenced", "```",
  ].join("\n");
  const inner = (html: string) => html.replace(/^<div[^>]*>/, "").replace(/<\/div>$/, "");
  const trial = renderToStaticMarkup(<TrialMarkdown text={sample} />);
  expect(trial.startsWith('<div class="cmux-dashboard-markdown" data-trial-markdown="">')).toBe(true);
  // Changed in C3f1 stage review, round 2 (F1B2-03): the conversation view's numbered list also says the digits of its
  // widest number (style="--trial-ol-digits:N", and start when it does not begin at 1); nothing else differs. Changed in
  // round 3 (F1A3-24): that mark is taken off the numbered lists only, and what is left is compared whole.
  expect(olDigits(trial)).toEqual(["1"]);
  expect(withoutOlDigits(inner(trial))).toBe(inner(renderToStaticMarkup(<MarkdownView text={sample} />)));
});

// F1A3-24 and F1B3-07: the digits mark is on every numbered list and on nothing else, for lists of the real component.
const olDigits = (html: string) => Array.from(html.matchAll(/<ol\b[^>]*>/g), match => /--trial-ol-digits:(\d+)/.exec(match[0])?.[1] ?? "none");
const withoutOlDigits = (html: string) => html.replace(/(<ol\b[^>]*?) style="--trial-ol-digits:\d+"/g, "$1").replace(/(<ol\b[^>]*?) start="\d+"/g, "$1");

it("F1A3-24 says the digits on each numbered list only, and the rest of the markup is the dashboard's", () => {
  const items = (from: number, count: number) => Array.from({ length: count }, (_, index) => `${from + index}. 項目`).join("\n");
  const cases: [string, string[]][] = [
    [items(1, 12), ["2"]], [items(1, 9), ["1"]], [items(1, 10), ["2"]], [items(99, 3), ["3"]], [items(5, 3), ["1"]],
    [`${items(1, 12)}\n\n段落\n\n- 点\n- 点2\n\n- [ ] 未\n\n> 引用`, ["2"]],
    ["1. 一\n   98. 入れ子\n   99. 入れ子\n   100. 入れ子\n2. 二", ["1", "3"]],
  ];
  for (const [text, digits] of cases) {
    const trial = renderToStaticMarkup(<TrialMarkdown text={text} />);
    expect(olDigits(trial), text).toEqual(digits);
    // Nothing but a numbered list carries the mark, and nothing else of the page differs from the dashboard's.
    expect(Array.from(trial.matchAll(/<(?!ol\b)[a-z0-9]+\b[^>]*--trial-ol-digits[^>]*>/g)), text).toEqual([]);
    expect(withoutOlDigits(trial), text)
      .toBe(renderToStaticMarkup(<MarkdownView text={text} />).replace(/^<div class="cmux-dashboard-markdown">/, '<div class="cmux-dashboard-markdown" data-trial-markdown="">'));
  }
});

// Changed after the step 3 commit (44a716625): the first form of this test checked the scope of the start
// rule (the conversation view only) and the stop under reduced motion. The 180ms in the product's CSS of
// that time was not compared by it. T3's fade is 600ms and only while the message streams
// (index.css:2250-2265), so opening a finished conversation does not fade every block; the test now
// checks T3's form. It reads the spelling of the rule; the next test (C3f1 stage review F1B-17) reads
// the rules that reach the elements.
it("C3f1 step 3 fades a new block in only while its message streams, only in the conversation view", () => {
  const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8");
  const gated = "[data-trial-conversation] [data-trial-markdown][data-streaming] > *";
  const motion = css.match(/@media \(prefers-reduced-motion: no-preference\)\s*\{([^{}]*\{[^{}]*\}|\s*@starting-style\s*\{[^{}]*\{[^{}]*\}\s*\})*\s*\}/g) ?? [];
  const fade = motion.filter(block => block.includes("@starting-style"));
  expect(fade).toHaveLength(1);
  expect(fade[0]).toContain(gated + " {\n    transition: opacity 600ms ease-out;".replace(/\n/g, css.includes("\r\n") ? "\r\n" : "\n"));
  expect(fade[0]).toMatch(/@starting-style\s*\{\s*\[data-trial-conversation\] \[data-trial-markdown\]\[data-streaming\] > \* \{ opacity: 0; \}/);
  expect(css.split("@starting-style")).toHaveLength(2);
  // Changed in step 6: this line said no rule outside the fade names data-trial-markdown; step 6 adds
  // T3's Markdown values under it. What it guards is that no other rule fades a Markdown block.
  const outside = css.replace(fade[0]!, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const [, selector, body] of outside.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selector!.includes("data-trial-markdown")) expect(body, selector).not.toMatch(/transition|opacity|animation/);
  }
  const streaming = renderToStaticMarkup(<TrialMarkdown text="one" streaming />);
  expect(streaming).toContain('data-streaming=""');
  expect(renderToStaticMarkup(<TrialMarkdown text="one" />)).not.toContain("data-streaming");
});

// Changed in C3f1 stage review F1A-09: the mark goes only to a message answering in the turn in progress, and
// not to a message that was already on the screen when the view opened, so the second message is added after
// the first drawing and the rows carry their turn.
it("C3f1 step 3 marks only a message still streaming", async () => {
  const { TrialTranscript } = await import("../../src/components/dashboard/TrialTranscript");
  const row = (id: string, complete: boolean) => ({
    id: JSON.stringify(["t1", id]), position: id, sequence: id, role: "assistant" as const, title: "", text: "本文 " + id, details: [], complete, truncated: false,
  });
  act(() => root.render(<TrialTranscript items={[row("1", true)]} omitted={false} history={[]} activeTurnId="t1" turning />));
  act(() => root.render(<TrialTranscript items={[row("1", true), row("2", false)]} omitted={false} history={[]} activeTurnId="t1" turning />));
  expect(Array.from(host.querySelectorAll("[data-trial-markdown]"), block => block.hasAttribute("data-streaming")))
    .toEqual([false, true]);
});

// C3f1 stage review, round 1 (F1B-17): which rules reach the blocks of a message is read from every sheet
// and matched against the elements that are drawn, so a rule that fades them from another class also shows.
type Rule = { selector: string; body: string; media: string[]; starting: boolean };

function parseSheet(css: string): Rule[] {
  const rules: Rule[] = [];
  const walk = (text: string, media: string[], starting: boolean) => {
    let from = 0;
    while (from < text.length) {
      const open = text.indexOf("{", from);
      const semicolon = text.indexOf(";", from);
      // A statement such as `@layer base;` ends at its semicolon: it is not the head of the rule after it (F1B3-09).
      if (semicolon >= 0 && (open < 0 || semicolon < open)) {
        from = semicolon + 1;
        continue;
      }
      if (open < 0) break;
      let depth = 1;
      let end = open + 1;
      while (end < text.length && depth) {
        if (text[end] === "{") depth += 1;
        else if (text[end] === "}") depth -= 1;
        end += 1;
      }
      const head = text.slice(from, open).trim();
      const inner = text.slice(open + 1, end - 1);
      if (head.startsWith("@media")) walk(inner, [...media, head.slice(6).trim()], starting);
      else if (head.startsWith("@starting-style")) walk(inner, media, true);
      // A condition block holds rules that reach the elements when it applies; the checker takes them as if it did (F1B3-09).
      else if (/^@(supports|layer|container)\b/.test(head)) walk(inner, media, starting);
      else if (!head.startsWith("@")) rules.push({ selector: head, body: inner, media, starting });
      from = end;
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""), [], false);
  return rules;
}

function sheetFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sheetFiles(join(directory, entry.name)) : entry.name.endsWith(".css") ? [join(directory, entry.name)] : []);
}

function branches(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let index = 0; index < selector.length; index++) {
    const char = selector[index];
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(selector.slice(from, index).trim());
      from = index + 1;
    }
  }
  return [...parts, selector.slice(from).trim()].filter(Boolean);
}

const allRules = sheetFiles("src").flatMap(file => parseSheet(readFileSync(file, "utf8")));

/**
 * The fade-related declarations that reach an element, with the motion setting of the reader. The element's own
 * count as before (opacity, transition, animation); its ancestors' count when they would leave the text faint or
 * hidden or fade it in with it: opacity, visibility, animation (and its fill mode) and a transition of opacity
 * (C3f1 stage review, round 2, F1B2-12).
 */
function fadeDeclarations(element: Element, motion: "no-preference" | "reduce", rules: Rule[] = allRules) {
  const found: { selector: string; property: string; value: string; starting: boolean }[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) {
    const own = node === element;
    for (const rule of rules) {
      const applies = rule.media.every(media => media.includes("prefers-reduced-motion: no-preference") ? motion === "no-preference"
        : media.includes("prefers-reduced-motion: reduce") ? motion === "reduce" : true);
      if (!applies) continue;
      for (const selector of branches(rule.selector)) {
        let matches = false;
        try {
          matches = !selector.includes("::") && node.matches(selector);
        } catch {
          matches = false;
        }
        if (!matches) continue;
        for (const [, property, value] of rule.body.matchAll(/([a-z-]+)\s*:\s*([^;]+)(?:;|$)/g)) {
          const reaches = own ? /^(opacity|visibility|transition|animation)/.test(property!)
            : /^(opacity|visibility|animation)/.test(property!) || (property === "transition" && /\b(opacity|all)\b/.test(value!));
          if (reaches) found.push({ selector, property: property!, value: value!.trim(), starting: rule.starting });
        }
      }
    }
  }
  // The global reduced-motion reset (`*`) shortens every motion to nothing: it is the stop, not a fade.
  return found.filter(item => item.selector !== "*");
}

const sample = "段落\n\n- 一つ目\n- 二つ目\n\n```ts\nconst sample = 1;\n```\n\n> 引用\n\n| 列 | 数 |\n| -- | -- |\n| サンプル企画 | 3 |\n\n# 見出し";

async function drawn_blocks(streaming: boolean, fromHistory = false) {
  const { TrialTranscript } = await import("../../src/components/dashboard/TrialTranscript");
  const assistant = { id: JSON.stringify(["t1", "m"]), position: "2", sequence: "2", role: "assistant" as const, title: "",
    text: sample, details: [], complete: !streaming, truncated: false };
  const asked = { ...assistant, id: JSON.stringify(["t1", "u"]), position: "1", sequence: "1", role: "user" as const, text: "依頼", complete: true };
  const line = JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: sample }] } }) + "\n";
  // The real root: the class the view gives it and its data attribute (F1B3-09).
  const view = (items: typeof assistant[]) => act(async () => root.render(<div className="trial-conversation" data-trial-conversation="sample">
    <TrialTranscript items={items} omitted={false} history={fromHistory ? [{ start: "0", text: line }] : []}
      activeTurnId={streaming ? "t1" : null} turning={streaming} />
  </div>));
  await view(streaming ? [asked] : []);
  await view(streaming ? [asked, assistant] : fromHistory ? [] : [assistant]);
  return Array.from(host.querySelectorAll('article[data-trial-role="assistant"] [data-trial-markdown] > *'));
}

it("C3f1 stage F1B-17 no rule reaches a finished message or a message shown again from history with a fade", async () => {
  for (const [name, blocks] of [["finished", await drawn_blocks(false)], ["history", await drawn_blocks(false, true)]] as const) {
    expect(blocks.length, name).toBeGreaterThanOrEqual(6);
    for (const motion of ["no-preference", "reduce"] as const) {
      for (const block of blocks) expect(fadeDeclarations(block, motion), `${name} ${motion} ${block.tagName}`).toEqual([]);
    }
  }
});

it("C3f1 stage F1B-17 a streaming message fades its blocks with T3's rule, never under reduced motion, and never ends faint", async () => {
  const blocks = await drawn_blocks(true);
  expect(blocks.length).toBeGreaterThanOrEqual(6);
  for (const block of blocks) {
    expect(fadeDeclarations(block, "reduce")).toEqual([]);
    const declared = fadeDeclarations(block, "no-preference");
    expect(declared.filter(item => !item.starting).map(item => [item.property, item.value])).toEqual([["transition", "opacity 600ms ease-out"]]);
    expect(declared.filter(item => item.starting).map(item => [item.property, item.value])).toEqual([["opacity", "0"]]);
  }
});

// F1B3-09: the walk of the ancestors also sees the real root's class and the rules inside a condition block. Each input
// is a sheet that would hide the text of the message; the walk must report it, and must say nothing of the controls.
it("F1B3-09 sees an ancestor rule that hides the text from the root's real class and from inside a condition block", async () => {
  const blocks = await drawn_blocks(false);
  expect(blocks.length).toBeGreaterThanOrEqual(6);
  const reaches = (css: string) => blocks.some(block => fadeDeclarations(block, "no-preference", parseSheet(css)).length > 0);
  expect(reaches(".trial-conversation { opacity: 0; }")).toBe(true);
  expect(reaches("@supports (display: grid) { [data-trial-conversation] article { opacity: 0; } }")).toBe(true);
  expect(reaches("@layer base { .trial-conversation__scroll { visibility: hidden; } }")).toBe(true);
  expect(reaches("@container (min-width: 1px) { [data-trial-conversation] [data-trial-markdown] { opacity: 0; } }")).toBe(true);
  expect(reaches("@layer base;\n.trial-conversation { opacity: 0; }")).toBe(true);
  expect(reaches("@media (min-width: 1px) { @supports (display: grid) { .trial-conversation { opacity: 0; } } }")).toBe(true);
  // The controls: a rule that hides nothing of the message, and the rule of another element.
  expect(reaches(".trial-conversation { color: red; }")).toBe(false);
  expect(reaches("@supports (display: grid) { .elsewhere { opacity: 0; } }")).toBe(false);
  expect(reaches("@layer base;\n.elsewhere { opacity: 0; }")).toBe(false);
});
