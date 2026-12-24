// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import { applyTrialNotice, reconcileTrialConversation, type TrialItem } from "../../src/lib/agentWireConversation";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { WireConversationStatus, WireNotice } from "../../src/lib/agentWireTypes";
import {
  foldTrialRows, formatTrialDuration, trialToolFailed, trialToolLabel, type TrialLogRow,
} from "../../src/lib/trialWorkLog";
import { retainTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";

// C3f1 step 5, updated for the time line: keep the messages visible in order. Each turn ends with
// one line that reveals the work. Runs of tools keep their own summary inside it. The folded rows
// stay in the page, hidden, so search and history keep them.

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock(import("@tauri-apps/api/core"), async original => ({
  ...await original(), invoke: native.invoke, isTauri: () => false,
}));
vi.mock(import("@tauri-apps/api/event"), async original => ({
  ...await original(), listen: native.listen,
}));

let counter = 0;
function at(turn: string | null, item: string, fields: Partial<TrialItem> = {}): TrialItem {
  counter += 1;
  return { id: JSON.stringify([turn, item]), position: String(counter), sequence: String(counter), role: "detail",
    title: "", text: "", details: [], complete: true, truncated: false, ...fields };
}
const user = (turn: string, item: string) => at(turn, item, { role: "user", text: "依頼 " + item });
const reply = (turn: string, item: string, complete = true) => at(turn, item, { role: "assistant", text: "応答 " + item, complete });
const command = (turn: string | null, item: string, line = "npm test", exitCode: string | null = "0", complete = true) =>
  at(turn, item, { title: "コマンド", complete, text: "output " + item,
    tool: { kind: "command", command: line, exitCode, status: complete ? "completed" : "inProgress", paths: [] } });
const edit = (turn: string | null, item: string, paths = ["src/sample.ts"]) =>
  at(turn, item, { title: "ファイルの変更", tool: { kind: "file", command: null, exitCode: null, status: "completed", paths } });
const titled = (turn: string | null, item: string, title: string) => at(turn, item, { title });

const kinds = (rows: readonly TrialLogRow[]) => rows.map(row => row.kind);
const ids = (rows: readonly TrialLogRow[]) => rows.map(row => row.kind === "item" ? row.item.id : row.id);
function turnOf(rows: readonly TrialLogRow[], id: string) {
  const turn = rows.find((row): row is Extract<TrialLogRow, { kind: "turn" }> => row.kind === "turn" && row.turnId === id);
  expect(turn?.id).toBe("turn:" + id);
  return turn!;
}

beforeEach(() => { counter = 0; });

it("C3f1 step 5 folds tools in a row into one line that counts them", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), edit("t1", "c"), reply("t1", "r", false)];
  const folded = foldTrialRows(rows, { activeTurnId: "t1" });
  expect(kinds(folded)).toEqual(["item", "item", "turn"]);
  expect(ids(folded)).toEqual([rows[0]!.id, rows[4]!.id, "turn:t1"]);
  const turn = turnOf(folded, "t1");
  expect(turn).toMatchObject({ label: "作業の記録", count: 3, open: false });
  expect(kinds(turn.rows)).toEqual(["tools"]);
  const tools = turn.rows[0] as Extract<TrialLogRow, { kind: "tools" }>;
  expect(tools.summary).toBe("コマンド 2 件・ファイルの変更 1 件");
  expect(tools.items.map(item => item.id)).toEqual(rows.slice(1, 4).map(item => item.id));
  expect([tools.open, tools.failed, tools.live]).toEqual([false, 0, null]);
});

