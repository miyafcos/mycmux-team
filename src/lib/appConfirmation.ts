import { getCurrentWindow } from "@tauri-apps/api/window";
import { captureOverlayFocus, isolateOverlayBackground, overlayPortalTarget } from "./overlayIsolation";

export interface AppConfirmationOptions {
  title?: string;
  kind?: "info" | "warning" | "error";
  okLabel?: string;
  cancelLabel?: string;
  closingTabs?: readonly string[];
  /** The person asked for this from outside the window (its taskbar button): a minimized one must come back to be answered. */
  restoreWindow?: boolean;
}

type Request = {
  message: string;
  options: AppConfirmationOptions;
  resolve: (accepted: boolean) => void;
};
const queue: Request[] = [];
let dismissActive: ((accepted: boolean) => void) | null = null;

/** Every webview owns its queue. Closing it is always a negative answer. */
export function cancelAppConfirmations(): boolean {
  const pending = queue.splice(0);
  const dismiss = dismissActive;
  dismiss?.(false);
  for (const request of pending) request.resolve(false);
  return dismiss !== null || pending.length > 0;
}

/** A DOM modal never enters the platform dialog's nested message loop. */
export function confirm(message: string, options: AppConfirmationOptions = {}): Promise<boolean> {
  if (typeof document === "undefined" || !document.body) return Promise.resolve(false);
  return new Promise((resolve) => {
    queue.push({ message, options, resolve });
    showNext();
  });
}

