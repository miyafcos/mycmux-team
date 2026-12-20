import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachGlobalFontZoom,
  attachTerminalWheelScroll,
  clickToSgrMouseReport,
  filterTerminalMouseInputSequences,
  resetFontZoomQueueForTests,
  shouldForwardClickToApplication,
  shouldForwardWheelToApplication,
  wheelDeltaToZoomAmount,
} from "../../src/components/terminal/terminalMouseInputFilter";
import { useThemeStore } from "../../src/stores/themeStore";

type WheelHandler = (event: WheelEvent) => void;

function attachWheelHandler(): { handleWheel: WheelHandler; scrollLines: ReturnType<typeof vi.fn> } {
  let handleWheel: WheelHandler | null = null;
  const container = {
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      handleWheel = listener as WheelHandler;
    },
    removeEventListener: vi.fn(),
  } as unknown as HTMLElement;
  const scrollLines = vi.fn();
  const terminal = {
    rows: 24,
    buffer: { active: { type: "normal" } },
    scrollLines,
  } as unknown as Parameters<typeof attachTerminalWheelScroll>[1];

  attachTerminalWheelScroll(container, terminal, "font-zoom-test", false);
  if (!handleWheel) throw new Error("wheel handler was not attached");
  return { handleWheel, scrollLines };
}

function wheelEvent(overrides: Partial<WheelEvent> = {}): WheelEvent {
  return {
    deltaY: 100,
    deltaMode: 0,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    stopImmediatePropagation: vi.fn(),
    ...overrides,
  } as unknown as WheelEvent;
}

beforeEach(() => {
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  resetFontZoomQueueForTests();
  useThemeStore.setState({ fontSize: 14 });
});

afterEach(() => {
  delete document.documentElement.dataset.cmuxGroupingDrag;
  resetFontZoomQueueForTests();
  vi.unstubAllGlobals();
});

describe("wheelDeltaToZoomAmount", () => {
  it("normalizes pixel, line, and page deltas", () => {
    expect(wheelDeltaToZoomAmount({ deltaY: 250, deltaMode: 0 })).toBe(2.5);
    expect(wheelDeltaToZoomAmount({ deltaY: 6, deltaMode: 1 })).toBe(2);
    expect(wheelDeltaToZoomAmount({ deltaY: -2, deltaMode: 2 })).toBe(-2);
  });
});

describe("terminal font zoom", () => {
  it("accumulates fractional Ctrl+wheel input and flushes one whole step per frame", () => {
    let flush: FrameRequestCallback | null = null;
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      flush = callback;
      return 1;
    });
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const { handleWheel, scrollLines } = attachWheelHandler();

    const first = wheelEvent({ ctrlKey: true, deltaY: 50 });
    const second = wheelEvent({ ctrlKey: true, deltaY: 50 });
    handleWheel(first);
    handleWheel(second);

    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect(useThemeStore.getState().fontSize).toBe(14);
    expect(flush).not.toBeNull();
    (flush as FrameRequestCallback)(0);
    expect(useThemeStore.getState().fontSize).toBe(13);
    expect(scrollLines).not.toHaveBeenCalled();
    expect(first.preventDefault).toHaveBeenCalled();
    expect(first.stopImmediatePropagation).toHaveBeenCalled();
  });

  it.each([
    ["Ctrl+Shift", { ctrlKey: true, shiftKey: true }],
    ["Ctrl+Alt", { ctrlKey: true, altKey: true }],
  ])("does not treat %s+wheel as font zoom", (_label, modifiers) => {
    const requestFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    const { handleWheel, scrollLines } = attachWheelHandler();

    handleWheel(wheelEvent(modifiers));

    expect(requestFrame).not.toHaveBeenCalled();
    expect(useThemeStore.getState().fontSize).toBe(14);
    expect(scrollLines).toHaveBeenCalledTimes(1);
  });
});

describe("attachGlobalFontZoom", () => {
  function stubWindow(): { target: Window; getHandler: () => WheelHandler; removeEventListener: ReturnType<typeof vi.fn> } {
    let handler: WheelHandler | null = null;
    const removeEventListener = vi.fn();
    const target = {
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        handler = listener as WheelHandler;
      },
      removeEventListener,
    } as unknown as Window;
    return {
      target,
      getHandler: () => {
        if (!handler) throw new Error("global wheel handler was not attached");
        return handler;
      },
      removeEventListener,
    };
  }

  it("zooms on Ctrl+wheel outside of a terminal pane and stops the event", () => {
    let flush: FrameRequestCallback | null = null;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      flush = callback;
      return 1;
    });
    const { target, getHandler } = stubWindow();
    attachGlobalFontZoom(target);

    const event = wheelEvent({ ctrlKey: true, deltaY: -100 });
    getHandler()(event);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
    (flush as unknown as FrameRequestCallback)(0);
    expect(useThemeStore.getState().fontSize).toBe(15);
  });

  it("ignores modified and already-handled wheel events", () => {
    const requestFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    const { target, getHandler } = stubWindow();
    attachGlobalFontZoom(target);

    getHandler()(wheelEvent({ ctrlKey: true, shiftKey: true }));
    getHandler()(wheelEvent({ ctrlKey: true, altKey: true }));
    getHandler()(wheelEvent({ ctrlKey: true, metaKey: true }));
    getHandler()(wheelEvent({ ctrlKey: true, defaultPrevented: true }));
    getHandler()(wheelEvent({ ctrlKey: false }));

    expect(requestFrame).not.toHaveBeenCalled();
    expect(useThemeStore.getState().fontSize).toBe(14);
  });

  it("does not reserve font zoom while a grouping drag is active", () => {
    const requestFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    const { target, getHandler } = stubWindow();
    attachGlobalFontZoom(target);
    document.documentElement.dataset.cmuxGroupingDrag = "1";
    const event = wheelEvent({ ctrlKey: true });

    getHandler()(event);

    expect(requestFrame).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
  });

  it("detaches the listener it registered", () => {
    const { target, removeEventListener } = stubWindow();
    const detach = attachGlobalFontZoom(target);
    detach();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
  });
});

