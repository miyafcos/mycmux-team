// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { applyTrialNotice, reconcileTrialConversation, type TrialItem } from "../../src/lib/agentWireConversation";
import type { WireConversationStatus, WireHistoryBoundary, WireNotice } from "../../src/lib/agentWireTypes";
import { combineTrialHistory, projectTrialHistory, projectTrialHistoryWithEnds, type TrialHistoryPage } from "../../src/lib/trialHistory";
import {
  createTrialFoldCache, foldTrialRows, trialToolFailed, trialToolRunning, type TrialLogRow,
} from "../../src/lib/trialWorkLog";

// C3f1 stage review, round 2 (C3D/C3f1-stage-r2-fix-plan.md, screen group): the work log of the conversation view.
// F1A2-06 (a turn's work is computed once), 08 (the flow mark needs a running turn), 09 (the fold follows its turn),
// 10 (the saved history's own ends), 11 and 14 (what is running now), 12 and 13 (the saved history and the
// live rows), 16 (a new search word opens the detail again) and 25 (the table of ends is bounded).

let counter = 0;
function at(turn: string | null, item: string, fields: Partial<TrialItem> = {}): TrialItem {
  counter += 1;
  return { id: JSON.stringify([turn, item]), position: String(counter), sequence: String(counter), role: "detail",
    title: "", text: "", details: [], complete: true, truncated: false, ...fields };
}
const user = (turn: string, item: string) => at(turn, item, { role: "user", text: "依頼 " + item });
const reply = (turn: string, item: string, text = "応答 " + item, complete = true) => at(turn, item, { role: "assistant", text, complete });
const command = (turn: string | null, item: string, exitCode: string | null = "0", complete = true) =>
  at(turn, item, { title: "コマンド", complete, text: "output " + item,
    tool: { kind: "command", command: "npm test", exitCode, status: complete ? "completed" : "inProgress", paths: [] } });

type Turn = Extract<TrialLogRow, { kind: "turn" }>;
const turnRows = (rows: readonly TrialLogRow[]) => rows.filter((row): row is Turn => row.kind === "turn");
function flatten(rows: readonly TrialLogRow[]): string[] {
  return rows.flatMap(row => row.kind === "item" ? [row.item.id] : row.kind === "tools" ? row.items.map(item => item.id) : flatten(row.rows));
}

beforeEach(() => { counter = 0; });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const show = (props: Partial<Parameters<typeof TrialTranscript>[0]> & { items: readonly TrialItem[] }) =>
  act(() => root.render(<TrialTranscript omitted={false} history={[]} {...props} />));
const articleOf = (id: string) => Array.from(host.querySelectorAll<HTMLElement>("[data-trial-item]")).find(item => item.dataset.trialItem === id)!;
const folds = (prefix = "") => Array.from(host.querySelectorAll("[data-trial-fold]"), item => item.getAttribute("data-trial-fold")!).filter(id => id.startsWith(prefix));

// ---------------------------------------------------------------- F1A2-06

it("F1A2-06 does not work out the folds of the earlier turns again when a letter is added to the last message", () => {
  const settled = [user("t1", "u1"), command("t1", "a"), command("t1", "b"), reply("t1", "r1"),
    user("t2", "u2"), command("t2", "c"), command("t2", "d"), reply("t2", "r2")];
  const asked = user("t3", "u3");
  const answer = reply("t3", "r3", "", false);
  const step = command("t3", "e");
  const running = (text: string) => [...settled, asked, step, { ...answer, text }];
  const cache = createTrialFoldCache();
  const options = { turnEnds: { t1: "completed", t2: "completed" }, activeTurnId: "t3", turning: true };
  const first = foldTrialRows(running("書いています"), { ...options, cache });
  expect(turnRows(first).map(row => [row.id, row.label])).toEqual([
    ["turn:t1", "作業の記録"], ["turn:t2", "作業の記録"], ["turn:t3", "考え中"],
  ]);
  const before = cache.computed;
  expect(before).toBeGreaterThanOrEqual(3);
  const grown = running("書いています、さらに");
  const second = foldTrialRows(grown, { ...options, cache });
  // The message is separate from the work. Even the current turn's work is unchanged.
  expect(cache.computed - before).toBe(0);
  expect(second.find(row => row.kind === "item" && row.item.id === answer.id))
    .toMatchObject({ item: { text: "書いています、さらに" } });
  expect(second).toEqual(foldTrialRows(grown, options));
  const third = foldTrialRows(grown, { ...options, cache });
  expect(cache.computed - before).toBe(0);
  expect(third).toEqual(second);
});

