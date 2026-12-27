import { AlertTriangle, Info, X, XCircle } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import { useToastStore, type ToastKind } from "../../stores/toastStore";
import { toastStrings } from "../workspace/terminalPaneStrings";

const kindStyles: Record<ToastKind, { color: string; Icon: LucideIcon }> = {
  error: { color: "var(--cmux-red, #ff6b6b)", Icon: XCircle },
  warning: { color: "var(--cmux-yellow, #f5c542)", Icon: AlertTriangle },
  info: { color: "var(--cmux-accent, #7aa2f7)", Icon: Info },
};

// Leave the dashboard footer and the composer actions reachable.
const BOTTOM = 96;

export default function ToastHost() {
  const ordinaryToasts = useToastStore((state) => state.toasts);
  const reservationNotice = useToastStore((state) => state.transferReservationNotice);
  const dismissToast = useToastStore((state) => state.dismissToast);
  const [stack, setStack] = useState<HTMLDivElement | null>(null);

  // In a narrow window a list above the notices makes room for them by this much.
  useLayoutEffect(() => {
    if (!stack) return;
    const page = document.documentElement.style;
    const measure = () => {
      if (stack.offsetHeight) page.setProperty("--cmux-toast-room", `${BOTTOM + stack.offsetHeight}px`);
      else page.removeProperty("--cmux-toast-room");
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(stack);
    return () => {
      observer?.disconnect();
      page.removeProperty("--cmux-toast-room");
    };
  }, [stack]);

  if (ordinaryToasts.length === 0 && !reservationNotice) return null;

  const ordinaryHost = (
    <div
      ref={setStack}
      aria-live="polite"
      style={{
        position: "fixed",
        // A list open in this corner moves the notices beside it, and they narrow to fit.
        right: "var(--cmux-toast-right)",
        bottom: BOTTOM,
        zIndex: 240,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        width: "min(360px, calc(100vw - var(--cmux-toast-right) - 16px))",
        pointerEvents: "none",
      }}
    >
      {ordinaryToasts.map((toast) => {
        const { color, Icon } = kindStyles[toast.kind];
        const actions = (toast.actions ?? (toast.action ? [toast.action] : [])).slice(0, 2);
        return (
          <div
            key={toast.id}
            onClick={() => dismissToast(toast.id)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              dismissToast(toast.id);
            }}
            role={toast.kind === "error" ? "alert" : "status"}
            style={{
              display: "grid",
              gridTemplateColumns: "18px minmax(0, 1fr) auto",
              gap: 10,
              alignItems: "center",
              width: "100%",
              padding: "10px 12px",
              background: "var(--cmux-popover, #161616)",
              border: "1px solid var(--cmux-border, rgba(255,255,255,0.12))",
              borderRadius: 6,
              boxShadow: "var(--cmux-shadow-popover, 0 12px 32px rgba(0,0,0,0.4))",
              color: "var(--cmux-text, #ededed)",
              fontFamily: "inherit",
              fontSize: "var(--cmux-text-12)",
              lineHeight: 1.4,
              textAlign: "left",
              cursor: "pointer",
              pointerEvents: "auto",
            }}
          >
            <Icon size={16} color={color} aria-hidden="true" />
            <span style={{ overflowWrap: "anywhere" }}>{toast.message}</span>
            {actions.length > 0 ? (
              <span style={{ gridColumn: "2 / -1", gridRow: 2, display: "flex", flexWrap: "wrap", gap: 6 }}>
                {actions.map((action) => (
                  <button
                    key={action.label}
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      action.run();
                      dismissToast(toast.id);
                    }}
                    style={{
                      height: 26,
                      flexShrink: 0,
                      padding: "0 10px",
                      border: "1px solid var(--cmux-border)",
                      borderRadius: 5,
                      background: "transparent",
                      color: "var(--cmux-accent-text)",
                      fontFamily: "inherit",
                      fontSize: "var(--cmux-text-11)",
                      fontWeight: 700,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {action.label}
                  </button>
                ))}
              </span>
            ) : null}
            <button
              type="button"
              className="pane-action-btn"
              aria-label={toastStrings.close}
              title={toastStrings.close}
              onClick={(event) => {
                event.stopPropagation();
                dismissToast(toast.id);
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );

  return (
    <>
      {ordinaryHost}
      {reservationNotice ? (
        <div
          aria-live="polite"
          style={{
            position: "fixed",
            top: 16,
            left: 16,
            zIndex: 241,
            width: 320,
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "calc(100vh - 32px)",
            pointerEvents: "none",
          }}
        >
          <div
            role="status"
            onClick={() => dismissToast(reservationNotice.id)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              dismissToast(reservationNotice.id);
            }}
            style={{
              display: "grid",
              gridTemplateColumns: "18px minmax(0, 1fr) 18px",
              gap: 10,
              alignItems: "start",
              width: "100%",
              maxHeight: "inherit",
              boxSizing: "border-box",
              overflow: "hidden",
              padding: "10px 12px",
              background: "var(--cmux-popover, #161616)",
              border: "1px solid var(--cmux-border, rgba(255,255,255,0.12))",
              borderRadius: 6,
              boxShadow: "var(--cmux-shadow-popover, 0 12px 32px rgba(0,0,0,0.4))",
              color: "var(--cmux-text, #ededed)",
              fontFamily: "inherit",
              fontSize: "var(--cmux-text-12)",
              lineHeight: 1.4,
              textAlign: "left",
              pointerEvents: "auto",
            }}
          >
            <AlertTriangle size={16} color={kindStyles.warning.color} aria-hidden="true" />
            <span
              tabIndex={0}
              // Reading, selecting or scrolling the explanation must not dismiss it.
              onClick={(event) => event.stopPropagation()}
              style={{ minHeight: 0, maxHeight: "calc(100vh - 54px)", overflowY: "auto", overflowWrap: "anywhere" }}
            >
              {reservationNotice.message}
            </span>
            <button
              type="button"
              className="pane-action-btn"
              aria-label={toastStrings.close}
              title={toastStrings.close}
              onClick={(event) => {
                event.stopPropagation();
                dismissToast(reservationNotice.id);
              }}
              style={{ gridColumn: 3, gridRow: 1, alignSelf: "start", width: 18, height: 18 }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