// Changed in C3f1 stage review F1A-12 and F1A-16: the rows carry a turn (a tool of an unknown turn is not
// grouped), and a failed tool stands apart from the run instead of being counted in it.
it("C3f1 step 5 names the two largest kinds of tool and counts the rest", () => {
  const rows = [command("t1", "a"), edit("t1", "b"), command("t1", "c"), titled("t1", "d", "ウェブ検索"), edit("t1", "e"),
    command("t1", "f", "false"), titled("t1", "g", "フック")];
  const tools = turnOf(foldTrialRows(rows, {}), "t1").rows[0] as Extract<TrialLogRow, { kind: "tools" }>;
  expect(tools.summary).toBe("コマンド 3 件・ファイルの変更 2 件・ほか 2 件");
  expect(tools.failed).toBe(0);
  const apart = foldTrialRows([...rows.slice(0, 5), command("t1", "bad", "false", "1")], {});
  const turn = turnOf(apart, "t1");
  expect(turn.failed).toBe(1);
  expect(kinds(turn.rows)).toEqual(["tools", "item"]);
  expect((turn.rows[0] as Extract<TrialLogRow, { kind: "tools" }>).failed).toBe(0);
});

it("C3f1 step 5 writes one line for a tool and marks a failed one", () => {
  expect(trialToolLabel(command(null, "a", "npm test\n  --watch"))).toBe("コマンド npm test");
  expect(trialToolLabel(edit(null, "b", ["src/a.ts", "src/b.ts", "src/c.ts"]))).toBe("ファイルの変更 src/a.ts ほか 2 件");
  expect(trialToolLabel(at(null, "c", { title: "ツール", details: ["exec_command", "{\"cmd\":\"ls\"}"] }))).toBe("ツール exec_command");
  expect(trialToolLabel(at(null, "d", { title: "処理", details: ["sample_tool"] }))).toBe("処理 sample_tool");
  expect(trialToolLabel(titled(null, "e", "計画"))).toBe("計画");
  expect(trialToolLabel(at(null, "f"))).toBe("処理");
  expect(trialToolLabel(command(null, "g", "x".repeat(400))).length).toBeLessThanOrEqual(160);
  expect([command(null, "h", "false", "1"), command(null, "i", "true", "0"), command(null, "j", "sleep", null, false),
    at(null, "k", { tool: { kind: "command", command: "rm", exitCode: null, status: "declined", paths: [] } }),
    at(null, "l", { tool: { kind: "other", command: null, exitCode: null, status: "failed", paths: [] } }),
    titled(null, "m", "コマンド")].map(trialToolFailed)).toEqual([true, false, false, false, true, false]);
});

it("C3f1 step 5 breaks a run of tools at a message, a turn, a plan, a summary of the conversation and an answer", () => {
  const rows = [command("t1", "a"), command("t1", "b"), command("t2", "c"), command("t2", "d"), titled("t2", "p", "計画"),
    command("t2", "e"), command("t2", "f"), reply("t2", "r", false), command("t2", "g"), titled("t2", "k", "会話の要約"),
    command("t2", "h"), titled("t2", "q", "応答済み"), command("t2", "i"), command("t2", "j")];
  const folded = foldTrialRows(rows, { activeTurnId: "t2" });
  expect(ids(folded)).toEqual(["turn:t1", rows[4]!.id, rows[7]!.id, rows[9]!.id, rows[11]!.id, "turn:t2"]);
  expect(kinds(turnOf(folded, "t1").rows)).toEqual(["tools"]);
  const work = turnOf(folded, "t2").rows;
  expect(kinds(work)).toEqual(["tools", "tools", "item", "item", "tools"]);
  expect(ids(work)).toEqual(["tools:" + rows[2]!.id, "tools:" + rows[5]!.id, rows[8]!.id, rows[10]!.id, "tools:" + rows[12]!.id]);
});

it("C3f1 step 5 shows the latest running tool of a run while the turn runs", () => {
  const rows = [command("t1", "a"), command("t1", "b", "npm run build", null, false), command("t1", "c", "npm test", null, false)];
  const active = turnOf(foldTrialRows(rows, { activeTurnId: "t1", turning: true }), "t1");
  expect(active).toMatchObject({ label: "考え中", count: 3, open: false });
  const running = active.rows[0] as Extract<TrialLogRow, { kind: "tools" }>;
  expect(running.live?.id).toBe(rows[2]!.id);
  // An unfinished tool that is no longer known to run stands alone inside the work log.
  const idle = turnOf(foldTrialRows(rows, { activeTurnId: "t1" }), "t1");
  expect(idle.label).toBe("作業の記録");
  expect(kinds(idle.rows)).toEqual(["item", "item", "item"]);
});