it("F1A2-06 works a turn out again when its end, its folds' opening or its place among the rows changed", () => {
  const rows = [user("t1", "u1"), command("t1", "a"), command("t1", "b"), reply("t1", "r1"), user("t2", "u2"), command("t2", "c"), reply("t2", "r2")];
  const cache = createTrialFoldCache();
  const base = { turnEnds: { t1: "completed", t2: "completed" }, cache };
  const result = foldTrialRows(rows, base);
  const id = turnRows(result)[0]!.id;
  const count = cache.computed;
  // The reader opens the fold of t1: t1 is worked out again, t2 is not.
  expect(turnRows(foldTrialRows(rows, { ...base, open: new Set([id]) }))[0]!.open).toBe(true);
  expect(cache.computed - count).toBe(1);
  // T2's end changed. Its work is still available, without a time. T1 keeps the reader's opening.
  const stopped = foldTrialRows(rows, { ...base, turnEnds: { t1: "completed", t2: "interrupted" }, open: new Set([id]) });
  expect(turnRows(stopped).map(row => [row.turnId, row.open, row.label])).toEqual([
    ["t1", true, "作業の記録"], ["t2", false, "作業の記録"],
  ]);
  expect(cache.computed - count).toBe(2);
  // A message from another turn splits the run of tools, but cannot split T1's one record.
  const split = [...rows.slice(0, 2), user("t9", "between"), ...rows.slice(2)];
  const moved = foldTrialRows(split, { ...base, open: new Set([id]) });
  const records = turnRows(moved).filter(row => row.turnId === "t1");
  expect(records).toHaveLength(1);
  expect(records[0]!.rows.map(row => row.kind)).toEqual(["item", "item"]);
  expect(flatten(records[0]!.rows)).toEqual([rows[1]!.id, rows[2]!.id]);
  expect(moved).toContainEqual({ kind: "item", item: split[2] });
  expect(moved).toEqual(foldTrialRows(split, { turnEnds: base.turnEnds, open: new Set([id]) }));
});

// ---------------------------------------------------------------- F1A2-08

it("F1A2-08 does not mark an unfinished message as flowing when no turn is answering, even with the old active id", () => {
  const asked = user("t1", "u");
  const answer = reply("t1", "r", "一つ目\n\n二つ目", false);
  const marked = () => host.querySelector("article[data-trial-role='assistant'] [data-trial-markdown]")!.hasAttribute("data-streaming");
  show({ items: [asked], activeTurnId: "t1", turning: false });
  show({ items: [asked, answer], activeTurnId: "t1", turning: false });
  expect(marked()).toBe(false);
  // The same rows while a turn is answering do carry the mark.
  show({ items: [asked], activeTurnId: "t1", turning: true });
  show({ items: [asked, { ...answer, text: "一つ目\n\n二つ目\n\n三つ目" }], activeTurnId: "t1", turning: true });
  expect(marked()).toBe(true);
});

// ---------------------------------------------------------------- F1A2-11

it("F1A2-11 keeps unfinished tools separately visible inside the record when nothing is known to run", () => {
  const rows = [user("t1", "u"), command("t1", "a", null, false), command("t1", "b", null, false)];
  show({ items: rows, activeTurnId: "t1", turning: false });
  const line = () => host.querySelector<HTMLButtonElement>("[data-trial-fold='turn:t1'] > button")!;
  expect(folds()).toEqual(["turn:t1"]);
  expect(line().textContent).toBe("作業の記録");
  expect(line().getAttribute("aria-expanded")).toBe("false");
  for (const row of rows.slice(1)) expect(articleOf(row.id).closest("[hidden]")).not.toBeNull();
  act(() => line().click());
  for (const row of rows.slice(1)) expect(articleOf(row.id).closest("[hidden]")).toBeNull();
  expect(host.querySelector(".trial-fold__rows .trial-live-shine")).toBeNull();
  // While the turn runs, the same two tools are one closed run under the expanded time line.
  show({ items: rows, activeTurnId: "t1", turning: true });
  expect(line().textContent).toContain("考え中");
  expect(line().getAttribute("aria-expanded")).toBe("true");
  expect(folds("tools:")).toHaveLength(1);
  expect(host.querySelector("[data-trial-fold^='tools:'] > button")!.getAttribute("aria-expanded")).toBe("false");
  for (const row of rows.slice(1)) expect(articleOf(row.id).closest("[hidden]")).not.toBeNull();
});

