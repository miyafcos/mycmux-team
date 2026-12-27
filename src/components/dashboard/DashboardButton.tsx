import { useEffect, useRef } from "react";
import { captureInputFocusReturn } from "../../lib/focusController";
import { isNonTerminalEditor } from "../../lib/keybindings";

import { recordRecentKeystroke } from "../../stores/recentInputStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { dashboardStrings } from "./dashboardStrings";
import { DashboardIcon } from "../layout/DashboardIcon";

export function DashboardButton() {
  const open = useDashboardViewStore((state) => state.open);
  const toggle = useDashboardViewStore((state) => state.toggle);
  const returnToEditor = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (open || !returnToEditor.current) return;
    // DashboardView has already restored the selected terminal on unmount.
    const restore = returnToEditor.current;
    returnToEditor.current = null;
    const active = document.activeElement;
    if (document.hasFocus() && (active === document.body || active?.matches(".xterm-helper-textarea"))) restore();
  }, [open]);

  useEffect(() => {
    const record = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; data?: string }>).detail;
      if (typeof detail?.sessionId === "string" && typeof detail.data === "string") {
        recordRecentKeystroke(detail.sessionId, detail.data);
      }
    };
    window.addEventListener("mycmux:keystroke", record);
    return () => window.removeEventListener("mycmux:keystroke", record);
  }, []);

  return (
    <div style={{ height: 24, display: "flex", alignItems: "center" }}>
      <button
        type="button"
        className="cmux-title-btn"
        title={dashboardStrings.buttonTitle}
        aria-label={dashboardStrings.buttonTitle}
        aria-pressed={open}
        onMouseDown={event => { if (!open && event.button === 0) event.preventDefault(); }}
        onClick={() => {
          if (!open && isNonTerminalEditor(document.activeElement)) {
            returnToEditor.current = captureInputFocusReturn({ allowReselected: true });
          }
          toggle();
        }}
        style={{ background: "none", border: "none", color: "var(--cmux-text-secondary)", cursor: "pointer", padding: "3px 6px", borderRadius: 3, display: "flex", alignItems: "center" }}
      >
        {/* Drawn at 1:1, so a 1-unit stroke is one device pixel and the
            half-integer corners keep it inside a single pixel column
            instead of splitting it across two. Measured: 6% of the ink
            reached full strength before, 75% after. */}
        <DashboardIcon />
      </button>
    </div>
  );
}
