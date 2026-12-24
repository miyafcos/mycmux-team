// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReplyElapsed } from "../../src/components/dashboard/ReplyElapsed";

let host: HTMLDivElement;
let root: Root;
const start = Date.UTC(2026, 11, 22, 10);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(start);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tick(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}

it("changes units at exact minute and hour boundaries and never schedules a completed reply", () => {
  for (const [seconds, label] of [
    [0, "0秒"], [9, "9秒"], [59, "59秒"], [60, "1分00秒"], [65, "1分05秒"],
    [3599, "59分59秒"], [3600, "1時間00分"], [3779, "1時間02分"],
  ] as const) {
    act(() => root.render(<ReplyElapsed timing={{ start, end: start + seconds * 1_000 + 999 }} />));
    expect(host.textContent).toBe(" " + label);
    const stamp = host.querySelector<HTMLElement>("[data-reply-elapsed]")!;
    expect(stamp.getAttribute("aria-hidden")).toBe("true");
    expect(stamp.style.fontVariantNumeric).toBe("tabular-nums");
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("subtracts both the open approval wait and the accumulated waits from working time", () => {
  act(() => root.render(<ReplyElapsed timing={{ start }} />));
  tick(9_000);
  expect(host.textContent).toBe(" 9秒");
  act(() => root.render(<ReplyElapsed timing={{ start, pausedAt: start + 9_000 }} />));
  expect(vi.getTimerCount()).toBe(0);
  tick(55_000);
  expect(host.textContent).toBe(" 9秒");
  act(() => root.render(<ReplyElapsed timing={{ start, pausedMs: 55_000 }} />));
  tick(3_000);
  expect(host.textContent).toBe(" 12秒");
  act(() => root.render(<ReplyElapsed timing={{ start, end: start + 90_000, pausedMs: 76_000 }} />));
  expect(host.textContent).toBe(" 14秒");
  expect(vi.getTimerCount()).toBe(0);
});

it("catches up from the start after sleep, a hidden column and a minimized window", () => {
  const show = (visible: boolean) => act(() => root.render(<ReplyElapsed timing={{ start }} visible={visible} />));
  show(true);
  expect(host.textContent).toBe(" 0秒");
  vi.setSystemTime(start + 64_000);
  tick(1_000);
  expect(host.textContent).toBe(" 1分05秒");
  show(false);
  expect(vi.getTimerCount()).toBe(0);
  tick(4_000);
  expect(host.textContent).toBe(" 1分05秒");
  show(true);
  expect(host.textContent).toBe(" 1分09秒");
  const hidden = vi.spyOn(document, "hidden", "get");
  hidden.mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(vi.getTimerCount()).toBe(0);
  tick(50_000);
  expect(host.textContent).toBe(" 1分09秒");
  hidden.mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(host.textContent).toBe(" 1分59秒");
  tick(1_000);
  expect(host.textContent).toBe(" 2分00秒");
});

it("stops the clock outside the viewport and rechecks the wall clock on return", () => {
  let notify!: IntersectionObserverCallback;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe() {}
    disconnect = disconnect;
  });
  act(() => root.render(<ReplyElapsed timing={{ start }} />));
  const visible = (isIntersecting: boolean) => act(() => {
    notify([{ isIntersecting, target: host.firstElementChild } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
  visible(true);
  tick(2_000);
  visible(false);
  expect(vi.getTimerCount()).toBe(0);
  tick(6_000);
  expect(host.textContent).toBe(" 2秒");
  visible(true);
  expect(host.textContent).toBe(" 8秒");
  act(() => root.render(<ReplyElapsed />));
  expect(disconnect).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not invent a start on reopening and never wraps an invalid duration", () => {
  for (const timing of [undefined, {}, { end: start }, { start: NaN }, { start, end: start - 1 },
    { start, end: start + 1_000, pausedMs: -1 }, { start, end: Infinity }]) {
    act(() => root.render(<ReplyElapsed timing={timing} />));
    expect(host.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  }
  act(() => root.render(<ReplyElapsed timing={{ start }} />));
  tick(9_000);
  vi.setSystemTime(start - 30_000);
  tick(1_000);
  expect(host.textContent).toBe(" 9秒");
  vi.setSystemTime(start + 12_000);
  tick(1_000);
  expect(host.textContent).toBe(" 13秒");
});

it("schedules the next visible boundary even when a reply started partway through a second", () => {
  vi.setSystemTime(start + 12_955);
  act(() => root.render(<ReplyElapsed timing={{ start: start + 310, pausedMs: 110 }} />));
  expect(host.textContent).toBe(" 12秒");
  tick(464);
  expect(host.textContent).toBe(" 12秒");
  tick(1);
  expect(host.textContent).toBe(" 13秒");
  vi.setSystemTime(start + 3_599_930);
  act(() => root.render(<ReplyElapsed timing={{ start }} />));
  tick(70);
  expect(host.textContent).toBe(" 1時間00分");
  act(() => vi.advanceTimersToNextTimer());
  expect(Date.now()).toBe(start + 3_660_000);
  expect(host.textContent).toBe(" 1時間01分");
});

it("does not accumulate fifteen milliseconds of callback delay on every tick", () => {
  const now = Date.now.bind(Date);
  let delay = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now() + delay);
  vi.setSystemTime(start + 865);
  act(() => root.render(<ReplyElapsed timing={{ start }} />));
  for (let second = 1; second <= 50; second++) {
    delay += 15;
    act(() => vi.advanceTimersToNextTimer());
    expect(host.textContent).toBe(" " + second + "秒");
  }
  expect(Date.now() - start).toBe(50_015);
});

it("realigns after forty seconds hidden instead of waiting another whole second", () => {
  vi.setSystemTime(start + 12_745);
  const show = (visible: boolean) => act(() => root.render(<ReplyElapsed timing={{ start }} visible={visible} />));
  show(true);
  show(false);
  expect(vi.getTimerCount()).toBe(0);
  tick(40_000);
  show(true);
  expect(host.textContent).toBe(" 52秒");
  tick(254);
  expect(host.textContent).toBe(" 52秒");
  tick(1);
  expect(host.textContent).toBe(" 53秒");
});