it("F1A2-11 lights and folds by the one same test: running, in the turn that runs, in a turn that is answering", () => {
  const running = command("t1", "run", null, false);
  const options = { turning: true, activeTurnId: "t1" };
  expect(trialToolRunning(running, options)).toBe(true);
  expect(trialToolRunning(running, { turning: false, activeTurnId: "t1" })).toBe(false);
  const rows = [user("t1", "u"), command("t1", "a", null, false), command("t1", "b", null, false)];
  const work = (turning: boolean) => turnRows(foldTrialRows(rows, { activeTurnId: "t1", turning }))[0]!;
  expect(work(false).rows.map(row => row.kind)).toEqual(["item", "item"]);
  expect(work(true).rows.map(row => row.kind)).toEqual(["tools"]);
  expect(work(true).rows[0]).toMatchObject({ live: { id: rows[2]!.id }, open: false });
});

// ---------------------------------------------------------------- F1A2-14

const ref = { tabId: "trial-tab", threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
const prefs = { model: null, effort: null, mode: null };
const status = (sequence: number, fields: Partial<WireConversationStatus> = {}): WireConversationStatus => ({
  conversation: ref, cwd: "/fixture", sequence: String(sequence), activity: "ready", activeTurnId: null, lastTurn: null,
  pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
  configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null },
  tokenUsage: null, ...fields,
});
const notice = (sequence: number, turnId: string | null, fields: object) => ({ generation: ref.generation, threadId: ref.threadId,
  subscriptionId: ref.subscriptionId, turnId, sequence: String(sequence), ...fields }) as WireNotice;

it("F1A2-14 shows a helper agent's own state: only a running one shines, a finished, failed or unknown one does not", () => {
  const states: [string | null, boolean, boolean, boolean][] = [
    // status, complete, failed, shines
    ["inProgress", false, false, true], ["completed", true, false, false], ["failed", true, true, false],
    ["mystery", false, false, false], [null, false, false, false],
  ];
  let state = reconcileTrialConversation(undefined, status(10, { activity: "turning", activeTurnId: "t1" }));
  states.forEach(([value], index) => {
    state = applyTrialNotice(state, notice(11 + index, "t1", { kind: "subagent", itemId: "agent-" + index, action: "spawn", status: value, agents: ["x"] }));
  });
  const options = { turning: true, activeTurnId: "t1" };
  states.forEach(([value, complete, failed, shines], index) => {
    const item = state.items.find(row => row.id === JSON.stringify(["t1", "agent-" + index]))!;
    expect([value, item.complete, trialToolFailed(item), trialToolRunning(item, options)]).toEqual([value, complete, failed, shines]);
  });
});

// ---------------------------------------------------------------- F1A2-09

it("F1A2-09 keeps one opening for the same turn when an earlier page adds another run before a message", () => {
  const later = [command("t1", "c"), command("t1", "d"), reply("t1", "r")];
  const earlier = [command("t1", "a"), command("t1", "b"), user("t1", "more")];
  const alone = foldTrialRows(later, { turnEnds: { t1: "completed" } });
  expect(turnRows(alone)).toHaveLength(1);
  const opened = new Set([turnRows(alone)[0]!.id]);
  const widened = foldTrialRows([...earlier, ...later], { turnEnds: { t1: "completed" }, open: opened });
  expect(turnRows(widened)).toHaveLength(1);
  const record = turnRows(widened)[0]!;
  expect([record.id, record.open, record.count]).toEqual(["turn:t1", true, 4]);
  expect(record.rows.map(row => row.kind)).toEqual(["tools", "tools"]);
  expect(flatten(record.rows)).toEqual([earlier[0]!.id, earlier[1]!.id, later[0]!.id, later[1]!.id]);
  expect(flatten(widened.slice(0, -1))).toEqual([earlier[2]!.id, later[2]!.id]);
  expect(widened[widened.length - 1]).toBe(record);
});

