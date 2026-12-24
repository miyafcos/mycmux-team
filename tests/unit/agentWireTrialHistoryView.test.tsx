// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";

const model = vi.hoisted(() => ({ entry: {} as Record<string, unknown>, load: vi.fn() }));
vi.mock("../../src/stores/trialConversationStore", async original => ({
  ...await original<object>(),
  useTrialEntry: () => model.entry,
  useTrialConversationStore: (select: (s: { ready: boolean }) => unknown) => select({ ready: true }),
  watchTrialLogin: () => () => {},
  loadTrialHistory: model.load,
}));

const tab: AgentWireTabProjection = {
  tabId: "history-tab", allocation: "sample-allocation", activity: "stopped", hasHistory: true,
  place: { workspaceId: "sample-space", paneId: "sample-pane" },
};
const message = (content: string, role = "assistant") => ({
  type: "response_item", payload: { type: "message", role, content, turn_id: "turn" },
});
function page(offset: number, rows: object[]) {
  const start = String(offset);
  const records = rows.map(row => {
    const at = offset;
    offset += new TextEncoder().encode(JSON.stringify(row) + "\n").length;
    return { start: String(at), end: String(offset), row };
  });
  return { start, records };
}
const earlier = page(0, [message("前の指示", "user"), message("前の返事")]);
const latest = page(Number(earlier.records.at(-1)!.end), [
  message("新しい指示", "user"), message("見ていた返事"), message("その次の指示", "user"), message("最新の返事"),
]);
const history = (...pages: ReturnType<typeof page>[]) => ({
  pages, next: "9000", boundary: { fixedEnd: "9000", liveAfter: "0", subscriptionId: "saved" },
});
let root: Root;
let host: HTMLDivElement;
const list = () => host.querySelector<HTMLElement>(".trial-conversation__scroll")!;
const button = (name: string) => [...host.querySelectorAll("button")].find(el => el.textContent === name);
const row = (text: string) => [...list().querySelectorAll("article")].find(el => el.textContent?.includes(text))!;
function show(change: Record<string, unknown>, visible = true, agent: AgentWireTabProjection["agent"] = "codex") {
  model.entry = { stopped: true, hasHistory: true, ...change };
  act(() => root.render(<TrialConversation tab={{ ...tab, agent }} visible={visible} placement="dashboard" />));
}
function scroll(top: number) {
  act(() => {
    list().scrollTop = top;
    list().dispatchEvent(new Event("scroll"));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  model.load.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows loading or a specific reason and one retry, never the old forward or rewind buttons", () => {
  show({ historyLoading: true });
  expect(host.textContent).toContain("読み込んでいます");
  expect(host.textContent).not.toMatch(/保存された履歴を読む|履歴の続きを読む|履歴を先頭から読み直す/);
  const reason = "会話の記録が見つかりません。";
  show({ historyError: reason });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(reason);
  act(() => button("もう一度読む")!.click());
  expect(model.load.mock.calls).toEqual([[tab.tabId, "restart"]]);
  show({ history: history(latest), historyChanged: true, historyError: reason });
  expect(row("最新の返事")).toBeTruthy();
  expect(host.textContent).not.toMatch(/履歴を先頭から読み直す|前の会話を読む/);
  act(() => button("もう一度読む")!.click());
  expect(model.load.mock.calls).toEqual([[tab.tabId, "restart"], [tab.tabId, "restart"]]);
});

it("keeps the latest page on a previous-page error, and retries only that page in a read-only conversation", () => {
  const previous = { history: history(latest), legacyCodex: {} };
  show(previous);
  expect(row("最新の返事")).toBeTruthy();
  expect(button("会話を続ける")).toBeUndefined();
  const more = button("前の会話を読む")!;
  expect(list().contains(more)).toBe(true);
  act(() => more.click());
  expect(model.load.mock.calls).toEqual([[tab.tabId, "previous"]]);
  show({ ...previous, historyLoading: true });
  expect(row("最新の返事")).toBeTruthy();
  scroll(0);
  show({ ...previous, historyError: "前の会話を読み込めませんでした。" });
  expect(row("最新の返事")).toBeTruthy();
  scroll(0);
  expect(model.load).toHaveBeenCalledTimes(1);
  act(() => button("もう一度読む")!.click());
  expect(model.load.mock.calls).toEqual([[tab.tabId, "previous"], [tab.tabId, "previous"]]);
});

function modelViewport() {
  // Model an actual viewport. The toolbar disappears at offset zero, and the new tail
  // changes scrollHeight independently of the prepend, so height delta alone is wrong.
  const articles = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(":scope > article")];
  const toolbar = (el: HTMLElement) => el.querySelector(".trial-conversation__history") ? 40 : 0;
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.matches(".trial-conversation__scroll") ? 130 : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".trial-conversation__scroll") ? toolbar(this) + 90 * articles(this).length : 0;
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".trial-conversation__scroll")) return new DOMRect(0, 20, 360, 130);
    const el = this.parentElement;
    if (el?.matches(".trial-conversation__scroll") && this.matches("article")) {
      return new DOMRect(0, 20 + toolbar(el) + 90 * articles(el).indexOf(this) - el.scrollTop, 360, 90);
    }
    return new DOMRect();
  });
}

