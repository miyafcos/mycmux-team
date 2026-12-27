// @vitest-environment jsdom
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  disposeSelectionCopyListener,
  markTerminalSearchSelection,
  registerSelectionCopyListener,
} from "../../src/components/terminal/terminalSelectionCopy";

vi.mock("../../src/components/terminal/terminalFocusHelpers", () => ({
  isActiveTerminalInputTarget: () => false,
  refocusActiveTerminalIfNeeded: vi.fn(),
  focusTerminalSoon: vi.fn(),
}));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }) },
}));

/** xterm 6.0.0: a press drops the old range, and only the document's mouseup reports a range that differs from the last one. */
function fakeXterm() {
  const element = document.body.appendChild(document.createElement("div"));
  const listeners = new Set<() => void>();
  let range = "";
  let reported = "";
  let dragged = "";
  const report = () => {
    if (range === reported) return;
    reported = range;
    listeners.forEach((listener) => listener());
  };
  const release = () => {
    document.removeEventListener("mouseup", release);
    range = dragged;
    report();
  };
  element.addEventListener("mousedown", () => {
    range = "";
    document.addEventListener("mouseup", release);
  });
  const term = {
    element,
    getSelection: () => range,
    hasSelection: () => range !== "",
    onSelectionChange(listener: () => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  } as unknown as Terminal;
  const send = (type: string) => element.dispatchEvent(new MouseEvent(type, { button: 0, bubbles: true }));
  return {
    term,
    async drag(text: string) {
      dragged = text;
      send("pointerdown");
      send("mousedown");
      await vi.advanceTimersByTimeAsync(10);
      range = text;
      send("pointerup");
      send("mouseup");
      await vi.advanceTimersByTimeAsync(10);
    },
    find(text: string) {
      range = text;
      report();
      markTerminalSearchSelection(term);
    },
  };
}

const writeText = vi.fn().mockResolvedValue(undefined);
let xterm: ReturnType<typeof fakeXterm>;

beforeEach(() => {
  vi.useFakeTimers();
  writeText.mockClear();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  xterm = fakeXterm();
  registerSelectionCopyListener(xterm.term, "terminal-drag");
});
afterEach(() => {
  disposeSelectionCopyListener(xterm.term);
  xterm.term.element?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("copies the very first drag when it is released", async () => {
  await xterm.drag("first words");
  expect(writeText).toHaveBeenCalledExactlyOnceWith("first words");
});

it("copies the first drag after a search, even over the match itself", async () => {
  xterm.find("match");
  await xterm.drag("other words");
  expect(writeText.mock.calls).toEqual([["other words"]]);
  xterm.find("match");
  await xterm.drag("match");
  expect(writeText.mock.calls).toEqual([["other words"], ["match"]]);
});

it("copies the same range again but nothing on a plain click", async () => {
  await xterm.drag("same words");
  await xterm.drag("same words");
  expect(writeText).toHaveBeenCalledTimes(2);
  await xterm.drag("");
  await xterm.drag("");
  expect(writeText).toHaveBeenCalledTimes(2);
});