it("F1A2-09 keeps the opening and closing on the same turn when a run grows at the front", () => {
  const tail = [command("t1", "c"), command("t1", "d"), reply("t1", "r")];
  const first = turnRows(foldTrialRows(tail, { turnEnds: { t1: "completed" } }))[0]!;
  const open = new Set([first.id]);
  const inherit = new Map([[first.id, flatten(first.rows)]]);
  // The first tool changes, but the outer record keeps the turn's ID even before inheritance runs.
  const grown = [command("t1", "b"), ...tail];
  const plain = turnRows(foldTrialRows(grown, { turnEnds: { t1: "completed" }, open }))[0]!;
  expect([plain.id, plain.open]).toEqual([first.id, true]);
  expect(plain.rows[0]).toMatchObject({ kind: "tools", id: "tools:" + grown[0]!.id, open: false });
  const carried = turnRows(foldTrialRows(grown, { turnEnds: { t1: "completed" }, open, inherit }))[0]!;
  expect([carried.open, carried.count]).toEqual([true, 3]);
  // What the reader closed stays closed.
  expect(turnRows(foldTrialRows(grown, { turnEnds: { t1: "completed" }, open, inherit, closed: new Set([carried.id]) }))[0]!.open).toBe(false);
});

it("F1A2-09 keeps a stretch open on the screen when a page of earlier rows is added", () => {
  const later = [user("t1", "u"), command("t1", "c"), command("t1", "d"), reply("t1", "r")];
  const earlier = [user("t0", "u0"), command("t0", "a"), command("t0", "b"), reply("t0", "r0")];
  show({ items: later, turnEnds: { t1: "completed", t0: "completed" } });
  const stretches = () => Array.from(host.querySelectorAll<HTMLElement>("[data-trial-fold^='turn:']"),
    fold => [fold.querySelector("[data-trial-item]")!.getAttribute("data-trial-item"), fold.querySelector(":scope > button")!.getAttribute("aria-expanded")]);
  act(() => host.querySelector<HTMLButtonElement>("[data-trial-fold^='turn:'] > button")!.click());
  expect(stretches()).toEqual([[JSON.stringify(["t1", "c"]), "true"]]);
  show({ items: [...earlier, ...later], turnEnds: { t1: "completed", t0: "completed" } });
  expect(stretches()).toEqual([[JSON.stringify(["t0", "a"]), "false"], [JSON.stringify(["t1", "c"]), "true"]]);
});

// ---------------------------------------------------------------- the saved history

const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
const started = (turn: string) => line("event_msg", { type: "task_started", turn_id: turn });
const done = (turn: string) => line("event_msg", { type: "task_complete", turn_id: turn });
const aborted = (turn: string) => line("event_msg", { type: "turn_aborted", turn_id: turn, reason: "interrupted" });
const message = (role: string, text: string, fields: object = {}) =>
  line("response_item", { type: "message", role, content: [{ type: "output_text", text }], ...fields });
const call = (id: string) => line("response_item", { type: "function_call", name: "exec_command", call_id: id, arguments: "{\"cmd\":\"ls\"}" });
const output = (id: string, text: string) => line("response_item", { type: "function_call_output", call_id: id, output: text });
const pagesOf = (...texts: string[]): TrialHistoryPage[] => [{ start: "0", text: texts.join("") }];
const savedTurn = (end: string) => pagesOf(started("t1"), message("user", "依頼"), call("c1"), output("c1", "結果"), call("c2"), output("c2", "結果"),
  message("assistant", "応答"), end);

