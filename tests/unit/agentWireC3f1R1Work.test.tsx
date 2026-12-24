// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { applyTrialNotice, reconcileTrialConversation, type TrialItem } from "../../src/lib/agentWireConversation";
import type { WireConversationStatus, WireNotice } from "../../src/lib/agentWireTypes";
import { projectTrialHistory } from "../../src/lib/trialHistory";
import {
  foldTrialRows, formatTrialDuration, trialToolFailed, trialToolRunning, type TrialLogRow,
} from "../../src/lib/trialWorkLog";

// C3f1 stage review, round 1 (C3D/C3f1-stage-r1-fix-plan.md, step 5): the work log keeps what the reader
// has to see (F1A-10, 11, 12, 16), lights only what is running now (F1A-13), times only what it saw
// (F1A-14), opens the row a search found wherever it moves (F1A-15) and writes whole seconds
// (F1A-25). A tool of an unknown turn is never grouped (F1A-16).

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
const titled = (turn: string | null, item: string, title: string) => at(turn, item, { title });

const kinds = (rows: readonly TrialLogRow[]) => rows.map(row => row.kind);
const ids = (rows: readonly TrialLogRow[]) => rows.map(row => row.kind === "item" ? row.item.id : row.id);
function turnOf(rows: readonly TrialLogRow[], id: string) {
  const turn = rows.find((row): row is Extract<TrialLogRow, { kind: "turn" }> => row.kind === "turn" && row.turnId === id);
  expect(turn?.id).toBe("turn:" + id);
  return turn!;
}
function flatten(rows: readonly TrialLogRow[]): string[] {
  return rows.flatMap(row => row.kind === "item" ? [row.item.id] : row.kind === "tools" ? row.items.map(item => item.id) : flatten(row.rows));
}
/** The rows a fold holds (a turn's or a run of tools'), at any depth. */
function folded(rows: readonly TrialLogRow[]): string[] {
  return rows.flatMap(row => row.kind === "item" ? [] : row.kind === "tools" ? row.items.map(item => item.id) : flatten(row.rows));
}

beforeEach(() => { counter = 0; });

it("F1A-10 keeps message order and run boundaries inside a single work log after the answer", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), user("t1", "more"), command("t1", "c"),
    command("t1", "d"), titled("t1", "q", "応答済み"), command("t1", "e"), reply("t1", "r")];
  const result = foldTrialRows(rows, { turnEnds: { t1: "completed" } });
  expect(flatten(result)).toEqual([0, 3, 6, 8, 1, 2, 4, 5, 7].map(index => rows[index]!.id));
  expect(kinds(result)).toEqual(["item", "item", "item", "item", "turn"]);
  expect(new Set(ids(result)).size).toBe(5);
  expect(ids(result)[4]).toBe("turn:t1");
  const turn = turnOf(result, "t1");
  expect(turn).toMatchObject({ label: "作業の記録", count: 5, open: false });
  expect(kinds(turn.rows)).toEqual(["tools", "tools", "item"]);
  expect(turn.rows.map(row => row.kind === "tools" ? row.items.length : 1)).toEqual([2, 2, 1]);
});

it("F1A-11 keeps replies visible and untimed work separate even after another turn finished", () => {
  const rows = [user("t1", "u1"), command("t1", "a"), command("t1", "b"), reply("t1", "r1"),
    user("t2", "u2"), command("t2", "c"), command("t2", "d"), reply("t2", "r2")];
  const check = (options: Parameters<typeof foldTrialRows>[1]) => {
    const result = foldTrialRows(rows, options);
    expect(ids(result)).toEqual([rows[0]!.id, rows[3]!.id, "turn:t1", rows[4]!.id, rows[7]!.id, "turn:t2"]);
    for (const id of ["t1", "t2"]) {
      expect(turnOf(result, id)).toMatchObject({ label: "作業の記録", count: 2, open: false });
    }
  };
  check({ turnEnds: { t1: "interrupted", t2: "completed" } });
  check({ turnEnds: { t1: "failed", t2: "completed" } });
  check({ turnEnds: { t1: "completed", t2: "completed" } });
  check({ turnEnds: { t2: "completed" } });
  check({ turnEnds: {} });
  check({ lastTurn: { turnId: "t2", status: "completed" } });
});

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