it("C3f1 step 5 folds only the work after all of a finished turn's messages", () => {
  const rows = [user("t1", "u"), reply("t1", "r1"), command("t1", "a"), command("t1", "b"), titled("t1", "k1", "会話の要約"),
    titled("t1", "k2", "会話の要約"), titled("t1", "q", "あなたが応答しました"), reply("t1", "r2"), command("t1", "c"),
    command("t1", "d", "false", "1")];
  const folded = foldTrialRows(rows, { lastTurn: { turnId: "t1", status: "completed" }, durations: new Map([["t1", 65_000]]) });
  expect(ids(folded)).toEqual([rows[0]!.id, rows[1]!.id, rows[4]!.id, rows[5]!.id, rows[6]!.id, rows[7]!.id, "turn:t1"]);
  const turn = turnOf(folded, "t1");
  expect(turn).toMatchObject({ label: "かかった時間", count: 4, failed: 1, open: false });
  expect(kinds(turn.rows)).toEqual(["tools", "item", "item"]);
  expect(ids(turn.rows)).toEqual(["tools:" + rows[2]!.id, rows[8]!.id, rows[9]!.id]);
  expect(turnOf(foldTrialRows(rows, { turnEnds: { t1: "completed" } }), "t1")).toMatchObject({
    label: "作業の記録", count: 4, failed: 1, open: false,
  });
});

it("C3f1 step 5 folds the work but leaves the full reply visible even when incomplete, interrupted or failed", () => {
  const turn = (last = reply("t1", "r2")) => [user("t1", "u"), command("t1", "a"), command("t1", "b"), last];
  const check = (rows: TrialItem[], options: Parameters<typeof foldTrialRows>[1], label = "作業の記録") => {
    const result = foldTrialRows(rows, options);
    expect(ids(result)).toEqual([...rows.filter(row => row.role !== "detail").map(row => row.id), "turn:t1"]);
    const work = rows.filter(row => row.role === "detail");
    const record = turnOf(result, "t1");
    expect(record).toMatchObject({ label, count: work.length, open: false });
    expect(record.rows).toMatchObject([{ kind: "tools", items: work }]);
  };
  const done = { turnEnds: { t1: "completed" } };
  check(turn(), done);
  check(turn(), {});
  check(turn(), { ...done, activeTurnId: "t1" });
  check(turn(reply("t1", "r2", false)), done);
  check(turn(), { lastTurn: { turnId: "t1", status: "interrupted" } });
  check(turn(), { lastTurn: { turnId: "t1", status: "failed" } });
  check(turn(), { turnEnds: { t1: "completed", t0: "failed" } });
  check(turn(), { turnEnds: { t0: "failed" } });
  check(turn(command("t1", "c")), done);
  check(turn(reply("t1", "r2", false)), { activeTurnId: "t1", turning: true }, "考え中");
  check(turn(), { activeTurnId: "t1", waiting: true }, "返答待ち");
  const loose = [at(null, "u", { role: "user", text: "x" }), command(null, "a"), at(null, "r", { role: "assistant", text: "y" })];
  expect(foldTrialRows(loose, done)).toMatchObject([
    { kind: "item", item: loose[0] },
    { kind: "turn", label: "作業の記録", count: 1, open: false, rows: [{ kind: "item", item: loose[1] }] },
    { kind: "item", item: loose[2] },
  ]);
});

