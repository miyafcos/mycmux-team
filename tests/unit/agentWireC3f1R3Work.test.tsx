// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { applyTrialNotice, reconcileTrialConversation, type TrialItem } from "../../src/lib/agentWireConversation";
import type { WireConversationStatus, WireHistoryBoundary, WireNotice } from "../../src/lib/agentWireTypes";
import { TrialShineContext } from "../../src/lib/trialShine";
import { combineTrialHistory, projectTrialHistory, type TrialHistoryPage } from "../../src/lib/trialHistory";
import { createTrialFoldCache, foldTrialRows, trialToolFailed, trialToolRunning } from "../../src/lib/trialWorkLog";

// C3f1 stage review, round 3 (C3D/C3f1-stage-r3-fix-plan.md, screen group), the work log and the rows:
// F1A3-11 (a run of tools inside a turn's record is kept), 12 (the blocks a view has seen), 14 (what the reader
// opened or closed follows the fold), 16 to 18 and 25 (the saved history and the live rows), 21 (the table of ends),
// 22 (state words) and 23 (a closed run does not subscribe the shine of its hidden rows).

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

beforeEach(() => { counter = 0; });

class FakeIntersection {
  static all: FakeIntersection[] = [];
  observed = new Set<Element>();
  constructor(public callback: IntersectionObserverCallback) { FakeIntersection.all.push(this); }
  observe(element: Element) { this.observed.add(element); }
  unobserve(element: Element) { this.observed.delete(element); }
  disconnect() { this.observed.clear(); }
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  FakeIntersection.all = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersection);
  const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media, media: query }));
  window.matchMedia = globalThis.matchMedia;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (props: Partial<Parameters<typeof TrialTranscript>[0]> & { items: readonly TrialItem[] }) =>
  act(() => root.render(<TrialTranscript omitted={false} history={[]} {...props} />));
const fold = (prefix: string) => host.querySelector<HTMLElement>(`[data-trial-fold^='${prefix}']`);
const expanded = (prefix: string) => fold(prefix)?.querySelector(":scope > button")?.getAttribute("aria-expanded");
const press = (prefix: string) => act(() => fold(prefix)!.querySelector<HTMLButtonElement>(":scope > button")!.click());
const marked = () => host.querySelector("article[data-trial-role='assistant'] [data-trial-markdown]")!.hasAttribute("data-streaming");

// ---------------------------------------------------------------- F1A3-11

const workOf = (rows: ReturnType<typeof foldTrialRows>, id: string) => {
  const record = rows.find(row => row.kind === "turn" && row.turnId === id);
  if (record?.kind !== "turn") throw new Error("missing work for " + id);
  return record.rows;
};

it("F1A3-11 keeps the run of tools inside a turn's record while a later message grows", () => {
  const past = [user("t1", "u1"), command("t1", "a"), command("t1", "b")];
  const grow = (text: string) => [...past, user("t2", "u2"), reply("t2", "r2", text, false)];
  const options = { turnEnds: { t1: "interrupted" }, activeTurnId: "t2", turning: true };
  const cache = createTrialFoldCache();
  const first = foldTrialRows(grow("書いています"), { ...options, cache });
  const run = workOf(first, "t1").find(row => row.kind === "tools");
  expect(run).toMatchObject({ id: "tools:" + past[1]!.id, open: false, live: null });
  const worked = cache.computedTools;
  const grown = grow("書いています、さらに");
  const second = foldTrialRows(grown, { ...options, cache });
  expect(workOf(second, "t1").find(row => row.kind === "tools")).toBe(run);
  expect(cache.computedTools - worked).toBe(0);
  // The answer is the same as without the memory.
  expect(second).toEqual(foldTrialRows(grown, options));
});

it("F1A3-11 works the run out again when the reader opens it or the turn it is in stops running", () => {
  const rows = [user("t1", "u1"), command("t1", "a", null, false), command("t1", "b", null, false)];
  const cache = createTrialFoldCache();
  const options = { activeTurnId: "t1", turning: true, cache };
  const first = workOf(foldTrialRows(rows, options), "t1").find(row => row.kind === "tools")!;
  expect(first.kind === "tools" && first.live?.id).toBe(rows[2]!.id);
  const worked = cache.computedTools;
  const open = new Set(["turn:t1", first.id]);
  const opened = workOf(foldTrialRows(rows, { ...options, open }), "t1").find(row => row.kind === "tools")!;
  expect(opened.kind === "tools" && opened.open).toBe(true);
  expect(cache.computedTools - worked).toBe(1);
  // An unfinished tool is shown alone within the record when the turn is not running.
  const stopped = workOf(foldTrialRows(rows, { ...options, turning: false, open }), "t1");
  expect(stopped.map(row => row.kind)).toEqual(["item", "item"]);
  expect(stopped).toMatchObject([{ item: rows[1] }, { item: rows[2] }]);
});

