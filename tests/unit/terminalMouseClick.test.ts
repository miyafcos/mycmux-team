// @vitest-environment jsdom
import type { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as terminalCache from "../../src/components/terminal/terminalCache";
import {
  attachTerminalClick,
  attachTerminalWheelScroll,
  stripTerminalMouseModeControlSequencesForResync as resync,
  stripTerminalMouseModeControlSequencesForSession as output,
} from "../../src/components/terminal/terminalMouseInputFilter";

const session = "click-test";
const enable = "\x1b[?1000;1006h";
const disable = "\x1b[?1000;1006l";
let detach: () => void;

function setup() {
  const element = document.createElement("div");
  element.innerHTML = `<div class="xterm-scrollable-element">
    <div class="xterm-screen"><canvas></canvas></div>
    <div class="scrollbar vertical"><div class="slider"></div></div>
  </div>`;
  const overlay = document.createElement("button");
  document.body.append(element, overlay);
  const screen = element.querySelector<HTMLElement>(".xterm-screen")!;
  const canvas = screen.querySelector("canvas")!;
  const slider = element.querySelector<HTMLElement>(".slider")!;
  element.getBoundingClientRect = () => new DOMRect(30, 20, 815, 480);
  screen.getBoundingClientRect = () => new DOMRect(30, 20, 800, 480);
  const active = { type: "alternate" as "normal" | "alternate" };
  const hasSelection = vi.fn(() => false);
  type Rows = { start: number; end: number };
  let invalidate!: (range?: Rows) => void;
  let paint!: (range: Rows) => void;
  let resize!: () => void;
  const grid = {
    element, cols: 80, rows: 24, buffer: { active }, hasSelection, scrollLines: vi.fn(),
    _core: { _inputHandler: { onRequestRefreshRows(listener: typeof invalidate) {
      invalidate = listener; return { dispose() {} };
    } } },
    onRender(listener: typeof paint) { paint = listener; return { dispose() {} }; },
    onResize(listener: typeof resize) { resize = listener; return { dispose() {} }; },
  };
  const term = grid as unknown as Terminal;
  const send = vi.fn();
  const stopClick = attachTerminalClick(term, session, () => 1, send);
  paint({ start: 0, end: grid.rows - 1 });
  const stopWheel = attachTerminalWheelScroll(element, term, session, false);
  detach = () => { stopClick(); stopWheel(); };

  function pointer(type: string, init: PointerEventInit = {}, target: HTMLElement = canvas) {
    return target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 7, pointerType: "mouse", isPrimary: true,
      button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: 155, clientY: 119, ...init,
    }));
  }
  function wheel(clientX = 155, clientY = 119) {
    canvas.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40, clientX, clientY }));
  }
  return { active, hasSelection, pointer, screen, slider, overlay, send, grid, wheel, invalidate, paint, resize };
}

afterEach(() => {
  detach();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  output(session, disable);
  output("another-session", disable);
});

