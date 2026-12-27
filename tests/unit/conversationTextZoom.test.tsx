// @vitest-environment jsdom
// Ctrl+wheel over a conversation sizes the conversation; anywhere else it still sizes the terminal.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachGlobalFontZoom, resetFontZoomQueueForTests } from "../../src/components/terminal/terminalMouseInputFilter";
import { useThemeStore } from "../../src/stores/themeStore";

const frames: FrameRequestCallback[] = [];
let conversation: HTMLElement;
let terminal: HTMLElement;
let detach: () => void;

const sizes = () => [useThemeStore.getState().chatFontSize, useThemeStore.getState().fontSize];
function wheel(target: HTMLElement, deltaY: number, init: WheelEventInit = { ctrlKey: true }) {
  const event = new WheelEvent("wheel", { ...init, deltaY, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  while (frames.length) frames.shift()!(0);
  return event;
}

beforeEach(() => {
  frames.length = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  useThemeStore.setState({ chatFontSize: null, fontSize: 14, uiDensity: "standard", uiFontScale: 1 });
  document.body.innerHTML = '<div data-conversation-text=""><p>text</p></div><div id="terminal"></div>';
  conversation = document.querySelector("p")!;
  terminal = document.getElementById("terminal")!;
  detach = attachGlobalFontZoom(window);
});

afterEach(() => {
  detach();
  resetFontZoomQueueForTests();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("Ctrl+wheel over a conversation", () => {
  it("moves the conversation size by a pixel a notch and leaves the terminal size alone", () => {
    useThemeStore.setState({ chatFontSize: 16 });
    expect(wheel(conversation, -100).defaultPrevented).toBe(true);
    expect(sizes()).toEqual([17, 14]);
    wheel(conversation, 100);
    wheel(conversation, 100);
    expect(sizes()).toEqual([15, 14]);
    wheel(terminal, -100);
    expect(sizes()).toEqual([15, 15]);
  });

  it.each([
    ["standard", 1, 14],
    ["compact", 0.9, 13],
    ["relaxed", 1.15, 18],
  ] as const)("starts an unchosen size from the one on screen (%s, %s)", (uiDensity, uiFontScale, shown) => {
    useThemeStore.setState({ uiDensity, uiFontScale });
    wheel(conversation, -100);
    expect(sizes()).toEqual([shown + 1, 14]);
  });

  it("stops at both limits", () => {
    useThemeStore.setState({ chatFontSize: 23 });
    wheel(conversation, -300);
    expect(sizes()).toEqual([24, 14]);
    useThemeStore.setState({ chatFontSize: 11 });
    wheel(conversation, 300);
    expect(sizes()).toEqual([10, 14]);
    wheel(conversation, 100);
    expect(sizes()).toEqual([10, 14]);
  });

  it("comes back from a limit with the first notch the other way, even before the next frame", () => {
    for (const [limit, past, back] of [[24, -100, 23], [10, 100, 11]] as const) {
      useThemeStore.setState({ chatFontSize: limit });
      const turn = (deltaY: number) => conversation.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY }));
      turn(past);
      turn(-past);
      while (frames.length) frames.shift()!(0);
      expect(sizes()[0]).toBe(back);
    }
  });

  it("records nothing when turned against the limit before a size was chosen", () => {
    useThemeStore.setState({ uiDensity: "relaxed", uiFontScale: 1.5 });
    wheel(conversation, -100);
    expect(sizes()).toEqual([null, 14]);
    wheel(conversation, 100);
    expect(sizes()).toEqual([23, 14]);
  });

  it("gathers part notches separately for the conversation and the terminal", () => {
    useThemeStore.setState({ chatFontSize: 16 });
    wheel(conversation, -50);
    wheel(terminal, -50);
    expect(sizes()).toEqual([16, 14]);
    wheel(conversation, -50);
    expect(sizes()).toEqual([17, 14]);
    wheel(terminal, -50);
    expect(sizes()).toEqual([17, 15]);
  });

  it("leaves scrolling wheels to the screen", () => {
    for (const init of [{}, { shiftKey: true }, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }]) {
      expect(wheel(conversation, -100, init).defaultPrevented).toBe(false);
    }
    expect(sizes()).toEqual([null, 14]);
  });

  it("takes only conversations in a torn-out window", () => {
    detach();
    detach = attachGlobalFontZoom(window, { conversationOnly: true });
    expect(wheel(terminal, -100).defaultPrevented).toBe(false);
    expect(sizes()).toEqual([null, 14]);
    wheel(conversation, -100);
    expect(sizes()).toEqual([15, 14]);
  });

  it("changes the size the conversation history is drawn at", () => {
    const css = readFileSync("src/global.css", "utf8");
    expect(css).toContain(".terminal-transcript-panel:not(.terminal-transcript-panel--tab) "
      + ":is(.cmux-dashboard-msg:not(.cmux-archive-tool), .cmux-dashboard-markdown) { font-size: var(--cmux-chat-text-size, var(--cmux-font-size-md)); }");
    for (const shell of ["DetachedPaneShell", "NativePaneShell"]) {
      expect(readFileSync(`src/components/layout/${shell}.tsx`, "utf8"))
        .toContain("attachGlobalFontZoom(window, { conversationOnly: true })");
    }
  });
});