// ---------------------------------------------------------------- F1A3-12

it("F1A3-12 draws every block of a row that was on the screen when the view opened as it is, whatever the store counted", () => {
  const row = at("t1", "m", { role: "assistant", text: "一つ目\n\n二つ目\n\n三つ目", complete: false, restoredBlocks: 2 });
  show({ items: [row], activeTurnId: "t1", turning: true });
  expect(host.querySelectorAll("article[data-trial-role='assistant'] [data-trial-markdown] > *")).toHaveLength(3);
  expect(marked()).toBe(false);
  // A block added after that fades.
  show({ items: [{ ...row, text: row.text + "\n\n四つ目" }], activeTurnId: "t1", turning: true });
  expect(marked()).toBe(true);
});

it("F1A3-12 does not fade the blocks a status read added to a row that was already drawn", () => {
  const props = { activeTurnId: "t1", turning: true };
  show({ items: [], ...props });
  const row = at("t1", "m", { role: "assistant", text: "一つ目", complete: false });
  show({ items: [row], ...props });
  expect(marked()).toBe(true);
  // The store read the status again: the message came back with three blocks, and counted them.
  show({ items: [{ ...row, text: "一つ目\n\n二つ目\n\n三つ目", restoredBlocks: 3 }], ...props });
  expect(marked()).toBe(false);
  // What the live message adds after that fades.
  show({ items: [{ ...row, text: "一つ目\n\n二つ目\n\n三つ目\n\n四つ目", restoredBlocks: 3 }], ...props });
  expect(marked()).toBe(true);
});

// ---------------------------------------------------------------- F1A3-14

it("F1A3-14 leaves the run of tools inside a stretch closed when only the stretch was opened", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  show({ items: rows, turnEnds: { t1: "completed" } });
  expect([expanded("turn:"), expanded("tools:")]).toEqual(["false", "false"]);
  press("turn:");
  show({ items: [...rows, user("t2", "u2")], turnEnds: { t1: "completed" } });
  expect([expanded("turn:"), expanded("tools:")]).toEqual(["true", "false"]);
  show({ items: [...rows, user("t2", "u2"), reply("t2", "r2", "続き", false)], turnEnds: { t1: "completed" } });
  expect([expanded("turn:"), expanded("tools:")]).toEqual(["true", "false"]);
});

it("F1A3-14 keeps a run of tools open that the reader opened when a row is added in front of it", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b")];
  show({ items: rows });
  expect(expanded("turn:")).toBe("false");
  press("turn:");
  expect(expanded("tools:")).toBe("false");
  expect(fold("tools:")!.closest("[hidden]")).toBeNull();
  press("tools:");
  expect(expanded("tools:")).toBe("true");
  const front = command("t1", "z");
  show({ items: [rows[0]!, front, ...rows.slice(1)] });
  expect(fold("tools:")!.getAttribute("data-trial-fold")).toBe("tools:" + front.id);
  expect(expanded("tools:")).toBe("true");
  // And once more, with the id the run has by now.
  show({ items: [rows[0]!, command("t1", "y"), front, ...rows.slice(1)] });
  expect(expanded("tools:")).toBe("true");
});

it("F1A3-14 keeps the reader's opening and closing on the same turn when the first tool changes repeatedly", () => {
  const base = [command("t1", "c"), command("t1", "d"), reply("t1", "r")];
  const options = { turnEnds: { t1: "completed" } };
  show({ items: base, ...options });
  press("turn:");
  expect(expanded("turn:")).toBe("true");
  // A row comes in front. The outer ID stays, the nested run takes the new first row's ID.
  const z = command("t1", "z");
  show({ items: [z, ...base], ...options });
  expect(fold("turn:")!.getAttribute("data-trial-fold")).toBe("turn:t1");
  expect(fold("tools:")!.getAttribute("data-trial-fold")).toBe("tools:" + z.id);
  expect(expanded("turn:")).toBe("true");
  // The reader closes it: it stays closed when the first row changes once more.
  press("turn:");
  expect(expanded("turn:")).toBe("false");
  const y = command("t1", "y");
  show({ items: [y, z, ...base], ...options });
  expect(fold("turn:")!.getAttribute("data-trial-fold")).toBe("turn:t1");
  expect(fold("tools:")!.getAttribute("data-trial-fold")).toBe("tools:" + y.id);
  expect(expanded("turn:")).toBe("false");
  const x = command("t1", "x");
  show({ items: [x, y, z, ...base], ...options });
  expect(expanded("turn:")).toBe("false");
});

