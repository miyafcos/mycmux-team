// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TrialItem } from "../../src/lib/agentWireConversation";
import { projectTrialHistory, type TrialHistoryPage } from "../../src/lib/trialHistory";
import { foldTrialRows, shareTrialRows, type TrialLogRow } from "../../src/lib/trialWorkLog";

// C3f1 stage review, round 1 (C3D/C3f1-stage-r1-fix-plan.md, steps 2, 3 and 5): a page of saved history
// does not draw the earlier pages again (F1A-07), a letter added to the last message does not run the
// folds that did not change (F1A-08), and only a message answering now fades, and only what was added
// after the view opened (F1A-09).
const drawn = vi.hoisted(() => [] as string[]);
const folds = vi.hoisted(() => ({ drawn: 0 }));
vi.mock(import("../../src/components/dashboard/TrialMarkdown"), async original => {
  const actual = await original();
  return {
    ...actual,
    TrialMarkdown: (props: Parameters<typeof actual.TrialMarkdown>[0]) => {
      drawn.push(props.text);
      return actual.TrialMarkdown(props);
    },
  };
});
vi.mock(import("../../src/components/terminal/TrialAnimatedHeight"), async original => ({
  ...await original(),
  TrialAnimatedHeight: ({ children }: { children: ReactNode }) => {
    folds.drawn += 1;
    return <div>{children}</div>;
  },
}));
const { TrialTranscript } = await import("../../src/components/dashboard/TrialTranscript");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  drawn.length = 0;
  folds.drawn = 0;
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
function at(turn: string, item: string, fields: Partial<TrialItem> = {}): TrialItem {
  counter += 1;
  return { id: JSON.stringify([turn, item]), position: String(counter), sequence: String(counter), role: "detail",
    title: "", text: "", details: [], complete: true, truncated: false, ...fields };
}
const user = (turn: string, item: string) => at(turn, item, { role: "user", text: "依頼 " + item });
const reply = (turn: string, item: string, text = "応答 " + item, complete = true) =>
  at(turn, item, { role: "assistant", text, complete });
const command = (turn: string, item: string, exitCode: string | null = "0") =>
  at(turn, item, { title: "コマンド", text: "output " + item,
    tool: { kind: "command", command: "npm test", exitCode, status: "completed", paths: [] } });

// --- F1A-07 ---------------------------------------------------------------------------------------

const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
const message = (role: string, text: string) => line("response_item", { type: "message", role, content: [{ type: "output_text", text }] });
const call = (id: string) => line("response_item", { type: "function_call", name: "exec_command", call_id: id, arguments: "{\"cmd\":\"ls\"}" });
const output = (id: string, text: string) => line("response_item", { type: "function_call_output", call_id: id, output: text });
const encoder = new TextEncoder();
function pages(...texts: string[]): TrialHistoryPage[] {
  let start = 0;
  return texts.map(text => {
    const page = { start: String(start), text };
    start += encoder.encode(text).length;
    return page;
  });
}

it("F1A-07 reuses the rows of the pages already read and renews only the tool whose result came later", () => {
  const first = message("user", "最初の依頼") + message("assistant", "最初の応答") + call("c1");
  const second = output("c1", "結果") + message("assistant", "二つ目の応答");
  const before = projectTrialHistory(pages(first));
  const after = projectTrialHistory(pages(first, second), before);
  expect(after.map(item => item.role)).toEqual(["user", "assistant", "detail", "assistant"]);
  expect(after[0]).toBe(before[0]);
  expect(after[1]).toBe(before[1]);
  expect(after[2]).not.toBe(before[2]);
  expect([after[2]!.complete, after[2]!.text]).toEqual([true, "結果"]);
  // The same pages again give the same rows.
  expect(projectTrialHistory(pages(first, second), after).every((item, index) => item === after[index])).toBe(true);
});

it("F1A-07 does not draw the earlier pages again when a page is added", () => {
  const first = message("user", "最初の依頼") + message("assistant", "最初の応答") + call("c1");
  const second = output("c1", "結果") + message("assistant", "二つ目の応答");
  show({ items: [], history: pages(first) });
  expect(drawn).toEqual(["最初の依頼", "最初の応答"]);
  drawn.length = 0;
  show({ items: [], history: pages(first, second) });
  expect(drawn).toEqual(["二つ目の応答"]);
  const work = host.querySelector<HTMLButtonElement>("[data-trial-fold^='turn:'] > button.trial-fold__line")!;
  expect(work.textContent).toBe("作業 1 件");
  expect(host.querySelector("summary")!.closest("[hidden]")).not.toBeNull();
  act(() => work.click());
  expect(host.querySelector("summary")!.closest("[hidden]")).toBeNull();
  expect(Array.from(host.querySelectorAll("summary"), item => item.textContent)).toEqual(["ツール exec_command 完了"]);
  expect(drawn).toEqual(["二つ目の応答"]);
});