it("F1A2-10 reads the end of a saved turn from the history: completed, or interrupted when it says so", () => {
  expect(projectTrialHistoryWithEnds(savedTurn(done("t1"))).turnEnds).toEqual({ t1: "completed" });
  expect(projectTrialHistoryWithEnds(savedTurn(aborted("t1"))).turnEnds).toEqual({ t1: "interrupted" });
  expect(projectTrialHistoryWithEnds(savedTurn("")).turnEnds).toEqual({});
  const items = projectTrialHistory(savedTurn(done("t1")));
  for (const end of ["completed", "interrupted"]) {
    const records = turnRows(foldTrialRows(items, { turnEnds: { t1: end } }));
    expect(records).toMatchObject([{ id: "turn:t1", label: "作業の記録", count: 2, open: false }]);
    expect(flatten(records[0]!.rows)).toEqual(items.filter(item => item.role === "detail").map(item => item.id));
  }
});

it("F1A2-10 gives a tool row that has no id and comes after an end to no turn", () => {
  const pages = pagesOf(started("t1"), call("c1"), output("c1", "x"), done("t1"), call("orphan"), output("orphan", "y"),
    started("t2"), call("c3"), output("c3", "z"));
  const turns = Object.fromEntries(projectTrialHistory(pages).map(item => [item.nativeId, item.turnId]));
  expect(turns).toEqual({ c1: "t1", orphan: undefined, c3: "t2" });
});

it("F1A2-10 retains the saved work without inventing a time for a missing, stopped or completed turn", () => {
  const check = () => {
    expect(folds("turn:")).toEqual(["turn:t1"]);
    const line = host.querySelector<HTMLButtonElement>("[data-trial-fold='turn:t1'] > button")!;
    expect(line.textContent).toBe("作業 2 件");
    expect(line.getAttribute("aria-expanded")).toBe("false");
    const tools = host.querySelectorAll("article[data-trial-role='detail']");
    expect(tools).toHaveLength(2);
    for (const tool of Array.from(tools)) expect(tool.closest("[hidden]")).not.toBeNull();
    expect(host.querySelector("article[data-trial-role='assistant']")!.closest("[hidden]")).toBeNull();
  };
  show({ items: [], history: savedTurn(done("t1")) });
  check();
  show({ items: [], history: savedTurn("") });
  check();
  show({ items: [], history: savedTurn(done("t1")), turnEnds: { t1: "interrupted" } });
  check();
  show({ items: [], history: savedTurn(done("t1")), turnEnds: undefined });
  check();
  show({ items: [], history: savedTurn(aborted("t1")), turnEnds: undefined });
  check();
});

// ---------------------------------------------------------------- F1A2-12

const boundary: WireHistoryBoundary = { subscriptionId: "s1", fixedEnd: "99999", liveAfter: "100", archiveMatches: [] };

it("F1A2-12 keeps the place of a saved row but takes the failure and the corrected words of the live row that is the same", () => {
  const pages = pagesOf(started("t1"), message("user", "依頼", { id: "u1" }), call("c1"), output("c1", "結果"),
    message("assistant", "旧い本文", { id: "m1" }), done("t1"));
  const saved = projectTrialHistory(pages);
  const failedTool = at("t1", "c1", { title: "コマンド", text: "live output", sequence: "50",
    tool: { kind: "command", command: "false", exitCode: "1", status: "failed", paths: [] } });
  const cleared = at("t1", "m1", { role: "assistant", text: "", sequence: "51" });
  const merged = combineTrialHistory(saved, [failedTool, cleared], boundary, "s1", false);
  expect(merged.map(item => item.id)).toEqual(saved.map(item => item.id));
  const tool = merged.find(item => item.role === "detail")!;
  expect([tool.complete, trialToolFailed(tool), tool.position]).toEqual([true, true, saved.find(item => item.role === "detail")!.position]);
  expect(merged.find(item => item.role === "assistant")!.text).toBe("");
  // Nothing else moved: the user's row is the saved object itself.
  expect(merged.find(item => item.role === "user")).toBe(saved.find(item => item.role === "user"));
});