it("F1A3-14 keeps a stretch closed against the search hit when the reader closed it and its first row changes", () => {
  const base = [command("t1", "c"), command("t1", "d"), reply("t1", "r")];
  const options = { turnEnds: { t1: "completed" } };
  show({ items: base, ...options });
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "output d");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The hit is inside the stretch: the search holds it open, and the reader closes it.
  expect(expanded("turn:")).toBe("true");
  press("turn:");
  expect(expanded("turn:")).toBe("false");
  // The reader's closing goes with the stretch when its first row changes, once and again; the hit does not open it.
  const z = command("t1", "z");
  show({ items: [z, ...base], ...options });
  expect(fold("turn:")!.getAttribute("data-trial-fold")).toBe("turn:t1");
  expect(fold("tools:")!.getAttribute("data-trial-fold")).toBe("tools:" + z.id);
  expect(expanded("turn:")).toBe("false");
  const y = command("t1", "y");
  show({ items: [y, z, ...base], ...options });
  expect(fold("turn:")!.getAttribute("data-trial-fold")).toBe("turn:t1");
  expect(fold("tools:")!.getAttribute("data-trial-fold")).toBe("tools:" + y.id);
  expect(expanded("turn:")).toBe("false");
});

it("F1A3-14 keeps the turn's opening separate from the run of tools when the turn resumes", () => {
  const rows = [user("t1", "u"), command("t1", "a"), command("t1", "b"), reply("t1", "r")];
  show({ items: rows, turnEnds: { t1: "completed" } });
  press("turn:");
  expect(expanded("turn:")).toBe("true");
  // The same record is available when the turn resumes. The nested run stays closed.
  show({ items: rows, activeTurnId: "t1", turning: true });
  expect(fold("turn:")!.getAttribute("data-trial-fold")).toBe("turn:t1");
  expect(fold("turn:")!.querySelector(":scope > button")!.textContent).toContain("考え中");
  expect(expanded("turn:")).toBe("true");
  expect(expanded("tools:")).toBe("false");
});

it("F1A3-14 honors an explicit closing even before the search hit is matched to the new first tool", () => {
  const base = [command("t1", "c"), command("t1", "d"), reply("t1", "r")];
  const options = { turnEnds: { t1: "completed" } };
  const before = foldTrialRows(base, options).find(row => row.kind === "turn")!;
  const z = command("t1", "z");
  const rows = [z, ...base];
  const inherit = new Map([[before.kind === "turn" ? before.id : "", base.slice(0, 2).map(row => row.id)]]);
  // The reader closed this turn. An earlier row changes the inner run, but cannot reopen the record.
  const now = foldTrialRows(rows, { ...options, closed: new Set([inherit.keys().next().value!]), inherit, reveal: base[1]!.id })
    .find(row => row.kind === "turn")!;
  expect(now.kind === "turn" && now.id).toBe("turn:t1");
  expect(now.kind === "turn" && now.rows[0]).toMatchObject({ id: "tools:" + z.id, open: true });
  expect(now.kind === "turn" && now.open).toBe(false);
  // Without the closing the hit holds it open.
  expect(foldTrialRows(rows, { ...options, reveal: base[1]!.id }).find(row => row.kind === "turn")).toMatchObject({ open: true });
});

// ---------------------------------------------------------------- the saved history

const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
const started = (turn: string) => line("event_msg", { type: "task_started", turn_id: turn });
const message = (role: string, text: string, fields: object = {}) =>
  line("response_item", { type: "message", role, content: [{ type: "output_text", text }], ...fields });
const call = (id: string) => line("response_item", { type: "function_call", name: "exec_command", call_id: id, arguments: "{\"cmd\":\"ls\"}" });
const pagesOf = (...texts: string[]): TrialHistoryPage[] => [{ start: "0", text: texts.join("") }];
const boundary: WireHistoryBoundary = { subscriptionId: "s1", fixedEnd: "99999", liveAfter: "100", archiveMatches: [] };

// ---------------------------------------------------------------- F1A3-16

it("F1A3-16 takes the success and the finish of a tool from the live row when the saved page has only its call", () => {
  const saved = projectTrialHistory(pagesOf(started("t1"), message("user", "依頼"), call("c1")));
  const pending = saved.find(item => item.role === "detail")!;
  expect(pending.complete).toBe(false);
  const done = at("t1", "c1", { title: "コマンド", text: "live output", sequence: "50",
    tool: { kind: "command", command: "ls", exitCode: "0", status: "completed", paths: [] } });
  const merged = combineTrialHistory(saved, [done], boundary, "s1", false);
  expect(merged.map(item => item.id)).toEqual(saved.map(item => item.id));
  const tool = merged.find(item => item.role === "detail")!;
  expect([tool.complete, trialToolFailed(tool), tool.tool?.exitCode, tool.position]).toEqual([true, false, "0", pending.position]);
});