// --- F1A-08 ---------------------------------------------------------------------------------------

it("F1A-08 builds the index of a long turn in steps that grow with its rows, not with their square", () => {
  const steps = (rowCount: number) => {
    const rows = Array.from({ length: rowCount }, (_, index) => command("t1", "c" + index));
    const prototype = Object.getPrototypeOf([][Symbol.iterator]()) as { next: () => unknown };
    const original = prototype.next;
    let count = 0;
    prototype.next = function (this: unknown) {
      count += 1;
      return (original as () => unknown).call(this);
    };
    try {
      foldTrialRows(rows, { activeTurnId: "t1" });
    } finally {
      prototype.next = original;
    }
    return count;
  };
  const small = steps(100);
  const large = steps(400);
  expect(large).toBeLessThan(40 * 400);
  expect(large).toBeLessThanOrEqual(small * 8 + 100);
});

it("F1A-08 hands back the rows that did not change as the same objects", () => {
  const rows = [user("t1", "u1"), command("t1", "a"), command("t1", "b"), reply("t1", "r1"), user("t2", "u2"), reply("t2", "r2", "途中", false)];
  const options = { turnEnds: { t1: "completed" }, activeTurnId: "t2", turning: true };
  const before = shareTrialRows([], foldTrialRows(rows, options));
  const grown = [...rows.slice(0, 5), { ...rows[5]!, text: "途中 続き" }];
  const after = shareTrialRows(before, foldTrialRows(grown, options));
  const turn = (list: readonly TrialLogRow[]) => list.find(row => row.kind === "turn" && row.id === "turn:t1")!;
  const message = (list: readonly TrialLogRow[]) => list.find(row => row.kind === "item" && row.item.id === rows[5]!.id);
  expect(turn(before)).toMatchObject({ open: false, count: 2 });
  expect(turn(after)).toBe(turn(before));
  expect(after[0]).toBe(before[0]);
  expect(message(before)).toMatchObject({ item: { text: "途中" } });
  expect(message(after)).toMatchObject({ item: { text: "途中 続き" } });
  expect(message(after)).not.toBe(message(before));
  // The changing message precedes its non-interactive time line. Opening an earlier record affects only that fold.
  expect(after[after.length - 1]).toMatchObject({ kind: "turn", id: "turn:t2", count: 0, label: "考え中" });
  const opened = shareTrialRows(after, foldTrialRows(grown, { ...options, open: new Set(["turn:t1"]) }));
  expect(turn(opened)).toMatchObject({ open: true });
  expect(message(opened)).toBe(message(after));
  expect(turn(opened)).not.toBe(turn(after));
});

it("F1A-08 does not run a closed fold again when a letter is added to the message that runs", () => {
  const settled = [user("t1", "u1"), command("t1", "a"), command("t1", "b"), reply("t1", "r1"),
    user("t2", "u2"), command("t2", "c"), command("t2", "d"), reply("t2", "r2")];
  const asked = user("t3", "u3");
  const answer = reply("t3", "r3", "", false);
  const running = (text: string) => [...settled, asked, { ...answer, text }];
  const props = { turnEnds: { t1: "completed", t2: "completed" }, activeTurnId: "t3", turning: true };
  show({ items: running("書いています"), ...props });
  expect(host.querySelectorAll("[data-trial-fold] > button.trial-fold__line")).toHaveLength(4);
  expect(host.querySelector("[data-trial-fold='turn:t3'] > button")).toBeNull();
  expect(host.textContent).toContain("考え中");
  expect(folds.drawn).toBeGreaterThanOrEqual(4);
  folds.drawn = 0;
  drawn.length = 0;
  show({ items: running("書いています、さらに"), ...props });
  expect(drawn).toEqual(["書いています、さらに"]);
  expect(folds.drawn).toBe(0);
});

// --- F1A-09 ---------------------------------------------------------------------------------------

const answering = (text: string, turn = "t1", role: TrialItem["role"] = "assistant") =>
  at(turn, "m", { role, text, complete: false });
const streamingOf = (html: string) => Array.from(html.matchAll(/data-trial-markdown=""( data-streaming="")?/g), match => match[1] !== undefined);

