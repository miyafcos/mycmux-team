// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import type { AgentWireTabProjection, TrialAgent } from "../../src/lib/agentWireProduct";

const model = vi.hoisted(() => ({ entry: {} as Record<string, unknown> }));
vi.mock("../../src/stores/trialConversationStore", async original => ({
  ...await original<object>(),
  useTrialEntry: () => model.entry,
  useTrialConversationStore: (select: (s: { ready: boolean }) => unknown) => select({ ready: true }),
  watchTrialLogin: () => () => {},
  loadTrialHistory: vi.fn(),
}));

const tab: AgentWireTabProjection = {
  tabId: "follow-tab", allocation: "sample-allocation", activity: "ready", hasHistory: false,
  place: { workspaceId: "sample-space", paneId: "sample-pane" },
};
const resize = new Set<SizeChange>();
class SizeChange {
  targets = new Set<Element>();
  constructor(public deliver: ResizeObserverCallback) { resize.add(this); }
  observe(el: Element) { this.targets.add(el); }
  unobserve(el: Element) { this.targets.delete(el); }
  disconnect() { this.targets.clear(); resize.delete(this); }
}
let host: HTMLDivElement;
let root: Root;
let top: number;
let height: number;
let extent: number;
let hidden: boolean;
const list = () => host.querySelector<HTMLElement>(".trial-conversation__scroll")!;
const latest = () => [...host.querySelectorAll("button")].find(el => el.textContent === "最新へ");
const gap = () => list().scrollHeight - list().clientHeight - list().scrollTop;
const arrival = () => { expect(gap()).toBeLessThanOrEqual(1); expect(latest()).toBeUndefined(); };

function show(extra: Record<string, unknown> = {}, visible = true, agent: TrialAgent = "codex") {
  const item = { id: '["turn","text"]', position: "1", sequence: "1", role: "assistant",
    text: "受け取った返事 " + extent, title: "", details: [], complete: false, truncated: false };
  model.entry = { ownsLive: true, live: {
    items: [item], status: { activity: "turning", activeTurnId: "turn", pending: [], conversation: { subscriptionId: "sub" } },
  }, ...extra };
  act(() => root.render(<TrialConversation tab={{ ...tab, agent }} visible={visible} placement="dashboard" />));
}
function notify(target: Element) {
  act(() => {
    for (const observer of [...resize]) {
      if (observer.targets.has(target)) {
        observer.deliver([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry],
          observer as unknown as ResizeObserver);
      }
    }
  });
}
function scroll(value: number) {
  act(() => {
    list().scrollTop = value;
    list().dispatchEvent(new Event("scroll"));
  });
}
function search(query: string) {
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", SizeChange);
  height = 140;
  extent = 420;
  top = 0;
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.matches(".trial-conversation__scroll") ? height : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return this.matches(".trial-conversation__scroll") ? extent : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
    return this.matches(".trial-conversation__scroll") ? top : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    if (this.matches(".trial-conversation__scroll")) top = Math.min(Math.max(0, value), Math.max(0, extent - height));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resize.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["codex", "gemini", "grok", "claude"] as const)("opens a live %s conversation at its end and follows the growing reply", agent => {
  show({}, true, agent);
  arrival();
  extent += 77;
  show({}, true, agent);
  arrival();
});

it("stops on upward input before the next scroll event, then resumes by button or by scrolling down", () => {
  show();
  scroll(extent);
  act(() => { list().dispatchEvent(new WheelEvent("wheel", { deltaY: -12, bubbles: true })); });
  expect(latest()).toBeTruthy();
  const before = top;
  extent += 50;
  show();
  expect(top).toBe(before);
  scroll(91);
  extent += 50;
  show();
  expect(top).toBe(91);
  act(() => latest()!.click());
  arrival();
  act(() => { list().dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })); });
  scroll(100);
  expect(latest()).toBeTruthy();
  scroll(extent - height - 0.5);
  arrival();
  extent += 180;
  show();
  arrival();
});

it("follows changes to the Markdown, the work or timer row and the viewport, but leaves a reader alone", () => {
  show();
  scroll(extent);
  extent += 57;
  notify(list().querySelector("article")!);
  arrival();
  extent += 120;
  notify(list().querySelector(".trial-turn")!);
  arrival();
  height -= 36;
  notify(list());
  arrival();
  scroll(100);
  height -= 25;
  notify(list());
  expect(top).toBe(100);
  expect(latest()).toBeTruthy();
});

it("keeps the search hit in view when clearing the query and waits for an explicit jump to the latest reply", () => {
  show();
  arrival();
  const hit = list().querySelector("article")!;
  // jsdom has no layout. Model the search result scrolling the transcript up.
  hit.scrollIntoView = vi.fn(() => { list().scrollTop = 73; });
  search("受け取った返事");
  expect(hit.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  expect(hit.dataset.searchHit).toBe("true");
  expect(top).toBe(73);
  expect(latest()).toBeUndefined();
  search("");
  expect(top).toBe(73);
  expect(latest()).toBeTruthy();
  extent += 60;
  show();
  notify(list());
  expect(top).toBe(73);
  act(() => latest()!.click());
  arrival();
});

it("resumes following when a reader reaches the bottom during search", () => {
  show();
  scroll(54);
  expect(latest()).toBeTruthy();
  search("受け取った返事");
  scroll(extent - height - 0.5);
  search("");
  arrival();
  extent += 60;
  show();
  arrival();
});

it("preserves the reading position if the reply grew during search, and restores follow on visibility changes only when active", () => {
  show();
  scroll(extent);
  const original = top;
  search("該当しない言葉");
  extent += 80;
  show();
  notify(list());
  expect(top).toBe(original);
  search("");
  expect(top).toBe(original);
  expect(latest()).toBeTruthy();
  act(() => latest()!.click());
  arrival();
  show({}, false);
  const offscreen = top;
  extent += 120;
  show({}, false);
  notify(list());
  expect(top).toBe(offscreen);
  show();
  arrival();
  hidden = true;
  const minimized = top;
  extent += 100;
  notify(list());
  expect(top).toBe(minimized);
  hidden = false;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  arrival();
  scroll(64);
  show({}, false);
  extent += 85;
  show();
  act(() => { window.dispatchEvent(new Event("pageshow")); });
  expect(top).toBe(64);
  expect(latest()).toBeTruthy();
});

it("follows a newly accepted local send exactly once, not a draft change, failed send or ordinary update", () => {
  show();
  scroll(extent);
  scroll(100);
  show({ draft: "新しい指示", busy: true });
  show({ draft: "新しい指示", error: "送信できませんでした。" });
  show({ draft: "" });
  expect(top).toBe(100);
  const acceptedSend = Symbol();
  show({ acceptedSend, draft: "" });
  arrival();
  scroll(72);
  extent += 80;
  show({ acceptedSend });
  expect(top).toBe(72);
  show({ acceptedSend: Symbol() });
  arrival();
});