it.each([
  { state: "covered", reading: false }, { state: "minimized", reading: false },
  { state: "covered", reading: true }, { state: "minimized", reading: true },
])("keeps the scroll intent when a reply grows and history arrives while $state (reading=$reading)", ({ state, reading }) => {
  modelViewport();
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const replies = Array.from({ length: 10 }, (_, i) => ({
    id: "live-" + i, text: "live reply " + i, role: "assistant", title: "", details: [],
    position: String(i + 1), sequence: String(i + 1), complete: true, truncated: false,
  }));
  const bottom = () => list().scrollHeight - list().clientHeight;
  const initial = { savedRows: replies.slice(0, 6) };
  show(initial);
  scroll(reading ? 120 : bottom());
  const previous = list().scrollTop;
  const offset = () => row("live reply 1").getBoundingClientRect().top;
  const anchor = offset();

  // Keep a real viewport behind the dashboard. Minimizing leaves the pane visible
  // to React but suppresses alignment until the document becomes visible again.
  hidden = state === "minimized";
  const visible = state !== "covered";
  show(initial, visible);
  const grown = { savedRows: replies.slice(0, 9) };
  show(grown, visible);
  expect(list().scrollTop).toBeLessThan(bottom());
  show({ ...grown, historyLoading: true }, visible);
  const loaded = { ...grown, history: history(latest) };
  show(loaded, visible);
  if (reading) expect(offset()).toBeCloseTo(anchor);
  else expect.soft(list().scrollTop).toBe(previous);

  hidden = false;
  if (visible) act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  else show(loaded);
  for (const rows of [grown.savedRows, replies]) {
    show({ ...loaded, savedRows: rows });
    if (reading) {
      expect(offset()).toBeCloseTo(anchor);
      expect(button("最新へ")).toBeTruthy();
    } else {
      expect(list().scrollTop).toBeGreaterThanOrEqual(bottom());
      expect(button("最新へ")).toBeUndefined();
    }
  }
});

