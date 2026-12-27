// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resyncScrollbarAfterFit } from "../../src/components/terminal/terminalTurnChipState";

/** The parts of xterm this pins: the scrollbar keeps its own idea of the row it last showed. */
interface Core {
  _bufferService: { buffer: { ydisp: number; ybase: number }; isUserScrolling: boolean };
  _renderService: { dimensions: { css: { canvas: { height: number }; cell: { height: number } } } };
  _viewport: { _scrollableElement: { getScrollPosition(): { scrollTop: number } } };
}

const CELL = 21.6;
let term: Terminal;
let core: Core;
const write = (text: string) => new Promise<void>((done) => term.write(text, done));
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0)));
const scrollbarRow = () => Math.round(core._viewport._scrollableElement.getScrollPosition().scrollTop / CELL);

beforeEach(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  const host = document.body.appendChild(document.createElement("div"));
  term = new Terminal({ cols: 100, rows: 41, scrollback: 5000, smoothScrollDuration: 0 });
  term.open(host);
  core = (term as unknown as { _core: Core })._core;
  // 41 rows of 21.6 px: the pane is not a whole number of pixels tall, as on a real screen.
  vi.spyOn(core._renderService, "dimensions", "get").mockReturnValue({
    css: { canvas: { width: 900, height: Math.round(41 * CELL) }, cell: { width: 9, height: CELL } },
    device: { canvas: { width: 900, height: 886 }, cell: { width: 9, height: 21 }, char: { width: 9, height: 18, left: 0, top: 0 } },
  } as never);
  // Rows padded to the full width wrap once the pane narrows, as ConPTY's repaint does.
  await write(Array.from({ length: 90 }, (_, row) => `line-${row} `.padEnd(100, "x")).join("\r\n"));
  await frame();
});
afterEach(() => { term.dispose(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const buffer = () => core._bufferService.buffer;

describe("a terminal that follows its output through a fit", () => {
  it("is thrown up the scrollback by scrollToBottom() alone, which is why the fit does not use it", () => {
    expect(buffer().ydisp).toBe(buffer().ybase);
    term.resize(60, 41);
    expect(buffer().ydisp).toBe(buffer().ybase);
    term.scrollToBottom();
    expect(buffer().ydisp).toBeLessThan(buffer().ybase);
    expect(core._bufferService.isUserScrolling).toBe(true);
  });

  it("keeps following, with the scrollbar on the same row, once the scrollbar is synced", async () => {
    term.resize(60, 41);
    resyncScrollbarAfterFit(term);
    await frame();
    expect(buffer().ydisp).toBe(buffer().ybase);
    expect(core._bufferService.isUserScrolling).toBe(false);
    expect(scrollbarRow()).toBe(buffer().ybase);
    await write("\r\nafter-1\r\nafter-2");
    expect(buffer().ydisp).toBe(buffer().ybase);
    term.scrollToBottom();
    expect(buffer().ydisp).toBe(buffer().ybase);
  });

  it("leaves a reader who scrolled up on their own row", async () => {
    term.scrollLines(-20);
    expect(core._bufferService.isUserScrolling).toBe(true);
    term.resize(60, 41);
    const row = buffer().ydisp;
    resyncScrollbarAfterFit(term);
    await frame();
    expect(buffer().ydisp).toBe(row);
    expect(row).toBeLessThan(buffer().ybase);
    expect(core._bufferService.isUserScrolling).toBe(true);
    expect(scrollbarRow()).toBe(row);
  });
});
