// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { watchNightReading } from "../../src/lib/hanabiReading";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const rect = (left: number, top: number, width: number, height: number) => ({
  left, right: left + width, top, bottom: top + height, width, height,
} as DOMRect);

it("protects all visible terminals, messages and composers without measuring on every frame", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect(10, 20, 1400, 900));
  root.innerHTML = `<div data-hanabi-terminal-surface></div>
    <div class="cmux-dashboard-chat"><div class="cmux-dashboard-msg"></div></div>
    <div aria-hidden="true"><div class="message"></div></div>
    <div class="input"></div><div class="cmux-composer-shell"></div>`;
  const nodes = root.querySelectorAll("div");
  const calls = [...nodes].map((node, i) => vi.spyOn(node, "getBoundingClientRect")
    .mockReturnValue(rect(10 + i * 120, 80, 90, 190)));
  const reading = watchNightReading(root, root);
  const initial = reading.read();
  expect(initial.map(r => r.left)).toEqual([0, 120, 600, 720]);
  expect(initial[0]).toEqual({ left: 0, top: 60, right: 90, bottom: 250 });
  expect(calls[2]).not.toHaveBeenCalled();
  for (let i = 0; i < 60; i++) expect(reading.read()).toBe(initial);
  nodes[0].append(document.createElement("span"));
  nodes[1].append(document.createElement("div"));
  await tick();
  expect(reading.read()).toBe(initial);
  expect(calls[0]).toHaveBeenCalledTimes(1);
  nodes[3].setAttribute("aria-hidden", "false");
  await tick();
  expect(reading.read().map(r => r.left)).toEqual([0, 120, 480, 600, 720]);
  calls[4].mockReturnValue(rect(515, 185, 90, 190));
  window.dispatchEvent(new Event("mycmux:workspace-visibility-change"));
  expect(reading.read()[2].left).toBe(505);
  nodes[5].setAttribute("hidden", "");
  calls[5].mockReturnValue(rect(0, 0, 0, 0));
  await tick();
  expect(reading.read()).toHaveLength(4);
  expect(reading.terminals).toHaveLength(1);
  expect(reading.text).toHaveLength(3);
  nodes[0].setAttribute("data-terminal-pane-hidden", "");
  await tick();
  expect(reading.read()).toHaveLength(3);
  expect(reading.terminals).toHaveLength(0);
  nodes[0].removeAttribute("data-terminal-pane-hidden");
  await tick();
  const cached = reading.read();
  expect(cached).toHaveLength(4);
  expect(reading.terminals[0]).toBe(cached[0]);
  reading.dispose();
  window.dispatchEvent(new Event("mycmux:workspace-visibility-change"));
  nodes[3].setAttribute("aria-hidden", "true");
  await tick();
  expect(reading.read()).toBe(cached);
});

it("keeps the centered archive column quiet at every scroll offset while using the actual gutters", async () => {
  const root = document.createElement("main");
  root.className = "terminal-transcript-panel--tab";
  root.innerHTML = `<div class="cmux-archive-log"><div class="cmux-archive-row"></div></div>
    <div class="agent-tab-live-strip"></div><div class="agent-tab-conversation-question"></div>`;
  document.body.append(root);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect(0, 0, 1280, 800));
  const [archive, row, strip, question] = root.querySelectorAll("div");
  vi.spyOn(archive, "getBoundingClientRect").mockReturnValue(rect(0, 50, 1280, 570));
  const measure = vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(260, -60, 760, 158));
  vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(rect(260, 620, 760, 35));
  vi.spyOn(question, "getBoundingClientRect").mockReturnValue(rect(260, 655, 760, 65));
  const reading = watchNightReading(root, root);
  const bands = reading.read();
  expect(bands).toHaveLength(3);
  expect(bands[0]).toEqual({ left: 260, right: 1020, top: 50, bottom: 620 });
  archive.dispatchEvent(new Event("scroll"));
  archive.append(document.createElement("div"));
  await tick();
  expect(reading.read()).toBe(bands);
  expect(measure).toHaveBeenCalledTimes(1);
  measure.mockReturnValue(rect(0, 0, 0, 0));
  reading.invalidate();
  expect(reading.read()[0]).toEqual({ left: 0, right: 1280, top: 50, bottom: 620 });
  reading.dispose();
});

it.each([
  ["cmux-archive-log", "cmux-archive-row"],
  ["cmux-dashboard-chat", "cmux-dashboard-msg"],
])("notices the first asynchronous row in %s without following output", async (logClass, rowClass) => {
  const root = document.createElement("main");
  root.className = "terminal-transcript-panel--tab";
  const log = document.createElement("div");
  log.className = logClass;
  document.body.append(root);
  root.append(log);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect(0, 0, 1440, 900));
  vi.spyOn(log, "getBoundingClientRect").mockReturnValue(rect(100, 40, 1280, 640));
  const reading = watchNightReading(root, root);
  expect(reading.read()[0].left).toBe(100);
  const first = document.createElement("div");
  first.className = rowClass;
  const calls = vi.spyOn(first, "getBoundingClientRect").mockReturnValue(rect(360, 500, 760, 150));
  log.append(first);
  await tick();
  const after = reading.read();
  expect(after).toEqual([{ left: 360, right: 1120, top: 40, bottom: 680 }]);
  log.append(first.cloneNode());
  first.append("more");
  await tick();
  expect(reading.read()).toBe(after);
  expect(calls).toHaveBeenCalledTimes(1);
  reading.dispose();
});