describe("terminal click routing", () => {
  const event = {
    pointerType: "mouse", isPrimary: true, button: 0,
    shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
  };
  const click = {
    activeBufferType: "alternate" as const, mouseReportingEnabled: true, sgrEnabled: true,
    event, distance: 0, hasSelection: false, onLink: false, insideGrid: true,
  };

  it("forwards a plain primary click in the alternate buffer, including small jitter", () => {
    expect(shouldForwardClickToApplication(click)).toBe(true);
    expect(shouldForwardClickToApplication({ ...click, distance: 4 })).toBe(true);
  });

  it.each([
    ["normal buffer", { activeBufferType: "normal" }],
    ["no request for mouse reports", { mouseReportingEnabled: false }],
    ["no SGR encoding", { sgrEnabled: false }],
    ["drag", { distance: 4.01 }],
    ["text selection", { hasSelection: true }],
    ["xterm link", { onLink: true }],
    ["outside the grid", { insideGrid: false }],
  ] as const)("rejects a click with %s", (_label, overrides) => {
    expect(shouldForwardClickToApplication({ ...click, ...overrides })).toBe(false);
  });

  it.each([
    { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
    { button: 1 }, { button: 2 }, { isPrimary: false }, { pointerType: "touch" },
  ])("rejects modified or non-primary mouse input %j", (overrides) => {
    expect(shouldForwardClickToApplication({ ...click, event: { ...event, ...overrides } })).toBe(false);
  });
});

describe("clickToSgrMouseReport", () => {
  const size = { cols: 80, rows: 24 };
  const rect = { left: 30, top: 20, width: 800, height: 480 };

  it("encodes the press and release at the same one-based cell with no extra bytes", () => {
    const report = clickToSgrMouseReport(size, rect, { clientX: 155, clientY: 119 });
    expect(report).toBe("\x1b[<0;13;5M\x1b[<0;13;5m");
    expect(filterTerminalMouseInputSequences(`a${report}b`)).toEqual({ data: "ab", hasNonWheelInput: true });
  });

  it.each([
    [30, 20, "\x1b[<0;1;1M\x1b[<0;1;1m"],
    [29, 19, "\x1b[<0;1;1M\x1b[<0;1;1m"],
    [829.9, 499.9, "\x1b[<0;80;24M\x1b[<0;80;24m"],
    [830, 500, "\x1b[<0;80;24M\x1b[<0;80;24m"],
  ] as const)("clamps the encoded cell at (%s, %s)", (clientX, clientY, expected) => {
    expect(clickToSgrMouseReport(size, rect, { clientX, clientY })).toBe(expected);
  });

  it.each([
    [-0.001, 29],
    [0, 30],
    [0.001, 30],
  ])("maps a 125% grid at offset %s from a fractional cell boundary", (delta, cell) => {
    const scaled = { left: 5.25, top: 7.5, width: 1250, height: 625 };
    const point = { clientX: scaled.left + 362.5 + delta, clientY: scaled.top + 362.5 + delta };
    expect(clickToSgrMouseReport({ cols: 100, rows: 50 }, scaled, point))
      .toBe(`\x1b[<0;${cell};${cell}M\x1b[<0;${cell};${cell}m`);
  });

  it("cannot encode a missing grid", () => {
    const point = { clientX: 50, clientY: 60 };
    expect(clickToSgrMouseReport({ ...size, cols: 0 }, rect, point)).toBeNull();
    expect(clickToSgrMouseReport(size, { ...rect, height: 0 }, point)).toBeNull();
  });
});

describe("terminal wheel routing", () => {
  it("keeps normal-buffer agent history scroll local", () => {
    expect(shouldForwardWheelToApplication("normal", false, true, false)).toBe(false);
  });

  it("keeps normal-buffer history local even if stale mouse mode was recorded", () => {
    expect(shouldForwardWheelToApplication("normal", true, false, false)).toBe(false);
  });

  it("uses the agent fallback only in the alternate buffer", () => {
    expect(shouldForwardWheelToApplication("alternate", false, true, false)).toBe(true);
  });

  it("forwards explicit mouse mode only from the alternate buffer", () => {
    expect(shouldForwardWheelToApplication("alternate", true, false, false)).toBe(true);
  });

  it("always leaves Shift+wheel available for local history", () => {
    expect(shouldForwardWheelToApplication("alternate", true, true, true)).toBe(false);
  });
});
