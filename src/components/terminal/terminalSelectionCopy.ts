import type { Terminal } from "@xterm/xterm";
import { isNonTerminalEditor } from "../../lib/keybindings";
import {
  focusTerminalSoon,
  isActiveTerminalInputTarget,
  refocusActiveTerminalIfNeeded,
} from "./terminalFocusHelpers";
import { useToastStore } from "../../stores/toastStore";
import { useUiStore } from "../../stores/uiStore";

const terminalSelectionCopyListeners = new WeakMap<Terminal, { dispose: () => void }>();
export const MIN_AUTO_COPY_SELECTION_LENGTH = 3;
const SUCCESS_TOAST_REPLACEMENT_WINDOW_MS = 1_200;
let lastSuccessToastId: string | null = null;
let lastSuccessToastAt = 0;

function showCopyResultToast(text: string, succeeded: boolean): void {
  const toastStore = useToastStore.getState();
  if (!succeeded) {
    toastStore.pushToast("コピーに失敗しました", "warning");
    return;
  }
  const now = Date.now();
  const elapsed = now - lastSuccessToastAt;
  if (lastSuccessToastId && elapsed >= 0 && elapsed <= SUCCESS_TOAST_REPLACEMENT_WINDOW_MS) {
    toastStore.dismissToast(lastSuccessToastId);
  }
  lastSuccessToastId = toastStore.pushToast(`コピーしました (${text.length}文字)`, "info");
  lastSuccessToastAt = now;
}

function fallbackCopyTextToClipboard(text: string, restoreFocus?: () => void): boolean {
  if (typeof document === "undefined") {
    restoreFocus?.();
    return false;
  }
  // execCommand("copy") needs a focused document, and running it while focus
  // is elsewhere (e.g. another window took it mid-gesture) turns this into a
  // synchronous focus fight. Losing one copy is the cheaper failure.
  if (typeof document.hasFocus === "function" && !document.hasFocus()) {
    restoreFocus?.();
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    // Clipboard access is best effort; terminal selection must never break input.
  } finally {
    document.body.removeChild(textarea);
    restoreFocus?.();
  }
  return copied;
}

function copyTextToClipboard(text: string, restoreFocus?: () => void, canUseFallback = () => true): void {
  if (text.trim().length < MIN_AUTO_COPY_SELECTION_LENGTH) {
    restoreFocus?.();
    return;
  }
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    void clipboard
      .writeText(text)
      .then(() => restoreFocus?.())
      .catch(() => canUseFallback() ? fallbackCopyTextToClipboard(text, restoreFocus) : false)
      .then((fallbackResult) => {
        if (typeof fallbackResult === "boolean") {
          showCopyResultToast(text, fallbackResult);
        } else {
          showCopyResultToast(text, true);
        }
      });
    return;
  }
  showCopyResultToast(text, canUseFallback() ? fallbackCopyTextToClipboard(text, restoreFocus) : false);
}

export function disposeSelectionCopyListener(currentTerm: Terminal | null | undefined): void {
  if (!currentTerm) return;
  const existing = terminalSelectionCopyListeners.get(currentTerm);
  if (!existing) return;
  existing.dispose();
  terminalSelectionCopyListeners.delete(currentTerm);
}

export function registerSelectionCopyListener(currentTerm: Terminal, sessionId: string): void {
  disposeSelectionCopyListener(currentTerm);

  let selectionDirty = false;
  let copyTimer: number | null = null;
  let lastNonEmptySelection = "";
  let copyFocusRevision = useUiStore.getState().focusRevision;
  const selectionDisposable = currentTerm.onSelectionChange(() => {
    selectionDirty = true;
  });

  const readSelectionForCopy = (): string => {
    const selectedText = currentTerm.getSelection();
    return selectedText || lastNonEmptySelection;
  };

  const copySelectedText = (): void => {
    const revision = copyFocusRevision;
    const selectionStillCurrent = (): boolean => useUiStore.getState().focusRevision === revision
      && !isNonTerminalEditor(currentTerm.element?.ownerDocument.activeElement);
    const restoreSelectionFocus = (): void => {
      if (!selectionStillCurrent()) return;
      if (isActiveTerminalInputTarget(sessionId)) {
        focusTerminalSoon(currentTerm, sessionId);
        return;
      }
      refocusActiveTerminalIfNeeded();
    };
    const selectedText = readSelectionForCopy();
    if (!selectedText) {
      restoreSelectionFocus();
      return;
    }
    restoreSelectionFocus();
    copyTextToClipboard(selectedText, restoreSelectionFocus, selectionStillCurrent);
    lastNonEmptySelection = "";
  };

  const flushSelectionCopy = (event?: Event) => {
    if (event instanceof MouseEvent && event.button !== 0) {
      selectionDirty = false;
      return;
    }
    if (typeof PointerEvent !== "undefined" && event instanceof PointerEvent && event.button !== 0) {
      selectionDirty = false;
      return;
    }
    if (!selectionDirty) return;
    selectionDirty = false;
    if (copyTimer !== null) {
      window.clearTimeout(copyTimer);
    }
    // Snapshot only at the copy gesture, before later output can clear it.
    lastNonEmptySelection = currentTerm.getSelection();
    copyFocusRevision = useUiStore.getState().focusRevision;
    copyTimer = window.setTimeout(() => {
      copyTimer = null;
      copySelectedText();
    }, 0);
  };

  const win = currentTerm.element?.ownerDocument.defaultView ?? window;
  const termElement = currentTerm.element;
  const resetSelectionSnapshot = () => {
    lastNonEmptySelection = "";
  };
  const flushContextMenuSelectionCopy = () => {
    if (copyTimer !== null) {
      window.clearTimeout(copyTimer);
    }
    lastNonEmptySelection = currentTerm.getSelection();
    copyFocusRevision = useUiStore.getState().focusRevision;
    copyTimer = window.setTimeout(() => {
      copyTimer = null;
      selectionDirty = false;
      copySelectedText();
    }, 0);
  };
  win.addEventListener("pointerdown", resetSelectionSnapshot, true);
  win.addEventListener("mousedown", resetSelectionSnapshot, true);
  win.addEventListener("pointerup", flushSelectionCopy, true);
  win.addEventListener("mouseup", flushSelectionCopy, true);
  win.addEventListener("touchend", flushSelectionCopy, true);
  termElement?.addEventListener("contextmenu", flushContextMenuSelectionCopy);
  terminalSelectionCopyListeners.set(currentTerm, {
    dispose: () => {
      selectionDisposable.dispose();
      if (copyTimer !== null) {
        window.clearTimeout(copyTimer);
        copyTimer = null;
      }
      win.removeEventListener("pointerdown", resetSelectionSnapshot, true);
      win.removeEventListener("mousedown", resetSelectionSnapshot, true);
      win.removeEventListener("pointerup", flushSelectionCopy, true);
      win.removeEventListener("mouseup", flushSelectionCopy, true);
      win.removeEventListener("touchend", flushSelectionCopy, true);
      termElement?.removeEventListener("contextmenu", flushContextMenuSelectionCopy);
    },
  });
}
