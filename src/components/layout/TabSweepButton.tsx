import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { OVERLAY_EXIT_MS, useDeferredUnmount } from "../../hooks/useDeferredUnmount";
import { SweepIcon } from "../icons/ChromeIcons";
import { isDetachedDashboardHost } from "../../lib/dashboardHost";
import { isEditableTarget } from "../../lib/keybindings";
import { isScreenDocked } from "../../lib/settingsDock";
import { frontDialog } from "../../lib/overlayIsolation";
import { useUiStore } from "../../stores/uiStore";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { TAB_SWEEP_OPEN_EVENT } from "./tabSweep";
import { TabSweepPanel } from "./TabSweepPanel";
import { runAutoSweep, type AutoSweepReview, type ConfirmAutoSweep } from "./tabSweepAuto";

/**
 * Judgment runs in the background; the existing panel owns human confirmation.
 * TAB_SWEEP_OPEN_EVENT also opens the manual detail and recovery path.
 */
export function TabSweepButton({ panelOnly = false }: { panelOnly?: boolean }) {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [review, setReview] = useState<AutoSweepReview | null>(null);
  const resolveReviewRef = useRef<((ids: readonly string[] | null) => void) | null>(null);
  const reviewHostActiveRef = useRef(true);
  const openedDashboard = useRef(false);
  const { mounted, closing } = useDeferredUnmount(open, OVERLAY_EXIT_MS);

  const openPanel = useCallback(() => setOpen(true), []);
  const finishReview = useCallback((ids: readonly string[] | null) => {
    resolveReviewRef.current?.(ids);
    resolveReviewRef.current = null;
    setReview(null);
    setOpen(false);
  }, []);
  const closePanel = useCallback(() => {
    finishReview(null);
    if (openedDashboard.current) {
      openedDashboard.current = false;
      useDashboardViewStore.getState().close();
    }
  }, [finishReview]);
  const confirmSweep: ConfirmAutoSweep = useCallback((nextReview) => {
    if (!reviewHostActiveRef.current) return Promise.resolve(null);
    return new Promise((resolve) => {
      resolveReviewRef.current = resolve;
      setReview(nextReview);
      setOpen(true);
    });
  }, []);
  useEffect(() => {
    reviewHostActiveRef.current = true;
    return () => {
      reviewHostActiveRef.current = false;
      resolveReviewRef.current?.(null);
      resolveReviewRef.current = null;
    };
  }, []);
  const startAutoSweep = useCallback(() => {
    if (running) return;
    setRunning(true);
    void runAutoSweep(confirmSweep).catch(() => undefined).finally(() => setRunning(false));
  }, [confirmSweep, running]);

  useLayoutEffect(() => {
    const handleOpen = (event: Event) => {
      if (event instanceof CustomEvent && event.detail?.openedDashboard) openedDashboard.current = true;
      openPanel();
    };
    // AppShell leaves shortcuts to the dashboard while it is open.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat
        || isEditableTarget(event.target) || isDetachedDashboardHost() || isScreenDocked()
        || useKeybindingStore.getState().getActionsForEvent(event)[0] !== "tab.sweep"
        || (useUiStore.getState().workspaceSetupVisible && !useDashboardViewStore.getState().open) || frontDialog()) return;
      event.preventDefault();
      event.stopPropagation();
      openPanel();
    };
    window.addEventListener(TAB_SWEEP_OPEN_EVENT, handleOpen);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener(TAB_SWEEP_OPEN_EVENT, handleOpen);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openPanel]);

  const panel = (
    <TabSweepPanel
      open={open}
      visible={mounted}
      closing={closing}
      onClose={closePanel}
      autoReview={review}
      onConfirmSweep={(ids) => finishReview(ids)}
    />
  );
  if (panelOnly) return mounted ? panel : null;
  return (
    <div className="cmux-minimap-tab-sweep">
      <button
        type="button"
        className="cmux-minimap-tab-sweep-button"
        title={running ? "タブ掃除中…" : "タブ掃除"}
        aria-label="タブ掃除"
        aria-busy={running}
        aria-expanded={open}
        aria-controls="tab-sweep-panel"
        onClick={startAutoSweep}
      >
        <SweepIcon />
        <span>タブ掃除</span>
      </button>
      {panel}
    </div>
  );
}