it("shows a time line without work only while active or with a known duration", () => {
  const rows = [user("t1", "u"), reply("t1", "r")];
  const done = { turnEnds: { t1: "completed" } };
  expect(ids(foldTrialRows(rows, done))).toEqual(rows.map(row => row.id));
  const timed = foldTrialRows(rows, { ...done, durations: new Map([["t1", 0]]) });
  expect(ids(timed)).toEqual([rows[0]!.id, rows[1]!.id, "turn:t1"]);
  expect(turnOf(timed, "t1")).toMatchObject({ label: "かかった時間", count: 0, rows: [], open: false });
  expect(turnOf(foldTrialRows([], { activeTurnId: "t1", turning: true }), "t1")).toMatchObject({ label: "考え中", count: 0 });
  expect(turnOf(foldTrialRows([], { activeTurnId: "t1", waiting: true }), "t1")).toMatchObject({ label: "返答待ち", count: 0 });
});

it("C3f1 step 5 opens a fold that the reader opened or that holds the search hit", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  const opened = turnOf(foldTrialRows(rows, { turnEnds: { t1: "completed" }, open: new Set(["turn:t1"]) }), "t1");
  expect([opened.open, (opened.rows[0] as Extract<TrialLogRow, { kind: "tools" }>).open]).toEqual([true, false]);
  const found = turnOf(foldTrialRows(rows, { turnEnds: { t1: "completed" }, reveal: rows[2]!.id }), "t1");
  expect([found.open, (found.rows[0] as Extract<TrialLogRow, { kind: "tools" }>).open]).toEqual([true, true]);
});

it("C3f1 step 5 styles the fold lines only inside the conversation view", () => {
  const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8");
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]*\.trial-fold__[a-z]+[^{}]*\{/g) ?? [];
  expect(rules.length).toBeGreaterThanOrEqual(7);
  for (const rule of rules) {
    for (const selector of rule.replace(/\{$/, "").split(",")) expect(selector.trim().startsWith("[data-trial-conversation] ")).toBe(true);
  }
  expect(css).toContain('.trial-fold__line::before { content: "\\25B8";');
  expect(css).toContain('.trial-fold__line[aria-expanded="true"]::before { content: "\\25BE"; }');
  expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(css)).toBe(false);
});

it("C3f1 step 5 writes whole elapsed seconds, switching units only at a full minute or hour", () => {
  expect([0, 800, 4_240, 9_000, 12_000, 59_500, 60_000, 65_000, 3_599_999, 3_600_000, 3_661_000].map(formatTrialDuration))
    .toEqual(["0秒", "0秒", "4秒", "9秒", "12秒", "59秒", "1分00秒", "1分05秒", "59分59秒", "1時間00分", "1時間01分"]);
});

let host: HTMLDivElement;
let root: Root;

function mount() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}

afterEach(() => {
  if (root) act(() => root.unmount());
  host?.remove();
  vi.useRealTimers();
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null });
  vi.resetAllMocks();
});

const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.includes(label))!;
const region = (control: HTMLElement) => host.querySelector<HTMLElement>("#" + control.getAttribute("aria-controls"))!;

it("shows the first target on a folded work line without adding other commands or their arguments", () => {
  mount();
  const rows = [command("t1", "a", "git status\r\n  --short"), command("t1", "b", "pwd"),
    edit("t2", "a", ["src/first.ts", "src/other.ts"]), edit("t2", "b", ["src/last.ts"]),
    titled("t3", "a", "処理"), titled("t3", "b", "処理")];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} />));
  const turns = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-trial-fold^='turn:'] > button"));
  expect(turns.map(turn => turn.textContent)).toEqual(["作業の記録", "作業の記録", "作業の記録"]);
  expect(turns.every(turn => region(turn).hidden)).toBe(true);
  act(() => turns.forEach(turn => turn.click()));
  const lines = Array.from(host.querySelectorAll(".trial-work > .trial-fold__line"))
    .filter(line => !line.closest("[hidden]")).map(line => line.textContent);
  expect(lines).toEqual(["コマンド 2 件 · git status", "ファイルの変更 2 件 · src/first.ts", "処理 2 件"]);
});