it("F1A3-16 draws a finished turn's tool as finished, not alone, once the live row says it finished", () => {
  const pages = pagesOf(started("t1"), call("c1"), call("c2"), message("assistant", "応答", { id: "m1" }),
    line("event_msg", { type: "task_complete", turn_id: "t1" }));
  const finish = (item: string) => at("t1", item, { title: "コマンド", sequence: "50",
    tool: { kind: "command", command: "ls", exitCode: "0", status: "completed", paths: [] } });
  show({ items: [finish("c1"), finish("c2")], history: pages, boundary, subscriptionId: "s1" });
  // A closed record by itself would now hide even unfinished calls. Check the group and both results.
  expect(host.querySelectorAll("[data-trial-fold^='turn:']")).toHaveLength(1);
  const visible = () => Array.from(host.querySelectorAll("article[data-trial-role='detail']")).filter(item => !item.closest("[hidden]"));
  expect(visible()).toEqual([]);
  press("turn:");
  expect(expanded("tools:")).toBe("false");
  expect(fold("tools:")!.closest("[hidden]")).toBeNull();
  expect(visible()).toEqual([]);
  press("tools:");
  expect(visible()).toHaveLength(2);
  for (const item of visible()) expect(item.querySelector("summary")!.textContent).toContain("完了");
});

// ---------------------------------------------------------------- F1A3-17

it("F1A3-17 keeps the whole saved message when the live row came back cut, and carries the mark when it takes the live words", () => {
  const full = "あ".repeat(9000);
  const saved = projectTrialHistory(pagesOf(started("t1"), message("assistant", full, { id: "m1" })));
  const cut = at("t1", "m1", { role: "assistant", text: full.slice(0, 8192), truncated: true, sequence: "51" });
  const kept = combineTrialHistory(saved, [cut], boundary, "s1", false).find(item => item.role === "assistant")!;
  expect([kept.text.length, kept.truncated]).toEqual([9000, false]);
  // The live words are not the start of the saved message: they are a correction, and they are cut.
  const other = at("t1", "m1", { role: "assistant", text: "訂正された先頭", truncated: true, sequence: "51" });
  const taken = combineTrialHistory(saved, [other], boundary, "s1", false).find(item => item.role === "assistant")!;
  expect([taken.text, taken.truncated]).toEqual(["訂正された先頭", true]);
});

// ---------------------------------------------------------------- F1A3-18

it("F1A3-18 copies nothing into a saved row whose turn is not known, and does not hide the live row of another turn", () => {
  const saved = projectTrialHistory(pagesOf(message("assistant", "過去の本文", { id: "m1" })));
  expect(saved[0]!.turnId).toBeUndefined();
  const elsewhere = at("t9", "m1", { role: "assistant", text: "", sequence: "51" });
  const merged = combineTrialHistory(saved, [elsewhere], boundary, "s1", false);
  expect(merged.map(item => item.id)).toEqual([saved[0]!.id, elsewhere.id]);
  expect(merged[0]!.text).toBe("過去の本文");
  // The same item of the same turn is still the same row.
  const known = projectTrialHistory(pagesOf(started("t9"), message("assistant", "過去の本文", { id: "m1" })));
  const same = combineTrialHistory(known, [elsewhere], boundary, "s1", false);
  expect(same.map(item => item.id)).toEqual([known[0]!.id]);
  expect(same[0]!.text).toBe("");
});

// ---------------------------------------------------------------- F1A3-25

it("F1A3-25 gives the same row back for the same saved row and the same live row when another turn's row changes", () => {
  const saved = projectTrialHistory(pagesOf(started("t1"), message("assistant", "旧い本文", { id: "m1" })));
  const corrected = at("t1", "m1", { role: "assistant", text: "訂正した本文", sequence: "51" });
  const other = (text: string) => at("t2", "x", { role: "assistant", text, complete: false, sequence: "60" });
  const first = combineTrialHistory(saved, [corrected, other("あ")], boundary, "s1", false);
  expect(first[0]!.text).toBe("訂正した本文");
  const second = combineTrialHistory(saved, [corrected, other("あい")], boundary, "s1", false);
  expect(second[0]).toBe(first[0]);
  // Another live row is another answer.
  const third = combineTrialHistory(saved, [{ ...corrected, text: "もう一度訂正" }, other("あい")], boundary, "s1", false);
  expect([third[0]!.text, third[0] === first[0]]).toEqual(["もう一度訂正", false]);
});

