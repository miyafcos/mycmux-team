import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { captureOverlayFocus, confirmationCovers, frontDialog, isolateOverlayBackground, overlayPortalTarget } from "../../lib/overlayIsolation";
import { holdDockedScreen, type DockLayout } from "../../lib/settingsDock";

type OverlaySize = "full" | "wide" | "dialog";
type OverlayLayer = "base" | "top";

interface OverlayShellProps {
  open: boolean;
  closing?: boolean;
  onClose: () => void;
  size?: OverlaySize;
  layer?: OverlayLayer;
  ariaLabel: string;
  id?: string;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  /**
   * Stand beside the app instead of over it, for a screen whose settings change
   * how the app looks: the app moves aside at its own size and stays visible.
   */
  dock?: DockLayout;
  onEscape?: () => boolean;
  children: ReactNode;
}

const sizeStyles: Record<OverlaySize, Pick<CSSProperties, "width" | "height">> = {
  full: {
    width: "var(--cmux-overlay-full-width)",
    height: "var(--cmux-overlay-full-height)",
  },
  wide: {
    width: "var(--cmux-overlay-wide-width)",
    height: "var(--cmux-overlay-wide-height)",
  },
  dialog: {
    width: "var(--cmux-overlay-dialog-width)",
    height: "var(--cmux-overlay-dialog-height)",
  },
};

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function isVisibleDisclosureTarget(element: HTMLElement): boolean {
  const closedDetails = element.closest("details:not([open])");
  if (!closedDetails) return true;
  return element.tagName === "SUMMARY" && element.parentElement === closedDetails;
}

function backdropStyle(layer: OverlayLayer): CSSProperties {
  return {
    position: "fixed",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "var(--cmux-overlay-gutter)",
    zIndex: layer === "top" ? "var(--cmux-overlay-z-top)" : "var(--cmux-overlay-z)",
  };
}

function panelStyle(size: OverlaySize): CSSProperties {
  // Fixed height: the dialog frame must not resize (and re-center) when
  // switching tabs — tab content scrolls inside instead.
  return {
    ...sizeStyles[size],
    background: "var(--cmux-popover)",
    border: "1px solid var(--cmux-border)",
    borderRadius: "var(--cmux-overlay-radius)",
    boxShadow: "var(--cmux-shadow-dialog)",
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
  };
}

export function OverlayShell({
  open,
  closing = false,
  onClose,
  size = "wide",
  layer = "base",
  ariaLabel,
  id,
  closeOnBackdrop = true,
  closeOnEscape = true,
  onEscape,
  dock,
  children,
}: OverlayShellProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const focusRef = useRef<ReturnType<typeof captureOverlayFocus> | null>(null);
  const isolationWasOpenedRef = useRef(false);
  const portalTarget = typeof document === "undefined" ? null : overlayPortalTarget();

  useLayoutEffect(() => {
    if (!open || !portalTarget) return;
    const panel = panelRef.current;
    if (!panel?.contains(document.activeElement)) focusRef.current = captureOverlayFocus(portalTarget);
    if (confirmationCovers(portalTarget)) return;
    // Set the fallback before a child effect focuses its requested field.
    panel?.focus();
  }, [open, portalTarget]);

  // A docked panel leaves the app usable for switching and scrolling, so nothing is made inert.
  const backgroundIsolationActive = (open || closing) && !dock;
  useLayoutEffect(() => {
    if (!backgroundIsolationActive || (closing && !isolationWasOpenedRef.current)) return;
    isolationWasOpenedRef.current = true;
    if (!portalTarget) return;
    return isolateOverlayBackground(portalTarget, "overlay", focusRef.current?.origin ?? null);
  }, [backgroundIsolationActive, closing, portalTarget]);

  useEffect(() => () => focusRef.current?.restore(), []);

  // The fading backdrop no longer takes clicks, but the screen must still refuse them.
  const holdScreen = (open || closing) && dock !== undefined;
  useLayoutEffect(() => {
    if (holdScreen && panelRef.current && portalTarget) return holdDockedScreen(panelRef.current);
  }, [holdScreen, portalTarget]);

  const docked = open && !closing && dock !== undefined;
  const shift = dock?.side ? dock.shift : null;
  const panelWidth = dock?.side ? dock.panelWidth : null;
  useLayoutEffect(() => {
    if (!docked || !portalTarget) return;
    portalTarget.setAttribute("data-settings-dock", shift === null ? "below" : "side");
    if (shift !== null) portalTarget.style.setProperty("--cmux-dock-shift", `${shift}px`);
    if (panelWidth !== null) portalTarget.style.setProperty("--cmux-dock-panel-width", `${panelWidth}px`);
    return () => {
      portalTarget.style.removeProperty("--cmux-dock-panel-width");
      portalTarget.removeAttribute("data-settings-dock");
      portalTarget.style.removeProperty("--cmux-dock-shift");
    };
  }, [docked, shift, panelWidth, portalTarget]);

  useEffect(() => {
    if (!open || closing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" && event.key !== "Escape") return;
      const panel = panelRef.current;
      if (!panel || frontDialog() !== panel) return;
      if (event.key === "Tab") {
        const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
          .filter((element) => (
            element.getAttribute("aria-hidden") !== "true"
            && !element.closest("[inert], [hidden]")
            && isVisibleDisclosureTarget(element)
          ));
        if (focusable.length === 0) {
          event.preventDefault();
          panel.focus();
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (active === panel || !active || !panel.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (!focusable.includes(active) && typeof active.compareDocumentPosition === "function") {
          event.preventDefault();
          const target = event.shiftKey
            ? [...focusable].reverse().find((el) => Boolean(active.compareDocumentPosition(el) & 2)) ?? last
            : focusable.find((el) => Boolean(active.compareDocumentPosition(el) & 4)) ?? first;
          target.focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === "Escape" && closeOnEscape) {
        event.preventDefault();
        if (onEscape?.()) return;
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [closeOnEscape, closing, onClose, onEscape, open]);

  const overlay = (
    <div
      data-cmux-overlay-root="true"
      className={`cmux-overlay-backdrop${closing ? " is-closing" : ""}`}
      data-dock={dock ? (dock.side ? "side" : "below") : undefined}
      inert={closing ? true : undefined}
      aria-hidden={closing ? true : undefined}
      style={backdropStyle(layer)}
      onMouseDown={(event) => {
        if (!closing && closeOnBackdrop && (event.button ?? 0) === 0 && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        id={id}
        ref={panelRef}
        className={`cmux-overlay-panel${closing ? " is-closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        style={dock
          ? { ...panelStyle(size), width: dock.side ? dock.panelWidth : "100%", height: dock.side ? "100%" : "57%" }
          : panelStyle(size)}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
  return portalTarget ? createPortal(overlay, portalTarget) : overlay;
}