it("keeps the folded target on one line with the dashboard tool target's colour, font and ellipsis", () => {
  const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8");
  const target = css.match(/\.trial-fold__target\s*\{([^{}]+)\}/)?.[1] ?? "";
  for (const declaration of ["min-width: 0", "white-space: nowrap", "overflow: hidden", "text-overflow: ellipsis",
    "color: var(--cmux-text-tertiary)", "font-family: var(--cmux-font-mono)", "font-size: var(--cmux-chat-meta-size)"]) {
    expect(target).toContain(declaration);
  }
});

it("C3f1 step 5 keeps the folded rows in the page, hidden, and opens them with the line", () => {
  mount();
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} turnEnds={{ t1: "completed" }} />));
  expect(host.querySelectorAll("article")).toHaveLength(4);
  const turn = button("作業の記録");
  expect(turn.textContent).toBe("作業の記録");
  expect(turn.getAttribute("aria-expanded")).toBe("false");
  expect(region(turn).hidden).toBe(true);
  act(() => turn.click());
  expect(turn.getAttribute("aria-expanded")).toBe("true");
  expect(region(turn).hidden).toBe(false);
  const tools = button("コマンド 2 件");
  expect(region(tools).hidden).toBe(true);
  act(() => tools.click());
  expect(region(tools).hidden).toBe(false);
  expect(Array.from(region(tools).querySelectorAll("summary"), summary => summary.textContent)).toEqual(["コマンド npm test 完了", "コマンド npm test 完了"]);
  act(() => turn.click());
  expect([turn.getAttribute("aria-expanded"), region(turn).hidden]).toEqual(["false", true]);
});

it("C3f1 step 5 draws a running run of tools as its latest tool, shining, with the count", () => {
  mount();
  const rows = [command("t1", "a"), command("t1", "b", "npm run build", null, false)];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} activeTurnId="t1" turning />));
  const turn = button("考え中");
  expect(turn.textContent).toBe("考え中");
  expect(region(turn).hidden).toBe(true);
  act(() => turn.click());
  const line = host.querySelector<HTMLButtonElement>(".trial-work > .trial-fold__line")!;
  expect(line.closest("[hidden]")).toBeNull();
  expect(line.querySelector(".trial-live-shine")?.textContent).toBe("コマンド npm run build");
  expect(line.textContent).toBe("コマンド npm run build2 件");
  // Changed in C3f1 stage review, round 2 (F1A2-11): once no turn runs, the unfinished tool is a row of its own, not a count.
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} activeTurnId="t1" />));
  expect(host.querySelector(".trial-work > .trial-fold__line")).toBeNull();
  expect(button("作業の記録").textContent).toBe("作業の記録");
});

it("does not add 完了 to a row that already says what happened", () => {
  mount();
  const rows = [titled("t1", "q", "あなたが応答しました"), titled("t1", "o", "応答済み"), titled("t1", "k", "会話の要約")];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} />));
  expect(Array.from(host.querySelectorAll("summary"), item => item.textContent!.trim()))
    .toEqual(["あなたが応答しました", "応答済み", "会話の要約 完了"]);
});

// A failed tool has its own row inside the turn, outside the nested run of tools.
it("C3f1 step 5 marks a failed tool on its own line and keeps it out of the folded run", () => {
  mount();
  const rows = [command("t1", "a", "false", "1"), reply("t9", "r", false), command("t1", "b"), command("t1", "c"), command("t1", "d", "false", "2")];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} />));
  const records = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-trial-fold^='turn:'] > button"));
  expect(records.every(line => region(line).hidden)).toBe(true);
  act(() => records.forEach(line => line.click()));
  expect(host.querySelector("summary")?.textContent).toBe("コマンド false 失敗");
  expect(button("コマンド 2 件").textContent).not.toContain("失敗");
  expect(Array.from(host.querySelectorAll("summary"), item => item.textContent).filter(text => text?.endsWith("失敗"))).toHaveLength(2);
});