it("F1A-11 remembers how every turn ended, not only the last", () => {
  let state = reconcileTrialConversation(undefined, status(10));
  const apply = (sequence: number, turnId: string | null, fields: object) => { state = applyTrialNotice(state, notice(sequence, turnId, fields)); };
  // Changed in C3f1 stage review, round 2 (F1A2-25): the table keeps only the turns that have a row on the screen, so
  // each turn here has a message (and so does the last turn the second snapshot names).
  const said = (sequence: number, turnId: string) => apply(sequence, turnId, { kind: "messageCompleted", itemId: "m", role: "assistant", text: "応答" });
  apply(11, "t1", { kind: "turnStarted" });
  said(12, "t1");
  apply(13, "t1", { kind: "turnCompleted", status: "interrupted" });
  apply(14, "t2", { kind: "turnStarted" });
  said(15, "t2");
  apply(16, "t2", { kind: "turnCompleted", status: "completed" });
  expect(state.turnEnds).toEqual({ t1: "interrupted", t2: "completed" });
  expect(state.status.lastTurn).toEqual({ turnId: "t2", status: "completed" });
  // A turn whose notice never came (the connection was lost) has no end.
  apply(17, "t3", { kind: "turnStarted" });
  apply(18, null, { kind: "error", message: "trial_connection_unconfirmed", code: "trial_connection_unconfirmed", willRetry: false });
  expect(state.status.activeTurnId).toBeNull();
  expect(Object.keys(state.turnEnds ?? {})).toEqual(["t1", "t2"]);
  // A new snapshot of the same conversation keeps the ends and adds the last turn's.
  const again = reconcileTrialConversation(state, status(20, { conversation: { ...ref, subscriptionId: "next-subscription" },
    lastTurn: { turnId: "t4", status: "failed" },
    snapshotText: [{ sequence: "19", position: "19", turnId: "t4", itemId: "m", role: "assistant", text: "応答", completed: true, truncated: false }] }));
  expect(again.turnEnds).toEqual({ t1: "interrupted", t2: "completed", t4: "failed" });
});

it("F1A-12 keeps failed and unfinished tools on both sides of the answer as separate rows inside the log", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "bad", "false", "1"), command("t1", "c"),
    reply("t1", "r"), command("t1", "e"), command("t1", "after-bad", "false", "2"), command("t1", "stuck", "sleep", null, false)];
  const result = foldTrialRows(rows, { turnEnds: { t1: "completed" } });
  expect(ids(result)).toEqual([rows[0]!.id, rows[4]!.id, "turn:t1"]);
  const work = turnOf(result, "t1");
  expect(work).toMatchObject({ count: 6, failed: 2, open: false });
  expect(folded(result)).toEqual(["a", "bad", "c", "e", "after-bad", "stuck"].map(item => JSON.stringify(["t1", item])));
  expect(kinds(work.rows)).toEqual(["item", "item", "item", "item", "item", "item"]);
  for (const single of ["bad", "after-bad", "stuck"]) expect(folded(work.rows)).not.toContain(JSON.stringify(["t1", single]));
  const running = foldTrialRows([command("t2", "a"), command("t2", "bad", "false", "1"), command("t2", "c")],
    { activeTurnId: "t2", turning: true });
  expect(kinds(turnOf(running, "t2").rows)).toEqual(["item", "item", "item"]);
});

it("F1A-13 shines only a tool that is running in the turn that runs now", () => {
  const old = command("t1", "old", "sleep", null, false);
  const now = command("t2", "now", "npm test", null, false);
  const failed = at("t1", "failed", { title: "コマンド", complete: false, tool: { kind: "command", command: "x", exitCode: "1", status: "failed", paths: [] } });
  const options = { turning: true, activeTurnId: "t2" };
  expect([old, now, failed].map(item => trialToolRunning(item, options))).toEqual([false, true, false]);
  expect(trialToolRunning(now, { turning: false, activeTurnId: "t2" })).toBe(false);
  expect(trialToolRunning(now, { turning: true, activeTurnId: null })).toBe(false);
  const active = foldTrialRows([command("t2", "a"), now, command("t2", "b", "npm run build", null, false)], options);
  const run = turnOf(active, "t2").rows[0] as Extract<TrialLogRow, { kind: "tools" }>;
  expect(run.live?.id).toBe(JSON.stringify(["t2", "b"]));
  const past = foldTrialRows([command("t1", "a"), old, command("t1", "b", "x", null, false)], options);
  const previous = turnOf(past, "t1");
  expect(kinds(previous.rows)).toEqual(["item", "item", "item"]);
  expect(previous.rows.every(row => row.kind !== "tools" || row.live === null)).toBe(true);
});

it("F1A-13 projects a patch that did not apply as finished and failed", () => {
  const line = (payload: object) => JSON.stringify({ type: "event_msg", payload });
  const changes = { "src/sample.ts": { type: "update", unified_diff: "@@ -1 +1 @@" } };
  const text = [line({ type: "patch_apply_end", turn_id: "t1", call_id: "c1", success: false, changes }),
    line({ type: "patch_apply_end", turn_id: "t1", call_id: "c2", success: true, changes })].join("\n") + "\n";
  const [failed, applied] = projectTrialHistory([{ start: "0", text }]);
  expect([failed!.complete, trialToolFailed(failed!)]).toEqual([true, true]);
  expect([applied!.complete, trialToolFailed(applied!)]).toEqual([true, false]);
});