describe("mouse reporting controls", () => {
  it.each([
    ["encoding only", "\x1b[?1006h", 0],
    ["tracking resumed", enable + "\x1b[?1000l\x1b[?1002h", 1],
    ["SGR pixels", enable + "\x1b[?1016h", 0],
    ["X10 press only", "\x1b[?9;1006h", 0],
    ["any motion", "\x1b[?1003;1006h", 1],
    ["X10 replaced VT200", enable + "\x1b[?9h", 0],
    ["pixel mode reset", enable + "\x1b[?1016h\x1b[?1016l", 0],
    ["cells restored", enable + "\x1b[?1016h\x1b[?1006h", 1],
    ["tracking survives encoding reset", enable + "\x1b[?1006l\x1b[?1006h", 1],
  ] as const)("uses independent tracking and encoding for %s", (_label, controls, count) => {
    const { pointer, send } = setup();
    expect(output(session, controls)).toBe("");
    pointer("pointerdown");
    pointer("pointerup");
    expect(send).toHaveBeenCalledTimes(count);
  });

  it("forwards RIS to xterm and drops pre-reset permissions and presses", () => {
    const { pointer, send } = setup();
    output(session, enable);
    pointer("pointerdown");
    expect(output(session, "\x1b")).toBe("");
    expect(output(session, "c\x1b[?1006h")).toBe("\x1bc");
    pointer("pointerup");
    pointer("pointerdown");
    pointer("pointerup");
    output(session, "\x1b[?1000h");
    pointer("pointerdown");
    output(session, disable + enable);
    pointer("pointerup");
    expect(send).not.toHaveBeenCalled();
    pointer("pointerdown");
    output(session, "ordinary redraw" + enable);
    pointer("pointerup");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    ["same tracking sequence", "", 1],
    ["tracking disabled", "\x1b[?1003l", 0],
    ["encoding disabled", "\x1b[?1006l", 0],
    ["press only", "\x1b[?9h", 0],
    ["pixels", "\x1b[?1016h", 0],
    ["press only inside a combined request", "\x1b[?9;1003h", 0],
    ["pixels inside a combined request", "\x1b[?1016;1006h", 0],
    ["full reset", "\x1bc", 0],
  ] as const)("preserves a press only across uninterrupted cell tracking: %s", (_label, interruption, count) => {
    const { pointer, send } = setup();
    const redraw = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h";
    output(session, redraw);
    pointer("pointerdown");
    output(session, interruption + redraw.slice(0, 13));
    output(session, redraw.slice(13));
    pointer("pointerup");
    expect(send).toHaveBeenCalledTimes(count);
    pointer("pointerdown");
    pointer("pointerup");
    expect(send).toHaveBeenCalledTimes(count + 1);
  });

  it("cancels a press if the final tracking protocol has changed", () => {
    const { pointer, send } = setup();
    output(session, enable);
    pointer("pointerdown");
    output(session, "\x1b[?1002h");
    pointer("pointerup");
    expect(send).not.toHaveBeenCalled();
  });

  it("allows split snapshot controls to change clicks without changing legacy wheel permissions", () => {
    const { pointer, send, wheel, grid } = setup();
    const write = vi.spyOn(terminalCache, "chunkedWrite").mockImplementation(() => {});
    expect(resync(session, "a\x1b[?1000;10")).toBe("a");
    expect(output(session, "0")).toBe("");
    expect(output(session, "6hb")).toBe("b");
    pointer("pointerdown");
    pointer("pointerup");
    wheel();
    expect(send).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(grid.scrollLines).toHaveBeenCalledWith(1);

    output(session, enable + "\x1b[?1000;");
    expect(resync(session, "1006l")).toBe("");
    pointer("pointerdown");
    pointer("pointerup");
    wheel();
    expect(send).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledExactlyOnceWith(session, "\x1b[<65;13;5M");
  });
});