it("distinguishes declined actions from failures and shows both counts only inside the open turn", () => {
  mount();
  const denied = at("t1", "c", { title: "コマンド",
    tool: { kind: "command", command: "pwd", exitCode: "1", status: "declined", paths: [] } });
  const failed = command("t1", "d", "false", "1");
  const rows = [command("t1", "a"), command("t1", "b"), denied, failed,
    command("t1", "e"), command("t1", "f"), reply("t1", "r")];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} turnEnds={{ t1: "completed" }} />));
  const turn = button("作業の記録");
  expect(turn.textContent).toBe("作業の記録");
  expect(region(turn).hidden).toBe(true);
  expect(Array.from(host.querySelectorAll("summary")).filter(item => !item.closest("[hidden]"))).toHaveLength(0);
  act(() => turn.click());
  const visible = Array.from(host.querySelectorAll("summary")).filter(item => !item.closest("[hidden]"));
  expect(visible.map(item => item.textContent)).toEqual(["コマンド pwd 許可しませんでした", "コマンド false 失敗"]);
  expect(trialToolFailed(denied)).toBe(false);
  const totals = region(turn);
  expect(totals.hidden).toBe(false);
  expect(totals.textContent).toContain("6 件");
  expect(totals.textContent).toContain("失敗 1 件");
  expect(totals.textContent).toContain("許可しなかった操作 1 件");
  expect(host.querySelectorAll(".trial-fold__failed")).toHaveLength(1);
  expect(host.querySelectorAll(".trial-fold__declined")).toHaveLength(1);
});

it("C3f1 step 5 opens the folds that hold the search hit", () => {
  mount();
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} turnEnds={{ t1: "completed" }} />));
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "output b");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(region(button("作業の記録")).hidden).toBe(false);
  expect(region(button("コマンド 2 件")).hidden).toBe(false);
  const row = Array.from(host.querySelectorAll<HTMLElement>("[data-trial-item]")).find(item => item.dataset.trialItem === rows[2]!.id);
  expect(row?.querySelector("details")?.open).toBe(true);
});

it("C3f1 step 5 times a turn it saw start and finish", () => {
  mount();
  const rows = [user("t1", "u"), command("t1", "a"), reply("t1", "r")];
  // Changed in C3f1 stage review F1A-14: the view must see the turn start. Changed again in round 2 (F1A2-15): the
  // store's times of the start and end notices say it (`turnTimes`), not the change of the active id.
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} />));
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} activeTurnId="t1" turning />));
  // The line must not be drawn first without its time and then corrected: no text the page replaced
  // during this render holds the label.
  const observer = new MutationObserver(() => {});
  observer.observe(host, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} activeTurnId={null}
    lastTurn={{ turnId: "t1", status: "completed" }} turnTimes={{ t1: { start: 1_000_000, end: 1_065_000 } }} />));
  const replaced = observer.takeRecords().flatMap(record => record.type === "characterData" ? [record.oldValue ?? ""]
    : Array.from(record.removedNodes, node => node.textContent ?? ""));
  observer.disconnect();
  const line = button("かかった時間");
  expect(line.textContent).toBe("かかった時間 1分05秒");
  expect(line.querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe("1分05秒");
  expect(replaced.filter(text => text.includes("かかった時間") || text.includes("作業の記録"))).toEqual([]);
});