it("F1A-16 does not group tools of an unknown turn", () => {
  const rows = [command(null, "a"), command(null, "b"), command(null, "c")];
  const loose = foldTrialRows(rows, {});
  expect(kinds(loose)).toEqual(["turn", "turn", "turn"]);
  expect(new Set(ids(loose)).size).toBe(3);
  expect(loose).toMatchObject(rows.map(item => ({
    kind: "turn", label: "作業の記録", count: 1, open: false, rows: [{ kind: "item", item }],
  })));
  const mixed = [command("t1", "a"), command("t1", "b"), command(null, "c"), command("t1", "d")];
  const result = foldTrialRows(mixed, {});
  expect(kinds(result)).toEqual(["turn", "turn"]);
  const known = turnOf(result, "t1");
  expect(kinds(known.rows)).toEqual(["tools", "item"]);
  expect(flatten(known.rows)).toEqual([mixed[0]!.id, mixed[1]!.id, mixed[3]!.id]);
  expect(result.find(row => row !== known)).toMatchObject({
    kind: "turn", label: "作業の記録", count: 1, open: false, rows: [{ kind: "item", item: mixed[2] }],
  });
});

it("F1A-25 writes zero below one second or for invalid input and drops fractions", () => {
  expect([800, 1, 999.4, 0.2].map(formatTrialDuration)).toEqual(["0秒", "0秒", "0秒", "0秒"]);
  expect([Number.NaN, -5].map(formatTrialDuration)).toEqual(["0秒", "0秒"]);
  expect([1_000, 4_240, 59_500].map(formatTrialDuration)).toEqual(["1秒", "4秒", "59秒"]);
});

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

const articleOf = (id: string) => Array.from(host.querySelectorAll<HTMLElement>("[data-trial-item]")).find(item => item.dataset.trialItem === id)!;
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.includes(label))!;
const show = (props: Partial<Parameters<typeof TrialTranscript>[0]> & { items: TrialItem[] }) =>
  act(() => root.render(<TrialTranscript omitted={false} history={[]} {...props} />));

it("F1A-12 shows failed and unfinished rows as soon as the work log is opened", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "bad", "false", "1"), command("t1", "c"),
    reply("t1", "r"), command("t1", "after-bad", "false", "2"), command("t1", "stuck", "sleep", null, false)];
  show({ items: rows, turnEnds: { t1: "completed" } });
  expect(articleOf(rows[4]!.id).closest("[hidden]")).toBeNull();
  for (const id of ["a", "bad", "c", "after-bad", "stuck"]) {
    expect(articleOf(JSON.stringify(["t1", id])).closest("[hidden]")).not.toBeNull();
  }
  const turn = button("作業の記録");
  expect(turn.textContent).toBe("作業の記録");
  act(() => turn.click());
  for (const id of ["bad", "after-bad", "stuck"]) {
    const row = articleOf(JSON.stringify(["t1", id]));
    expect(row.closest("[hidden]")).toBeNull();
    expect(row.closest(".trial-work")).toBeNull();
  }
});

it("F1A-11 keeps an interrupted turn's work apart from the later completed turn", () => {
  const rows = [user("t1", "u1"), command("t1", "a"), command("t1", "b"), reply("t1", "r1"),
    user("t2", "u2"), command("t2", "c"), command("t2", "d"), reply("t2", "r2")];
  show({ items: rows, turnEnds: { t1: "interrupted", t2: "completed" }, lastTurn: { turnId: "t2", status: "completed" } });
  expect(Array.from(host.querySelectorAll("[data-trial-fold^='turn:']"), item => item.getAttribute("data-trial-fold")))
    .toEqual(["turn:t1", "turn:t2"]);
  for (const [turn, item, replyId] of [["t1", "a", "r1"], ["t2", "c", "r2"]]) {
    const commandRow = articleOf(JSON.stringify([turn, item]));
    expect(commandRow.closest("[data-trial-fold^='turn:']")?.getAttribute("data-trial-fold")).toBe("turn:" + turn);
    expect(commandRow.closest("[hidden]")).not.toBeNull();
    expect(articleOf(JSON.stringify([turn, replyId])).closest("[hidden]")).toBeNull();
  }
});

it("F1A-13 lights a tool of the running turn and not the unfinished one of an earlier turn", () => {
  const rows = [command("t1", "old", "sleep", null, false), reply("t1", "r1"), user("t2", "u2"), command("t2", "now", "npm test", null, false)];
  show({ items: rows, turning: true, activeTurnId: "t2", turnEnds: { t1: "interrupted" } });
  const shining = (id: string) => articleOf(JSON.stringify([id.split(":")[0], id.split(":")[1]])).querySelector(".trial-live-shine") !== null;
  expect([shining("t1:old"), shining("t2:now")]).toEqual([false, false]);
  act(() => button("作業の記録").click());
  act(() => button("考え中").click());
  expect([shining("t1:old"), shining("t2:now")]).toEqual([false, true]);
});

