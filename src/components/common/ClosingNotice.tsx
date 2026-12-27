import { useEffect, type MouseEvent as ReactMouseEvent } from "react";
import { isMacPlatform } from "../../lib/keybindings";
import { useClosingNoticeStore } from "../../stores/closingNoticeStore";

const shownNow = () => useClosingNoticeStore.getState().text !== null;

/**
 * Only an app confirmation is drawn above the cover (`appConfirmation.ts` puts it one layer higher). A
 * screen's own dialog (OverlayShell) is below it, so it gets neither keys nor focus (review Q-5).
 */
function aboveCover(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-cmux-app-confirmation]") !== null;
}

/**
 * The keys the OS turns into a request to close or quit still reach it (review Q-6): Alt+F4 on
 * Windows; on macOS the menu's ⌘Q and ⌘W, which run only when the page lets the key through. The
 * request to close is then turned away while the window closes (`SocketListener`).
 */
function asksTheOsToClose(event: KeyboardEvent): boolean {
  if (!isMacPlatform()) return event.altKey && event.key === "F4";
  const key = event.key.toLowerCase();
  // The menu's own keys (`src-tauri/src/commands/menu.rs`): "Cmd+Q" and the close-window item's ⌘W.
  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && (key === "q" || key === "w");
}

/**
 * While the notice shows, keys go nowhere: not to the terminal or box that had focus under the cover,
 * and not to a shortcut that would start new work in a window whose tabs are being stopped. Added
 * when this module loads, before any screen adds its own key handlers, so it runs first among the
 * window's capturing handlers. A confirmation above the cover keeps its keys.
 */
function stopKeyWhileClosing(event: KeyboardEvent): void {
  if (!shownNow() || asksTheOsToClose(event) || aboveCover(event.target)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

/**
 * A confirmation above the cover keeps its keys (its own handlers are on the document and the button
 * itself), but the window's shortcuts, which listen on the window after them, do not start new work
 * from it (review Q-5). First among the window's bubbling handlers, for the same reason as above.
 */
function stopShortcutWhileClosing(event: KeyboardEvent): void {
  if (!shownNow() || asksTheOsToClose(event)) return;
  event.stopImmediatePropagation();
}

/**
 * The focus taken away when the words came up does not come back while they show (review Q-4): a
 * command over the socket, a screen's own focus handling or a confirmation that closes could hand it
 * to a terminal, and Japanese input would still reach it, since stopping keys does not stop a
 * composition being committed.
 */
function keepFocusAwayWhileClosing(event: FocusEvent): void {
  if (!shownNow() || aboveCover(event.target)) return;
  if (event.target instanceof HTMLElement) event.target.blur();
}

if (typeof window !== "undefined") {
  window.addEventListener("keydown", stopKeyWhileClosing, true);
  window.addEventListener("keyup", stopKeyWhileClosing, true);
  window.addEventListener("keydown", stopShortcutWhileClosing);
  window.addEventListener("focusin", keepFocusAwayWhileClosing, true);
}

/**
 * Tauri's drag region also maximises or restores the window on a double press (review Q-8), which
 * nobody means while it closes: only a single press moves it. React handles the press at the root,
 * before Tauri's handler on the document sees it.
 */
function keepDoublePress(event: ReactMouseEvent<HTMLDivElement>): void {
  if (event.detail >= 2) event.stopPropagation();
}

/**
 * C3 R0: covers the window while it closes, so the minute it can take does not look like the X did
 * nothing, and no new work is started in a window whose tabs are being stopped. Web tabs (child
 * webviews) are hidden under it, as under any dialog, and the dimmed area still moves the window.
 */
export default function ClosingNotice() {
  const text = useClosingNoticeStore((state) => state.text);
  const shown = text !== null;
  useEffect(() => {
    if (!shown) return;
    const focused = document.activeElement;
    const had = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    had?.blur();
    return () => {
      // The window stays open after all: the keys go back where they were (review Q-7), unless
      // something else has the focus by now.
      const now = document.activeElement;
      if (had?.isConnected && (now === null || now === document.body)) had.focus();
    };
  }, [shown]);
  if (!text) return null;
  return (
    <div
      data-closing-notice=""
      onMouseDown={keepDoublePress}
      onMouseUp={keepDoublePress}
      data-cmux-native-webview-occluder="true"
      data-tauri-drag-region
      style={{
        position: "fixed",
        inset: 0,
        zIndex: "var(--cmux-overlay-z-top)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--cmux-backdrop)",
      }}
    >
      <div
        role="status"
        aria-live="polite"
        style={{
          padding: "14px 20px",
          background: "var(--cmux-popover, #161616)",
          border: "1px solid var(--cmux-border, rgba(255,255,255,0.12))",
          borderRadius: 6,
          boxShadow: "var(--cmux-shadow-popover, 0 12px 32px rgba(0,0,0,0.4))",
          color: "var(--cmux-text, #ededed)",
          fontFamily: "inherit",
          fontSize: "var(--cmux-text-13)",
          lineHeight: 1.5,
        }}
      >
        {text}
      </div>
    </div>
  );
}
