// @vitest-environment jsdom
import { act } from "react";
import { readFileSync } from "node:fs";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ClosingNotice from "../../src/components/common/ClosingNotice";
import {
  CLOSING_NOTICE_LIMIT_MS, CLOSING_NOTICE_QUIT, CLOSING_NOTICE_TAB, CLOSING_NOTICE_UNCONFIRMED, CLOSING_NOTICE_WINDOW,
  CLOSING_STILL_RUNNING, __resetTrialCloseForTests, beginTrialClose, endTrialClose, isTrialCloseRunning, turnAwayTrialClose,
  clearClosingNotice, isClosingNoticeShown, showClosingNotice, showTabClosingNotice, useClosingNoticeStore,
} from "../../src/stores/closingNoticeStore";
import { useToastStore } from "../../src/stores/toastStore";

function pretendMac(mac: boolean) {
  Object.defineProperty(navigator, "platform", { configurable: true, value: mac ? "MacIntel" : "Win32" });
  Object.defineProperty(navigator, "userAgent", { configurable: true,
    value: mac ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" : "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
}

/** Builds what the window holds while it closes: a box under the cover, a screen's dialog under it
 * (OverlayShell) and an app confirmation above it (`appConfirmation.ts`). */
function fixtures() {
  const box = document.createElement("textarea");
  const below = document.createElement("div");
  below.setAttribute("role", "dialog");
  const belowButton = document.createElement("button");
  below.append(belowButton);
  const confirmation = document.createElement("div");
  confirmation.dataset.cmuxAppConfirmation = "true";
  const panel = document.createElement("div");
  panel.setAttribute("role", "dialog");
  const confirmButton = document.createElement("button");
  panel.append(confirmButton);
  confirmation.append(panel);
  document.body.append(box, below, confirmation);
  const reached: string[] = [];
  const listen = (target: EventTarget, name: string, capture: boolean) => {
    const handler = (event: Event) => reached.push(`${name} ${(event as KeyboardEvent).key}`);
    target.addEventListener("keydown", handler, capture);
    return () => target.removeEventListener("keydown", handler, capture);
  };
  const stops = [
    listen(box, "box", false),
    listen(belowButton, "below", false),
    // The confirmation's own Escape and Tab are on the document (`appConfirmation.ts`).
    listen(document, "confirmation", true),
    // The window's shortcuts (AppShell), added when the screens mount, after the module loaded.
    listen(window, "shortcut", false),
  ];
  const press = (target: Element, init: KeyboardEventInit, type = "keydown") => {
    const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const remove = () => {
    for (const stop of stops) stop();
    box.remove();
    below.remove();
    confirmation.remove();
  };
  return { box, belowButton, confirmButton, reached, press, remove };
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  clearClosingNotice();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  clearClosingNotice();
  host.remove();
  // The own properties `pretendMac` put on the navigator hide the real ones until removed.
  delete (navigator as unknown as Record<string, unknown>).platform;
  delete (navigator as unknown as Record<string, unknown>).userAgent;
  useToastStore.setState({ toasts: [] });
});

describe("C3 R0 closing notice (design §2.2 no. 2)", () => {
  it("shows nothing while no window is closing", async () => {
    await act(async () => root.render(<ClosingNotice />));
    expect(host.innerHTML).toBe("");
  });

  it.each([
    [0, CLOSING_NOTICE_QUIT],
    [1, CLOSING_NOTICE_WINDOW],
    [3, CLOSING_NOTICE_WINDOW],
  ] as const)("says the confirmation's words with %i other windows and covers the window until taken down", async (peers, text) => {
    await act(async () => root.render(<ClosingNotice />));
    await act(async () => showClosingNotice(peers));
    const cover = host.querySelector<HTMLElement>("[data-closing-notice]")!;
    expect(cover).not.toBeNull();
    // The whole window, above the screens and toasts, so no new work starts while its tabs stop.
    expect(cover.style.position).toBe("fixed");
    expect(cover.style.inset).toBe("0px");
    expect(cover.style.zIndex).toBe("var(--cmux-overlay-z-top)");
    expect(cover.style.pointerEvents).not.toBe("none");
    const status = cover.querySelector<HTMLElement>("[role='status']")!;
    expect(status.textContent).toBe(text);
    expect(status.getAttribute("aria-live")).toBe("polite");
    await act(async () => clearClosingNotice());
    expect(host.querySelector("[data-closing-notice]")).toBeNull();
    expect(useClosingNoticeStore.getState().text).toBeNull();
  });

  it("hides web tabs under it, as any dialog does, and still moves the window", async () => {
    await act(async () => root.render(<ClosingNotice />));
    await act(async () => showClosingNotice(0));
    const cover = host.querySelector<HTMLElement>("[data-closing-notice]")!;
    // Child webviews are drawn above the page; the web pane controller hides them under an occluder.
    expect(cover.getAttribute("data-cmux-native-webview-occluder")).toBe("true");
    // The title bar is under the cover, so the dimmed area is where the window is dragged.
    expect(cover.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(cover.querySelector("[role='status']")!.hasAttribute("data-tauri-drag-region")).toBe(false);
  });

  it("keeps keys from the focused control and from shortcuts while it shows", async () => {
    pretendMac(false);
    const { box, belowButton, confirmButton, reached, press, remove } = fixtures();
    try {
      box.focus();
      expect(document.activeElement).toBe(box);
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(0));
      // The control that had the keys loses them.
      expect(document.activeElement).not.toBe(box);
      expect(press(box, { key: "a" })).toBe(true);
      expect(press(box, { key: "t", ctrlKey: true })).toBe(true);
      // Released keys too (review Q-13): a key pressed before the words came up ends under the cover.
      expect(press(box, { key: "a" }, "keyup")).toBe(true);
      // A screen's dialog is under the cover, so it gets no keys either (review Q-5).
      expect(press(belowButton, { key: "Enter" })).toBe(true);
      expect(reached).toEqual([]);
      // Alt+F4 still asks the window to close.
      expect(press(box, { key: "F4", altKey: true })).toBe(false);
      expect(reached).toEqual(["confirmation F4", "box F4", "shortcut F4"]);
      reached.length = 0;
      // A confirmation above the cover keeps its keys, but they start no shortcut (review Q-5).
      expect(press(confirmButton, { key: "Enter" })).toBe(false);
      expect(press(confirmButton, { key: "t", ctrlKey: true })).toBe(false);
      expect(reached).toEqual(["confirmation Enter", "confirmation t"]);
      reached.length = 0;
      await act(async () => clearClosingNotice());
      expect(press(box, { key: "a" })).toBe(false);
      expect(press(belowButton, { key: "Enter" })).toBe(false);
      expect(reached).toEqual(["confirmation a", "box a", "shortcut a", "confirmation Enter", "below Enter", "shortcut Enter"]);
    } finally {
      remove();
    }
  });

  it("lets the Mac's ⌘Q and ⌘W through, as Alt+F4 elsewhere, and nothing else", async () => {
    // Review Q-6: the menu runs them only when the page lets the key through.
    pretendMac(true);
    const { box, reached, press, remove } = fixtures();
    try {
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(1));
      expect(press(box, { key: "q", metaKey: true })).toBe(false);
      expect(press(box, { key: "w", metaKey: true })).toBe(false);
      expect(reached).toEqual(["confirmation q", "box q", "shortcut q", "confirmation w", "box w", "shortcut w"]);
      reached.length = 0;
      expect(press(box, { key: "t", metaKey: true })).toBe(true);
      expect(press(box, { key: "q", metaKey: true, ctrlKey: true })).toBe(true);
      expect(press(box, { key: "W", metaKey: true, shiftKey: true })).toBe(true);
      expect(press(box, { key: "F4", altKey: true })).toBe(true);
      expect(reached).toEqual([]);
    } finally {
      remove();
    }
  });

  it("keeps the focus away while it shows, except for a confirmation above it, and gives it back after", async () => {
    // Review Q-4 and Q-7: something could hand the focus back to a terminal, where Japanese input
    // would still arrive; and when the window stays open, the keys go back where they were.
    pretendMac(false);
    const { box, belowButton, confirmButton, remove } = fixtures();
    try {
      box.focus();
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(0));
      expect(document.activeElement).toBe(document.body);
      box.focus();
      expect(document.activeElement).not.toBe(box);
      belowButton.focus();
      expect(document.activeElement).not.toBe(belowButton);
      confirmButton.focus();
      expect(document.activeElement).toBe(confirmButton);
      confirmButton.blur();
      await act(async () => clearClosingNotice());
      expect(document.activeElement).toBe(box);
    } finally {
      remove();
    }
  });

  it("leaves the focus alone after when it went elsewhere or the control is gone", async () => {
    pretendMac(false);
    const { box, confirmButton, remove } = fixtures();
    try {
      box.focus();
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(0));
      confirmButton.focus();
      await act(async () => clearClosingNotice());
      expect(document.activeElement).toBe(confirmButton);
      box.focus();
      await act(async () => showClosingNotice(0));
      box.remove();
      await act(async () => clearClosingNotice());
      expect(document.activeElement).toBe(document.body);
    } finally {
      remove();
    }
  });

  it("moves the window on a single press of the dimmed area but never maximises it on a double one", async () => {
    // Review Q-8: Tauri's drag region toggles the maximised state on a second press, from its handler
    // on the document.
    const seen: string[] = [];
    const tauri = (event: MouseEvent) => seen.push(`${event.type} ${event.detail}`);
    document.addEventListener("mousedown", tauri);
    document.addEventListener("mouseup", tauri);
    try {
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(0));
      const cover = host.querySelector<HTMLElement>("[data-closing-notice]")!;
      for (const detail of [1, 2, 3]) {
        cover.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail }));
        cover.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, detail }));
      }
      expect(seen).toEqual(["mousedown 1", "mouseup 1"]);
    } finally {
      document.removeEventListener("mousedown", tauri);
      document.removeEventListener("mouseup", tauri);
    }
  });

  it("takes itself down and says so when the window is still there at the limit", async () => {
    // Review Q-3: a close whose last step never answers would otherwise cover the window for good, and
    // the mark that turns away another close goes with the words.
    vi.useFakeTimers();
    try {
      useToastStore.setState({ toasts: [] });
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(0));
      expect(isClosingNoticeShown()).toBe(true);
      await act(async () => vi.advanceTimersByTime(CLOSING_NOTICE_LIMIT_MS - 1));
      expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_QUIT);
      expect(useToastStore.getState().toasts).toEqual([]);
      await act(async () => vi.advanceTimersByTime(1));
      expect(useClosingNoticeStore.getState().text).toBeNull();
      expect(isClosingNoticeShown()).toBe(false);
      expect(host.querySelector("[data-closing-notice]")).toBeNull();
      expect(useToastStore.getState().toasts.map(toast => [toast.message, toast.kind]))
        .toEqual([[CLOSING_NOTICE_UNCONFIRMED, "warning"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing at the limit when the words were taken down, and counts again from the newest words", async () => {
    vi.useFakeTimers();
    try {
      useToastStore.setState({ toasts: [] });
      await act(async () => root.render(<ClosingNotice />));
      await act(async () => showClosingNotice(0));
      await act(async () => clearClosingNotice());
      await act(async () => vi.advanceTimersByTime(CLOSING_NOTICE_LIMIT_MS * 2));
      expect(useToastStore.getState().toasts).toEqual([]);
      await act(async () => showClosingNotice(0));
      await act(async () => vi.advanceTimersByTime(CLOSING_NOTICE_LIMIT_MS - 10));
      await act(async () => showTabClosingNotice());
      await act(async () => vi.advanceTimersByTime(CLOSING_NOTICE_LIMIT_MS - 10));
      expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_TAB);
      await act(async () => vi.advanceTimersByTime(10));
      expect(useClosingNoticeStore.getState().text).toBeNull();
      expect(useToastStore.getState().toasts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes down only the words of the close that put them up", () => {
    // Review R2-1, R2-2: a close that ended late took down the words of a close that came after it.
    const first = showClosingNotice(0);
    const second = showTabClosingNotice();
    expect(second).not.toBe(first);
    clearClosingNotice(first);
    expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_TAB);
    clearClosingNotice(second);
    expect(useClosingNoticeStore.getState().text).toBeNull();
    showClosingNotice(1);
    // Without a showing (the window's state is reset, a returned window is normal again) any words go.
    clearClosingNotice();
    expect(useClosingNoticeStore.getState().text).toBeNull();
  });

  it("says at the limit that the close may still be finishing, without naming a window", () => {
    // Review R2-8: the words before it may have been about a tab or quitting. Review R2-2: a second
    // close before the first returned is refused, so the person is asked to wait first.
    expect(CLOSING_NOTICE_UNCONFIRMED).toBe("閉じ終えたことを確認できませんでした。少し待ってから、もう一度閉じてください。");
    expect(CLOSING_NOTICE_UNCONFIRMED).not.toContain("ウィンドウ");
    expect(CLOSING_STILL_RUNNING).toBe("前の閉じる処理がまだ終わっていません。少し待ってから、もう一度閉じてください。");
  });

  it("says a torn-out tab's window is closing in the words of its confirmation", () => {
    // Review Q-2: the band's × asks "このタブを閉じます" (`paneCloseConfirmation.ts`, scope "pane").
    showTabClosingNotice();
    expect(useClosingNoticeStore.getState().text).toBe("タブを閉じています…");
    expect(CLOSING_NOTICE_TAB).toBe("タブを閉じています…");
    const confirmation = readFileSync("src/lib/paneCloseConfirmation.ts", "utf8");
    expect(confirmation).toContain(': "このタブを閉じます";');
  });

  it("knows the app confirmation by the mark it puts on its backdrop", () => {
    // The only dialog drawn above the cover; the mark is what keeps its keys and focus (review Q-5).
    const confirmation = readFileSync("src/lib/appConfirmation.ts", "utf8");
    expect(confirmation).toContain('backdrop.dataset.cmuxAppConfirmation = "true";');
    expect(confirmation).toContain('zIndex: "calc(var(--cmux-overlay-z-top) + 1)"');
  });

  it("follows the titles of the confirmation the person answered", () => {
    // `paneCloseConfirmation.ts` titles a window close "mycmux を終了します" when no other window stays
    // and "このウィンドウを閉じます" otherwise; the notice says the same in the progressive.
    const confirmation = readFileSync("src/lib/paneCloseConfirmation.ts", "utf8");
    expect(confirmation).toContain('peers > 0 ? "このウィンドウを閉じます" : "mycmux を終了します"');
    expect(CLOSING_NOTICE_QUIT).toBe("mycmux を終了しています…");
    expect(CLOSING_NOTICE_WINDOW).toBe("このウィンドウを閉じています…");
  });

  it("is drawn in every kind of window", () => {
    // App renders it beside the toasts, outside the choice of shell (main, detached or native).
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toMatch(/<ToastHost \/>\s*<ClosingNotice \/>/);
  });
});

