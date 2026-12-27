import type { Terminal } from "@xterm/xterm";
import { expect, it, vi } from "vitest";
import { disposeSelectionCopyListener, registerSelectionCopyListener } from "../../src/components/terminal/terminalSelectionCopy";

vi.mock("../../src/components/terminal/terminalFocusHelpers", () => ({
  isActiveTerminalInputTarget: () => false,
  refocusActiveTerminalIfNeeded: vi.fn(),
  focusTerminalSoon: vi.fn(),
}));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }) },
}));

it("ignores a search match on later clicks but copies a drag of the same text", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockResolvedValue(undefined);
  const win = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  const element = Object.assign(new EventTarget(), { ownerDocument: { defaultView: win } });
  vi.stubGlobal("window", win);
  vi.stubGlobal("MouseEvent", class extends Event { button = 0; });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  let select!: () => void;
  let match = () => {};
  let selection = "word";
  const term = {
    element,
    getSelection: () => selection,
    hasSelection: () => selection !== "",
    onSelectionChange(listener: () => void) {
      select = listener;
      return { dispose: vi.fn() };
    },
  } as unknown as Terminal;
  registerSelectionCopyListener(term, "terminal-search", {
    onDidChangeResults(listener) {
      match = () => listener({ resultIndex: 0, resultCount: 1 });
      return { dispose: vi.fn() };
    },
  });
  try {
    select();
    match();
    win.dispatchEvent(new MouseEvent("mousedown"));
    win.dispatchEvent(new MouseEvent("mouseup"));
    await vi.advanceTimersByTimeAsync(0);
    element.dispatchEvent(new MouseEvent("contextmenu"));
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).not.toHaveBeenCalled();

    win.dispatchEvent(new MouseEvent("mousedown"));
    select();
    win.dispatchEvent(new MouseEvent("mouseup"));
    selection = "next match";
    select();
    match();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("word");
  } finally {
    disposeSelectionCopyListener(term);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