// ---------------------------------------------------------------- F1A3-21, F1A3-22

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

it("F1A3-21 drops the end of a turn from the table when later rows push its last row off the screen", () => {
  let state = reconcileTrialConversation(undefined, status(100));
  let sequence = 100;
  const next = (turn: string, fields: object) => { sequence += 1; state = applyTrialNotice(state, notice(sequence, turn, fields)); };
  next("T", { kind: "turnStarted" });
  next("T", { kind: "messageCompleted", itemId: "m", role: "assistant", text: "応答" });
  next("T", { kind: "turnCompleted", status: "completed" });
  expect(state.turnEnds).toEqual({ T: "completed" });
  next("U", { kind: "turnStarted" });
  for (let index = 0; index < 512; index++) next("U", { kind: "messageCompleted", itemId: "i" + index, role: "assistant", text: "x" });
  expect(state.items.some(item => item.id.startsWith('["T"'))).toBe(false);
  expect(Object.keys(state.turnEnds ?? {})).toEqual([]);
});

it("F1A3-22 does not read an unknown state word as a known one: inProgress2 does not shine, completed2 does not finish", () => {
  const words = ["inProgress2", "completed2", "failed2", "inProgress", "completed"];
  let state = reconcileTrialConversation(undefined, status(10, { activity: "turning", activeTurnId: "t1" }));
  words.forEach((word, index) => {
    state = applyTrialNotice(state, notice(11 + index, "t1", { kind: "subagent", itemId: "agent-" + index, action: "spawn", status: word, agents: ["x"] }));
  });
  const options = { turning: true, activeTurnId: "t1" };
  const seen = words.map((word, index) => {
    const item = state.items.find(row => row.id === JSON.stringify(["t1", "agent-" + index]))!;
    return [word, item.complete, trialToolFailed(item), trialToolRunning(item, options)];
  });
  expect(seen).toEqual([
    ["inProgress2", false, false, false], ["completed2", false, false, false], ["failed2", false, false, false],
    ["inProgress", false, false, true], ["completed", true, false, false],
  ]);
  // A tool of another kind whose state word is not known is not running either.
  const tool = at("t1", "run", { title: "コマンド", complete: false, tool: { kind: "command", command: "x", exitCode: null, status: "inProgress2", paths: [] } });
  expect(trialToolRunning(tool, options)).toBe(false);
});

// ---------------------------------------------------------------- F1A3-23

it("F1A3-23 puts the shine on the summary of a closed run of tools and on none of its hidden rows", () => {
  const rows = [at("t1", "run1", { title: "コマンド", complete: false, tool: { kind: "command", command: "npm test", exitCode: null, status: "inProgress", paths: [] } }),
    at("t1", "run2", { title: "コマンド", complete: false, tool: { kind: "command", command: "npm run build", exitCode: null, status: "inProgress", paths: [] } })];
  const view = (shown: boolean) => <TrialShineContext.Provider value={shown}>
    <TrialTranscript items={rows} omitted={false} history={[]} activeTurnId="t1" turning />
  </TrialShineContext.Provider>;
  act(() => root.render(view(true)));
  const work = () => fold("turn:")!.querySelector<HTMLElement>(".trial-fold__rows")!;
  const watched = () => FakeIntersection.all.reduce((sum, observer) =>
    sum + Array.from(observer.observed).filter(node => work().contains(node)).length, 0);
  expect(expanded("turn:")).toBe("false");
  expect(expanded("tools:")).toBe("false");
  expect(work().querySelectorAll(".trial-live-shine")).toHaveLength(0);
  expect(watched()).toBe(0);
  press("turn:");
  expect(work().querySelectorAll(".trial-live-shine")).toHaveLength(1);
  expect(fold("tools:")!.querySelectorAll(":scope > button .trial-live-shine")).toHaveLength(1);
  expect(watched()).toBe(1);
  // Only the visible summary inside the record subscribes, and covering the view pauses it.
  act(() => root.render(view(false)));
  expect(work().querySelectorAll(".trial-live-shine")).toHaveLength(1);
  expect(watched()).toBe(0);
  act(() => root.render(view(true)));
  expect(watched()).toBe(1);
  press("tools:");
  expect(work().querySelectorAll(".trial-live-shine")).toHaveLength(3);
  expect(watched()).toBe(3);
  press("turn:");
  expect(work().querySelectorAll(".trial-live-shine")).toHaveLength(0);
  expect(watched()).toBe(0);
});