describe("C3 R0 one close mark for every way to close a window (review R3-1)", () => {
  const said = () => useToastStore.getState().toasts.map(toast => toast.message);
  beforeEach(() => {
    __resetTrialCloseForTests();
    clearClosingNotice();
    useToastStore.setState({ toasts: [] });
  });
  afterEach(() => {
    __resetTrialCloseForTests();
    clearClosingNotice();
  });

  it("holds one close at a time, and only that close's end lets it go", () => {
    const first = beginTrialClose();
    expect(first).toBeDefined();
    expect(isTrialCloseRunning()).toBe(true);
    expect(beginTrialClose()).toBeUndefined();
    endTrialClose(undefined);
    endTrialClose(first! + 1);
    expect(isTrialCloseRunning()).toBe(true);
    endTrialClose(first);
    expect(isTrialCloseRunning()).toBe(false);
    const second = beginTrialClose();
    expect(second).not.toBe(first);
    // A close that ends late leaves the next close's mark.
    endTrialClose(first);
    expect(isTrialCloseRunning()).toBe(true);
    endTrialClose(second);
    expect(isTrialCloseRunning()).toBe(false);
  });

  it("says the close is still running only once its words were up and the limit took them down", () => {
    vi.useFakeTimers();
    try {
      turnAwayTrialClose();
      expect(said()).toEqual([]);
      const mark = beginTrialClose();
      // The person is being asked: there is nothing to add.
      turnAwayTrialClose();
      expect(said()).toEqual([]);
      showClosingNotice(1);
      // The words say it.
      turnAwayTrialClose();
      expect(said()).toEqual([]);
      vi.advanceTimersByTime(CLOSING_NOTICE_LIMIT_MS);
      expect(said()).toEqual([CLOSING_NOTICE_UNCONFIRMED]);
      turnAwayTrialClose();
      expect(said()).toEqual([CLOSING_NOTICE_UNCONFIRMED, CLOSING_STILL_RUNNING]);
      endTrialClose(mark);
      turnAwayTrialClose();
      expect(said()).toHaveLength(2);
      // A new close starts without words, whatever an earlier close showed.
      const next = beginTrialClose();
      turnAwayTrialClose();
      expect(said()).toHaveLength(2);
      endTrialClose(next);
    } finally {
      vi.useRealTimers();
    }
  });
});