it("F1A-09 does not fade a message of a turn that stopped, nor a user's row, nor an earlier turn's", () => {
  const props = { omitted: false, history: [] as TrialHistoryPage[] };
  const stopped = renderToStaticMarkup(<TrialTranscript {...props} items={[answering("止まった応答")]} activeTurnId={null}
    lastTurn={{ turnId: "t1", status: "interrupted" }} />);
  expect(streamingOf(stopped)).toEqual([false]);
  // Rows that arrive after the view opened (so they are not the restored ones), one case each.
  const filler = user("t0", "filler");
  const arrives = (row: TrialItem, p: Props) => {
    show({ items: [filler], ...p });
    show({ items: [filler, row], ...p });
    return host.querySelector(`[data-trial-item='${row.id}'] [data-trial-markdown]`)!.hasAttribute("data-streaming");
  };
  const stoppedLater = answering("止まった応答", "t1");
  expect(arrives({ ...stoppedLater, id: JSON.stringify(["t1", "stopped"]) }, { activeTurnId: null, lastTurn: { turnId: "t1", status: "interrupted" } })).toBe(false);
  expect(arrives({ ...answering("依頼", "t1", "user"), id: JSON.stringify(["t1", "typed"]) }, { activeTurnId: "t1", turning: true })).toBe(false);
  expect(arrives({ ...answering("前のターン", "t0"), id: JSON.stringify(["t0", "earlier"]) }, { activeTurnId: "t1", turning: true })).toBe(false);
  expect(arrives({ ...answering("今の応答", "t1"), id: JSON.stringify(["t1", "now"]) }, { activeTurnId: "t1", turning: true })).toBe(true);
});

/** Which markdown containers carry the mark at the moment they are put in the page (not when they are set afterwards). */
function watchInsertions() {
  const seen: { text: string; streaming: boolean }[] = [];
  const append = Node.prototype.appendChild;
  const insert = Node.prototype.insertBefore;
  const note = (parent: Node, node: Node) => {
    if (!parent.isConnected || !(node instanceof Element)) return;
    for (const container of node.matches("[data-trial-markdown]") ? [node] : Array.from(node.querySelectorAll("[data-trial-markdown]"))) {
      seen.push({ text: container.textContent ?? "", streaming: container.hasAttribute("data-streaming") });
    }
  };
  Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
    const result = append.call(this, node) as T;
    note(this, node);
    return result;
  };
  Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null): T {
    const result = insert.call(this, node, child) as T;
    note(this, node);
    return result;
  };
  return { seen, stop() { Node.prototype.appendChild = append; Node.prototype.insertBefore = insert; } };
}

it("F1A-09 fades only what is added after the view opened a message that was already answering", () => {
  const mark = () => host.querySelector("[data-trial-markdown]")!.hasAttribute("data-streaming");
  const props = { activeTurnId: "t1", turning: true };
  // Opened in the middle of the answer: what is on the screen is drawn without the fade.
  const watch = watchInsertions();
  try {
    show({ items: [answering("一つ目\n\n二つ目")], ...props });
    expect(watch.seen.map(item => item.streaming)).toEqual([false]);
  } finally {
    watch.stop();
  }
  // A block added later is drawn with it.
  show({ items: [answering("一つ目\n\n二つ目\n\n三つ目")], ...props });
  expect(mark()).toBe(true);
  expect(host.querySelectorAll("[data-trial-markdown] > *")).toHaveLength(3);
});

it("F1A-09 fades the message that begins answering after the view opened", () => {
  const props = { activeTurnId: "t1", turning: true };
  show({ items: [user("t1", "u")], ...props });
  const watch = watchInsertions();
  try {
    show({ items: [user("t1", "u"), answering("始まった応答")], ...props });
    const mine = watch.seen.filter(item => item.text.includes("始まった応答"));
    expect(mine.map(item => item.streaming)).toEqual([true]);
  } finally {
    watch.stop();
  }
});

it("F1A-09 stops the fade when the message finishes", () => {
  const props = { activeTurnId: "t1", turning: true };
  show({ items: [answering("一つ目")], ...props });
  show({ items: [answering("一つ目\n\n二つ目")], ...props });
  expect(host.querySelector("[data-trial-markdown]")!.hasAttribute("data-streaming")).toBe(true);
  show({ items: [{ ...answering("一つ目\n\n二つ目"), complete: true }], activeTurnId: null });
  expect(host.querySelector("[data-trial-markdown]")!.hasAttribute("data-streaming")).toBe(false);
});