it("F1A2-12 keeps the live failure separate from successful tools inside the saved turn's record", () => {
  const pages = pagesOf(started("t1"), call("c1"), output("c1", "結果"), call("c2"), output("c2", "結果"), message("assistant", "応答", { id: "m1" }), done("t1"));
  const failedTool = at("t1", "c1", { title: "コマンド", sequence: "50",
    tool: { kind: "command", command: "false", exitCode: "1", status: "failed", paths: [] } });
  show({ items: [failedTool], history: pages, boundary, subscriptionId: "s1", turnEnds: { t1: "completed" } });
  const failed = Array.from(host.querySelectorAll<HTMLElement>("article")).find(item => item.textContent?.includes("失敗"))!;
  expect(folds("turn:")).toEqual(["turn:t1"]);
  const line = host.querySelector<HTMLButtonElement>("[data-trial-fold='turn:t1'] > button")!;
  expect(line.textContent).toBe("作業 2 件");
  expect(failed.closest("[hidden]")).not.toBeNull();
  expect(failed.closest("[data-trial-fold^='tools:']")).toBeNull();
  act(() => line.click());
  expect(failed.closest("[hidden]")).toBeNull();
  expect(failed.querySelector("summary")?.textContent).toContain("失敗");
  expect(host.querySelector(".trial-fold__rows .trial-fold__failed")?.textContent).toBe("失敗 1 件");
});

// ---------------------------------------------------------------- F1A2-13

it("F1A2-13 projects a patch that did not apply as a failed row even when it lists no change", () => {
  const empty = line("event_msg", { type: "patch_apply_end", turn_id: "t1", call_id: "p1", success: false, changes: {} });
  const none = line("event_msg", { type: "patch_apply_end", turn_id: "t1", call_id: "p2", success: true, changes: {} });
  const [failed, ...rest] = projectTrialHistory(pagesOf(empty, none));
  expect([failed!.title, failed!.complete, trialToolFailed(failed!)]).toEqual(["ファイルの変更", true, true]);
  expect(rest).toEqual([]);
});

// ---------------------------------------------------------------- F1A2-16

it("F1A2-16 opens the detail again when the search word changes to one that finds the same row", () => {
  const rows = [command("t1", "a"), command("t1", "b")].map((item, index) => ({ ...item, text: index === 0 ? "alpha bravo" : "other" }));
  show({ items: rows });
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const details = () => articleOf(rows[0]!.id).querySelector("details")!;
  type("alpha");
  expect(details().open).toBe(true);
  details().open = false;
  // The same word again (the page is drawn again): the reader's closing stays.
  show({ items: rows });
  expect(details().open).toBe(false);
  // A new word that finds the same row, in one input: the detail opens again.
  type("bravo");
  expect(details().open).toBe(true);
});

// ---------------------------------------------------------------- F1A2-25

it("F1A2-25 keeps the table of ends to the turns that are on the screen and copies no more than that each time", () => {
  let state = reconcileTrialConversation(undefined, status(100));
  let sequence = 100;
  const next = (turn: string, fields: object) => { sequence += 1; state = applyTrialNotice(state, notice(sequence, turn, fields)); };
  const copied: number[] = [];
  for (let index = 0; index < 600; index++) {
    const turn = "turn-" + index;
    next(turn, { kind: "turnStarted" });
    next(turn, { kind: "messageCompleted", itemId: "m", role: "assistant", text: "応答 " + index });
    const table = state.turnEnds ?? {};
    let keys = 0;
    state = { ...state, turnEnds: new Proxy(table, { ownKeys(target) { const all = Reflect.ownKeys(target); keys += all.length; return all; } }) };
    next(turn, { kind: "turnCompleted", status: "completed" });
    copied.push(keys);
    const shown = new Set(state.items.map(item => JSON.parse(item.id)[0] as string));
    expect(Object.keys(state.turnEnds ?? {}).every(key => shown.has(key))).toBe(true);
    expect(Object.keys(state.turnEnds ?? {}).length).toBeLessThanOrEqual(shown.size);
  }
  expect(state.items.length).toBeLessThanOrEqual(512);
  expect(Object.keys(state.turnEnds ?? {}).length).toBeLessThanOrEqual(512);
  expect(state.turnEnds?.["turn-599"]).toBe("completed");
  expect(Math.max(...copied)).toBeLessThanOrEqual(513);
});