it("holds a live reading position through disconnect, resume and a fully overlapping earlier page", () => {
  modelViewport();
  const savedRows = Array.from({ length: 8 }, (_, i) => ({
    id: JSON.stringify(["turn", "id-" + i]), text: "reply " + i, role: "assistant" as const, title: "", details: [],
    position: String(i + 1), sequence: String(i + 1), complete: true, truncated: false,
  }));
  const messages = savedRows.map((item, i) => ({ type: "response_item",
    payload: { type: "message", role: item.role, content: item.text, id: "id-" + i, turn_id: "turn" } }));
  const first = page(0, messages.slice(0, 4));
  const last = page(Number(first.records.at(-1)!.end), messages.slice(4));
  show({ savedRows });
  scroll(118);
  const offset = () => row("reply 1").getBoundingClientRect().top;
  const top = offset();
  show({ savedRows, historyLoading: true });
  expect.soft(offset()).toBeCloseTo(top);
  show({ savedRows, history: history(last) });
  expect(list().querySelectorAll("article")).toHaveLength(8);
  expect(offset()).toBeCloseTo(top);
  show({ savedRows, history: history(last), stopped: false });
  expect(offset()).toBeCloseTo(top);
  show({ savedRows, history: history(first, last), stopped: false });
  expect(offset()).toBeCloseTo(top);
  expect(list().querySelectorAll("article")).toHaveLength(8);
  expect(button("前の会話を読む")).toBeUndefined();
});

it("opens at the end, then preserves the visible row across a prepend even when a new reply also arrived", () => {
  modelViewport();
  show({ historyLoading: true });
  show({ history: history(latest) });
  expect(list().scrollTop).toBeGreaterThanOrEqual(list().scrollHeight - list().clientHeight);
  scroll(90);
  expect(model.load).not.toHaveBeenCalled();
  scroll(0);
  expect(model.load.mock.calls).toEqual([[tab.tabId, "previous"]]);
  show({ history: history(latest), historyLoading: true });
  scroll(153);
  const reading = row("見ていた返事");
  const offset = reading.getBoundingClientRect().top;
  const live = { id: "fresh", position: "1", sequence: "1", role: "assistant", title: "", text: "追記", details: [], complete: true, truncated: false };
  show({ history: history(earlier, latest), savedRows: [live] });
  expect(row("前の返事")).toBeTruthy();
  expect(row("追記")).toBeTruthy();
  expect(row("見ていた返事")).toBe(reading);
  expect(reading.getBoundingClientRect().top).toBeCloseTo(offset);
  expect(button("前の会話を読む")).toBeUndefined();
  scroll(0);
  expect(model.load).toHaveBeenCalledTimes(1);
});

it("reads upwards from a short page only when visible, without requesting twice while loading", () => {
  const wheel = () => act(() => { list().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -5 })); });
  show({ history: history(latest) }, false);
  wheel();
  expect(model.load).not.toHaveBeenCalled();
  show({ history: history(latest) });
  wheel();
  show({ history: history(latest), historyLoading: true });
  wheel();
  expect(model.load.mock.calls).toEqual([[tab.tabId, "previous"]]);
});

it("counts saved commands and file changes when no duration is available, preserving measured time when known", () => {
  const saved = history(page(0, [
    message("指示", "user"),
    { type: "response_item", payload: { type: "function_call", turn_id: "turn", call_id: "tool", name: "exec_command", arguments: "example" } },
    { type: "event_msg", payload: { type: "patch_apply_end", turn_id: "turn", success: true,
      changes: { "sample.txt": { type: "add", content: "example" } } } },
    message("返事"),
  ]));
  show({ history: saved });
  const toggle = button("作業 2 件")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(list().querySelector("[data-reply-elapsed]")).toBeNull();
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(list().querySelectorAll('article[data-trial-role="detail"]')).toHaveLength(2);
  show({ history: saved, turnTimes: { turn: { start: 1_000, end: 7_000 } } });
  expect(button("かかった時間 6秒")).toBeTruthy();
});

it("leaves the ACP saved rows and their work labels alone", () => {
  const base = { title: "", details: [], complete: true, truncated: false, sequence: "1" };
  show({ savedRows: [
    { ...base, id: "answer", position: "1", role: "assistant", text: "前の画面の返事" },
    { ...base, id: "step", position: "2", role: "detail", title: "ファイルの変更", text: "sample" },
  ] }, true, "gemini");
  expect(row("前の画面の返事")).toBeTruthy();
  expect(button("作業の記録")).toBeTruthy();
  expect(button("前の会話を読む")).toBeUndefined();
  expect(button("もう一度読む")).toBeUndefined();
});