it("C3f1 step 5 has the conversation view fold the turn it ran", async () => {
  const ref = { tabId: "trial-tab", threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
  const projection: AgentWireTabProjection = { tabId: ref.tabId, allocation: "synthetic-owner",
    place: { workspaceId: "sample-workspace", paneId: "sample-place" }, activity: "ready", hasHistory: true };
  const prefs = { model: null, effort: null, mode: null };
  const status: WireConversationStatus = {
    conversation: ref, cwd: "/fixture", sequence: "10", activity: "turning", activeTurnId: "sample-turn", lastTurn: null,
    pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
    configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null },
    tokenUsage: null,
  };
  const notice = (sequence: number, fields: object) => ({ generation: ref.generation, threadId: ref.threadId,
    subscriptionId: ref.subscriptionId, turnId: "sample-turn", sequence: String(sequence), ...fields }) as WireNotice;
  const tool = (itemId: string) => ({ kind: "toolCompleted", itemId, tool: { name: "commandExecution", status: "completed",
    command: "npm test", cwd: null, output: "ok", exitCode: "0", changes: [] } });
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const callbacks: ((e: { payload: WireNotice }) => void)[] = [];
  native.listen.mockImplementation(async (_name, fn) => { callbacks.push(fn); return () => {}; });
  native.invoke.mockImplementation(async (_name, args) => {
    if (args.request.action === "placement") return { generation: "boot", revision: "1", tabs: [projection] };
    if (args.request.action === "closedTab") return null;
    return { ...status, draft: "", hasHistory: true, verifiedVersion: true };
  });
  mount();
  let stop = () => {};
  try {
    await act(async () => { stop = retainTrialWindow(); });
    await act(async () => root.render(<TrialConversation tab={projection} />));
    const send = (sequence: number, fields: object) => act(() => callbacks[0]!({ payload: notice(sequence, fields) }));
    send(11, tool("a"));
    send(12, tool("b"));
    send(13, { kind: "messageCompleted", itemId: "r", role: "assistant", text: "終わりました" });
    expect(host.textContent).not.toContain("応答中…");
    expect(button("応答を止める")).toBeDefined();
    expect(button("考え中").textContent).toBe("考え中");
    expect(region(button("考え中")).hidden).toBe(true);
    expect(button("コマンド 2 件").closest("[hidden]")).not.toBeNull();
    send(14, { kind: "turnCompleted", status: "completed" });
    // This conversation was already running when attached. Its start time is unknown.
    const first = button("作業の記録");
    expect(first.textContent).toBe("作業の記録");
    expect(region(first).hidden).toBe(true);
    expect(region(first).textContent).toContain("2 件");
    // The reader stops a second turn whose start and end were both observed.
    const second = { turnId: "turn-2" };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    send(15, { kind: "turnStarted", ...second });
    send(16, { ...tool("c"), ...second });
    send(17, { ...tool("d"), ...second });
    send(18, { kind: "messageCompleted", itemId: "r2", role: "assistant", text: "止めました", ...second });
    vi.setSystemTime(1_002_000);
    send(19, { kind: "turnCompleted", status: "interrupted", ...second });
    const lines = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-trial-fold^='turn:'] > button"));
    expect(lines.map(line => line.textContent)).toEqual(["作業の記録", "かかった時間 2秒"]);
    expect(lines.every(line => region(line).hidden)).toBe(true);
    expect(host.textContent).toContain("止めました");
    expect(Array.from(host.querySelectorAll("article")).find(row => row.textContent?.includes("止めました"))!.closest("[hidden]")).toBeNull();
  } finally {
    stop();
  }
  // The reducer keeps the tool's facts for the line (C3f1 step 5).
  const folded = applyTrialNotice(reconcileTrialConversation(undefined, status), notice(11, tool("a")));
  expect(folded.items[0]?.tool).toEqual({ kind: "command", command: "npm test", exitCode: "0", status: "completed", paths: [] });
  const changed = applyTrialNotice(reconcileTrialConversation(undefined, status), notice(11, { kind: "fileChange", itemId: "e",
    changes: [{ path: "src/sample.ts", kind: { type: "update" }, diff: "" }, { path: "src/other.ts", kind: { type: "add" }, diff: "" }],
    output: null }));
  expect(changed.items[0]?.tool).toEqual({ kind: "file", command: null, exitCode: null, status: null, paths: ["src/sample.ts", "src/other.ts"] });
  expect(trialToolLabel(changed.items[0]!)).toBe("ファイルの変更 src/sample.ts ほか 1 件");
});
