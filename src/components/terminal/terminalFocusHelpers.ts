import type { Terminal } from "@xterm/xterm";
import { focusController } from "../../lib/focusController";
import { forgetSessionDraft } from "../../lib/inputLineDraft";
import { usePaneMetadataStore, useUiStore } from "../../stores/workspaceStore";
import { registerTerminalCacheEvictionCleanup } from "./terminalCache";

/** A slow launch must yield even to a click that leaves focus on the document body. */
export function captureTerminalOpenFocus(sessionId: string, container: HTMLElement) {
  const doc = container.ownerDocument;
  const { activePaneId, focusRevision } = useUiStore.getState();
  if (activePaneId !== sessionId || (doc.activeElement !== doc.body
    && doc.activeElement !== container.closest("[data-dnd-pane-id]"))) return;
  let pending = true;
  const cancel = () => {
    pending = false;
    doc.removeEventListener("pointerdown", cancel, true);
    doc.removeEventListener("focusin", cancel, true);
  };
  doc.addEventListener("pointerdown", cancel, true);
  doc.addEventListener("focusin", cancel, true);
  const focus = () => {
    if (!pending || !doc.hasFocus()) return;
    cancel();
    const ui = useUiStore.getState();
    if (ui.focusRevision !== focusRevision || ui.activePaneId !== sessionId
      || container.closest("[hidden],[data-terminal-pane-hidden]") || container.parentElement?.closest("[inert]")) return;
    focusController.focusSessionSoon(sessionId, {
      immediate: true, requireRegisteredTarget: true, requireEligibleTerminal: true,
    });
  };
  return { focus, cancel };
}

const TERMINAL_PLAIN_INPUT_KEYS = new Set([
  "Backspace",
  "Delete",
  "Enter",
  "Escape",
  "Tab",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Insert",
]);

registerTerminalCacheEvictionCleanup((sessionId) => {
  focusController.clearSession(sessionId);
  forgetSessionDraft(sessionId);
});

export function markTerminalHasLiveOutput(sessionId: string): void {
  focusController.markTerminalHasLiveOutput(sessionId);
}

export function hasTerminalLiveOutput(sessionId: string): boolean {
  return focusController.hasTerminalLiveOutput(sessionId);
}

export function allowInactiveTerminalPointerFocus(sessionId: string): void {
  focusController.request("pointer", { sessionId, action: "pending", focus: false });
}

export function isPlainTerminalInputEvent(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  return e.key.length === 1 || TERMINAL_PLAIN_INPUT_KEYS.has(e.key);
}

export function terminalContainsActiveElement(currentTerm: Terminal): boolean {
  const element = currentTerm.element;
  const activeElement = element?.ownerDocument.activeElement;
  return Boolean(element && activeElement && element.contains(activeElement));
}

export function focusTerminalSoon(currentTerm: Terminal, sessionId?: string): void {
  if (sessionId) {
    focusController.focusSessionSoon(sessionId);
    return;
  }
  try {
    currentTerm.focus();
  } catch {
    // Terminal may have been disposed between copy completion and focus restore.
  }
}

export function focusTerminalIfNeeded(currentTerm: Terminal, sessionId?: string): void {
  if (terminalContainsActiveElement(currentTerm)) return;
  focusTerminalSoon(currentTerm, sessionId);
}

export function isActiveTerminalInputTarget(sessionId: string): boolean {
  return useUiStore.getState().activePaneId === sessionId;
}

export function clearActiveTerminalNotification(sessionId: string): void {
  usePaneMetadataStore.getState().clearNotification(sessionId);
}

export function refocusActiveTerminalIfNeeded(): void {
  focusController.focusSessionSoon(useUiStore.getState().activePaneId);
}

export function shouldAcceptTerminalInput(sessionId: string): boolean {
  return focusController.shouldAcceptTerminalInput(sessionId);
}

export function shouldSuppressWheelFocusInput(sessionId: string): boolean {
  return focusController.shouldSuppressWheelFocusInput(sessionId);
}

export function registerTerminalFocusSync(currentTerm: Terminal, sessionId: string, isEligible: () => boolean,
  alternateTarget?: () => { focus: () => void; containsActiveElement: () => boolean } | null): () => void {
  const element = currentTerm.element;
  if (!element) return () => {};

  const unregister = focusController.registerTerminal(sessionId, {
    focus: () => { const alternate = alternateTarget?.(); if (alternate) alternate.focus(); else currentTerm.focus(); },
    containsActiveElement: () => alternateTarget?.()?.containsActiveElement() ?? terminalContainsActiveElement(currentTerm),
    clearNotification: () => clearActiveTerminalNotification(sessionId),
    isEligible: () => element.isConnected && isEligible(),
  });
  const syncFocusedTerminal = (): void => {
    focusController.observeTerminalFocusIn(sessionId);
  };

  element.addEventListener("focusin", syncFocusedTerminal);
  return () => {
    element.removeEventListener("focusin", syncFocusedTerminal);
    unregister();
  };
}

export function registerTerminalWheelFocusGuard(currentTerm: Terminal, sessionId: string): () => void {
  const element = currentTerm.element;
  if (!element) return () => {};

  const guardWheelFocus = (): void => {
    const activePaneId = useUiStore.getState().activePaneId;
    focusController.request("wheel", { sessionId, previousSessionId: activePaneId, action: "observe" });
  };

  const cancelWheelFocusGuard = (): void => {
    focusController.request("wheel", { sessionId: null, action: "observe" });
  };

  element.addEventListener("wheel", guardWheelFocus, { capture: true, passive: true });
  element.addEventListener("pointerdown", cancelWheelFocusGuard, { capture: true });
  element.addEventListener("mousedown", cancelWheelFocusGuard, { capture: true });

  return () => {
    element.removeEventListener("wheel", guardWheelFocus, true);
    element.removeEventListener("pointerdown", cancelWheelFocusGuard, true);
    element.removeEventListener("mousedown", cancelWheelFocusGuard, true);
  };
}