function showNext(): void {
  if (dismissActive) return;
  const request = queue.shift();
  if (!request) return;
  const target = overlayPortalTarget();
  const focus = captureOverlayFocus(target);
  const backdrop = document.createElement("div");
  backdrop.className = "cmux-overlay-backdrop";
  backdrop.dataset.cmuxOverlayRoot = "true";
  backdrop.dataset.cmuxNativeWebviewOccluder = "true";
  // Drawn above the closing notice, so it keeps its keys and focus while a window closes (C3 R0).
  backdrop.dataset.cmuxAppConfirmation = "true";
  Object.assign(backdrop.style, {
    position: "fixed", inset: "0", display: "flex", alignItems: "center",
    justifyContent: "center", padding: "var(--cmux-overlay-gutter)",
    zIndex: "calc(var(--cmux-overlay-z-top) + 1)",
  });
  const panel = document.createElement("div");
  panel.className = "cmux-overlay-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", request.options.title ?? "mycmux");
  Object.assign(panel.style, {
    width: "var(--cmux-overlay-dialog-width)", maxWidth: "100%",
    maxHeight: "calc(100vh - 32px)", overflow: "auto",
    background: "var(--cmux-popover)", color: "var(--cmux-text)",
    border: "1px solid var(--cmux-border)", borderRadius: "var(--cmux-overlay-radius)",
    boxShadow: "var(--cmux-shadow-dialog)", padding: "var(--cmux-space-6)",
    fontSize: "var(--cmux-font-size-md)",
  });
  const title = document.createElement("h2");
  title.textContent = request.options.title ?? "mycmux";
  Object.assign(title.style, { margin: "0 0 12px", fontSize: "inherit" });
  const body = document.createElement("p");
  body.textContent = request.message;
  Object.assign(body.style, { margin: "0 0 20px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" });
  const actions = document.createElement("div");
  Object.assign(actions.style, { display: "flex", justifyContent: "flex-end", gap: "8px" });
  const cancel = document.createElement("button");
  const accept = document.createElement("button");
  for (const button of [cancel, accept]) {
    button.type = "button";
    Object.assign(button.style, {
      border: "1px solid var(--cmux-border)", borderRadius: "5px",
      background: "var(--cmux-hover)", color: "var(--cmux-text)",
      padding: "6px 12px", fontSize: "inherit", cursor: "pointer",
    });
  }
  cancel.textContent = request.options.cancelLabel ?? "キャンセル";
  accept.textContent = request.options.okLabel ?? "OK";
  actions.append(cancel, accept);
  panel.append(title, body);
  const scrollAreas: HTMLElement[] = [];
  if (request.options.closingTabs?.length) {
    // A max-height alone does not constrain max-content grid tracks. Give the list the remaining height.
    Object.assign(panel.style, {
      display: "flex", flexDirection: "column",
      boxSizing: "border-box", overflow: "hidden", rowGap: "min(2vh, 12px)", padding: "min(3vh, var(--cmux-space-6))",
    });
    title.style.margin = "0";
    for (const fixed of [title, body, actions]) fixed.style.flexShrink = "0";
    // Leave room for both actions even with exceptionally long unsaved file names.
    body.style.maxHeight = "55vh";
    const list = document.createElement("ul");
    list.setAttribute("aria-label", "閉じるタブ");
    list.style.flexShrink = "1";
    list.style.paddingInlineStart = "1.5em";
    list.style.whiteSpace = "pre-wrap";
    for (const name of request.options.closingTabs) {
      const row = document.createElement("li");
      row.textContent = name;
      list.append(row);
    }
    panel.append(list);
    scrollAreas.push(body, list);
    for (const area of scrollAreas) {
      area.tabIndex = -1;
      Object.assign(area.style, { margin: "0", minHeight: "0", overflowY: "auto", overflowWrap: "anywhere" });
    }
  }
  panel.append(actions);
  backdrop.append(panel);
  const restoreBackground = isolateOverlayBackground(target, "confirmation", focus.origin);
  target.append(backdrop);
  let settled = false;
  const unlisteners: Array<Promise<() => void>> = [];
  const finish = (accepted: boolean) => {
    if (settled) return;
    settled = true;
    dismissActive = null;
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("beforeunload", windowClosed);
    window.removeEventListener("pagehide", windowClosed);
    for (const stop of unlisteners) void stop.then((unlisten) => unlisten()).catch(() => {});
    backdrop.remove();
    restoreBackground();
    focus.restore();
    request.resolve(accepted);
    showNext();
  };
  const windowClosed = () => { cancelAppConfirmations(); };
  // Let buttons receive their normal keys but keep them out of the shell's shortcuts.
  backdrop.onkeydown = (event) => event.stopPropagation();
  const keydown = (event: KeyboardEvent) => {
    // Forwarded shortcuts from child webviews can target the window directly.
    if (event.target === event.currentTarget) {
      event.stopImmediatePropagation();
      return;
    }
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(false);
    } else if (event.key === "Tab") {
      event.preventDefault();
      event.stopImmediatePropagation();
      const stops = [cancel, accept, ...scrollAreas.filter(area => area.scrollHeight > area.clientHeight)];
      const current = stops.findIndex(stop => stop === document.activeElement);
      const next = current < 0 ? 0 : (current + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
      stops[next].focus();
    } else if (!(event.target instanceof Node) || !backdrop.contains(event.target)) {
      event.stopImmediatePropagation();
    }
  };
  dismissActive = finish;
  cancel.onclick = () => finish(false);
  accept.onclick = () => finish(true);
  backdrop.onmousedown = (event) => {
    if (event.target === backdrop && event.button === 0) finish(false);
  };
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("beforeunload", windowClosed);
  window.addEventListener("pagehide", windowClosed);
  cancel.focus({ preventScroll: scrollAreas.length > 0 });
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const currentWindow = getCurrentWindow();
      // Raw listen avoids onCloseRequested's per-listener automatic destroy.
      // The persistence owner keeps control of the actual close operation.
      unlisteners.push(currentWindow.listen("tauri://close-requested", () => {
        if (!settled) windowClosed();
      }));
      unlisteners.push(currentWindow.once("tauri://destroyed", () => { if (!settled) windowClosed(); }));
      // Dispatch both at presentation time; a late show reply must not steal focus.
      if (request.options.restoreWindow) void currentWindow.unminimize().catch(() => {});
      void currentWindow.show().catch(() => {});
      void currentWindow.setFocus().catch(() => {});
    } catch { /* A missing native API must never approve an action. */ }
  }
}