// Changed in C3f1 stage review, round 2 (F1A2-15): the times of the start and the end notices come from the store
// (`turnTimes`), not from how the active id changed between two drawings.
it("F1A-14 shows no time for a turn it did not see start", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  show({ items: rows, activeTurnId: "t1", turning: true });
  expect(button("考え中").textContent).toBe("考え中");
  show({ items: rows, activeTurnId: null, turnEnds: { t1: "completed" }, turnTimes: { t1: { end: 1_060_000 } } });
  expect(button("作業の記録").textContent).toBe("作業の記録");
  expect(button("作業の記録").textContent).not.toMatch(/\d/);
});

it("F1A-14 shows the time of a turn it saw start and end, and none for a turn that only vanished", () => {
  const one = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  const times = { t1: { start: 1_000_000, end: 1_065_000 } };
  show({ items: one, activeTurnId: "t1", turning: true });
  show({ items: one, activeTurnId: null, turnEnds: { t1: "completed" }, turnTimes: times });
  expect(button("かかった時間").textContent).toBe("かかった時間 1分05秒");
  // Losing the active id without an end time leaves just the log for this second turn.
  const two = [user("t2", "u2"), command("t2", "c"), command("t2", "d"), reply("t2", "r2")];
  show({ items: [...one, ...two], activeTurnId: "t2", turning: true, turnEnds: { t1: "completed" }, turnTimes: { ...times, t2: { start: 1_065_000 } } });
  show({ items: [...one, ...two], activeTurnId: null, turnEnds: { t1: "completed" }, turnTimes: { ...times, t2: { start: 1_065_000 } } });
  expect(Array.from(host.querySelectorAll("[data-trial-fold^='turn:'] > button"), line => line.textContent))
    .toEqual(["かかった時間 1分05秒", "作業の記録"]);
  // Learning the outcome later still gives us no end time.
  show({ items: [...one, ...two], activeTurnId: null, turnEnds: { t1: "completed", t2: "completed" }, turnTimes: { ...times, t2: { start: 1_065_000 } } });
  expect(host.querySelector("[data-trial-fold='turn:t2'] > button")!.textContent).toBe("作業の記録");
  expect(host.querySelector("[data-trial-fold='turn:t1'] > button")!.textContent).toBe("かかった時間 1分05秒");
});

it("F1A-15 keeps the searched tool open when the next tool moves it into a run", () => {
  const first = command("t1", "a", "npm test");
  const open = () => articleOf(first.id).querySelector("details")!.open;
  show({ items: [first], activeTurnId: "t1", turning: true });
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "output a");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(open()).toBe(true);
  expect(articleOf(first.id).closest("[hidden]")).toBeNull();
  show({ items: [first, command("t1", "b", "npm test")], activeTurnId: "t1", turning: true });
  expect(articleOf(first.id).closest(".trial-work[data-trial-fold]")).not.toBeNull();
  expect(articleOf(first.id).closest("[hidden]")).toBeNull();
  expect(open()).toBe(true);
});

it("F1A-15 lets the reader close a fold that the search holds open", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  show({ items: rows, turnEnds: { t1: "completed" } });
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "output b");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const turn = button("作業の記録");
  const region = () => host.querySelector<HTMLElement>("#" + turn.getAttribute("aria-controls"))!;
  expect(region().hidden).toBe(false);
  act(() => turn.click());
  expect([turn.getAttribute("aria-expanded"), region().hidden]).toEqual(["false", true]);
  act(() => turn.click());
  expect([turn.getAttribute("aria-expanded"), region().hidden]).toEqual(["true", false]);
});

// F1X-01: the tool line's `<summary>` names itself with plain elements, so the static check in
// detachedDashboardA.test.tsx finds its words; what is drawn is the same as before.
it("F1X-01 draws the same tool line, shining or not", () => {
  const rows = [command("t1", "a", "npm test", null, false), command("t1", "b", "npm run build")];
  show({ items: rows, activeTurnId: "t1", turning: true });
  // Only the visible row shines. Reveal the turn first, then its nested run.
  act(() => button("考え中").click());
  expect(host.querySelector("summary .trial-live-shine")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".trial-work > button")!.click());
  const summaries = Array.from(host.querySelectorAll("summary"), item => item.outerHTML);
  expect(summaries).toEqual([
    '<summary><span class="trial-live-shine" style="--visible-animation-state: paused; --visible-animation-will-change: auto;">コマンド npm test</span> </summary>',
    "<summary>コマンド npm run build 完了</summary>",
  ]);
});