describe("xterm click gestures", () => {
  it("only unlocks rows that have actually rendered since their last invalidation", () => {
    const { pointer, send, invalidate, paint } = setup();
    output(session, enable);
    const click = () => { pointer("pointerdown"); pointer("pointerup"); };
    invalidate();
    paint({ start: 0, end: 3 });
    paint({ start: 5, end: 23 });
    click();
    expect(send).not.toHaveBeenCalled();
    paint({ start: 4, end: 4 });
    pointer("pointerdown");
    invalidate({ start: 5, end: 6 });
    pointer("pointerup");
    expect(send).toHaveBeenCalledOnce();
    invalidate({ start: 4, end: 4 });
    pointer("pointerdown");
    paint({ start: 4, end: 4 });
    pointer("pointerup");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([1, 2, 3, 4])("accepts %ipx of motion across a painted row boundary", delta => {
    const { pointer, send } = setup();
    output(session, enable);
    pointer("pointerdown");
    pointer("pointermove", { clientY: 119 + delta });
    pointer("pointerup", { clientY: 119 + delta });
    expect(send).toHaveBeenCalledExactlyOnceWith("\x1b[<0;13;6M\x1b[<0;13;6m");
  });

  it("rejects crossing into an unpainted row even by one pixel", () => {
    const { pointer, send, invalidate } = setup();
    output(session, enable);
    pointer("pointerdown");
    invalidate({ start: 5, end: 5 });
    pointer("pointerup", { clientY: 120 });
    expect(send).not.toHaveBeenCalled();
  });

  it("cancels when rows, columns, or the screen rectangle change under a stationary pointer", () => {
    const { pointer, screen, send, grid } = setup();
    output(session, enable);
    pointer("pointerdown");
    grid.cols++;
    pointer("pointerup");
    pointer("pointerdown");
    grid.rows++;
    pointer("pointerup");
    pointer("pointerdown");
    screen.getBoundingClientRect = () => new DOMRect(30, 20, 780, 480);
    pointer("pointerup");
    expect(send).not.toHaveBeenCalled();
    pointer("pointerdown");
    pointer("pointerup");
    expect(send).toHaveBeenCalledOnce();
  });

  it("maps exact column and row boundaries to the next cell and preserves off-boundary wheel reports", () => {
    const { pointer, screen, send, grid, wheel, resize, paint } = setup();
    const write = vi.spyOn(terminalCache, "chunkedWrite").mockImplementation(() => {});
    grid.cols = grid.rows = 100;
    resize();
    paint({ start: 0, end: grid.rows - 1 });
    grid.element.getBoundingClientRect = screen.getBoundingClientRect = () => new DOMRect(30, 20, 1000, 1000);
    output(session, enable);
    for (const offset of [289.999, 290, 290.001]) {
      const point = { clientX: 30 + offset, clientY: 20 + offset };
      pointer("pointerdown", point);
      pointer("pointerup", point);
      wheel(point.clientX, point.clientY);
    }
    expect(send.mock.calls.flat()).toEqual([
      "\x1b[<0;29;29M\x1b[<0;29;29m", "\x1b[<0;30;30M\x1b[<0;30;30m", "\x1b[<0;30;30M\x1b[<0;30;30m",
    ]);
    expect(write.mock.calls.map(([, data]) => data)).toEqual(["\x1b[<65;29;29M", "\x1b[<65;30;30M", "\x1b[<65;30;30M"]);
    // Compare with the old calculation across all off-boundary integer positions.
    for (let x = 1; x < 1000; x++) {
      if (x % 10 === 0) continue;
      const y = 1000 - x;
      wheel(30 + x, 20 + y);
      const col = Math.floor(x / 1000 * 100) + 1;
      const row = Math.floor(y / 1000 * 100) + 1;
      expect(write).toHaveBeenLastCalledWith(session, `\x1b[<65;${col};${row}M`);
    }
  });

  it("waits for release and observes both events without consuming focus or selection input", () => {
    const { pointer, send } = setup();
    expect(output(session, "a\x1b[?1000h\x1b[?10")).toBe("a");
    expect(output(session, "06hb")).toBe("b");
    expect(pointer("pointerdown")).toBe(true);
    expect(send).not.toHaveBeenCalled();
    pointer("pointermove", { clientX: 156 });
    expect(pointer("pointerup", { clientX: 156 })).toBe(true);
    pointer("pointerup");
    expect(send.mock.calls).toEqual([["\x1b[<0;13;5M\x1b[<0;13;5m"]]);
  });

  it("hits the last visible cell without counting the space reserved for the scrollbar", () => {
    const { pointer, send } = setup();
    output(session, enable);
    const last = { clientX: 829, clientY: 499 };
    pointer("pointerdown", last);
    pointer("pointerup", last);
    pointer("pointerdown", last);
    pointer("pointerup", { ...last, clientX: 830 });
    expect(send.mock.calls).toEqual([["\x1b[<0;80;24M\x1b[<0;80;24m"]]);
  });

  it("requires this session's SGR request and the alternate buffer at both ends", () => {
    const { pointer, active, send } = setup();
    output("another-session", enable);
    output(session, "\x1b[?1000h");
    pointer("pointerdown");
    output(session, "\x1b[?1006h");
    pointer("pointerup");
    pointer("pointerdown");
    output(session, disable);
    pointer("pointerup");
    output(session, enable);
    pointer("pointerdown");
    active.type = "normal";
    pointer("pointerup");
    pointer("pointerdown");
    active.type = "alternate";
    pointer("pointerup");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a drag even if it returns, and a selection even within one pixel", () => {
    const { pointer, hasSelection, send } = setup();
    output(session, enable);
    pointer("pointerdown");
    pointer("pointermove", { clientX: 158, clientY: 122 });
    pointer("pointermove");
    pointer("pointerup");
    pointer("pointerdown");
    hasSelection.mockReturnValue(true);
    pointer("pointerup", { clientX: 156 });
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves a link on either endpoint to xterm and ignores the scrollbar, overlays and outside edges", () => {
    const { pointer, screen, slider, overlay, send } = setup();
    output(session, enable);
    screen.classList.add("xterm-cursor-pointer");
    pointer("pointerdown");
    screen.classList.remove("xterm-cursor-pointer");
    pointer("pointerup");
    pointer("pointerdown");
    screen.classList.add("xterm-cursor-pointer");
    pointer("pointerup");
    screen.classList.remove("xterm-cursor-pointer");
    for (const target of [slider, overlay]) {
      pointer("pointerdown", {}, target);
      pointer("pointerup", {}, target);
    }
    pointer("pointerdown", { clientX: 29 });
    pointer("pointerup", { clientX: 30 });
    pointer("pointerdown", { clientY: 499 });
    pointer("pointerup", { clientY: 500 });
    expect(send).not.toHaveBeenCalled();
  });

  it("drops modified, mismatched, cancelled and detached gestures", () => {
    const { pointer, send } = setup();
    output(session, enable);
    pointer("pointerdown", { shiftKey: true });
    pointer("pointerup");
    pointer("pointerdown");
    pointer("pointerup", { ctrlKey: true });
    pointer("pointerdown");
    pointer("pointerup", { pointerId: 8 });
    for (const type of ["pointercancel", "pointerleave"]) {
      pointer("pointerdown");
      pointer(type);
      pointer("pointerup");
    }
    pointer("pointerdown");
    window.dispatchEvent(new Event("blur"));
    pointer("pointerup");
    pointer("pointerdown");
    detach();
    pointer("pointerup");
    expect(send).not.toHaveBeenCalled();
  });
});
