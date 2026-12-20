import { lazy, Suspense, useLayoutEffect, useRef, type ReactNode } from "react";
import { displayedBackground, useThemeStore } from "../../stores/themeStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useDashboardTerminalVisibility } from "../../lib/terminalVisibilityTracker";
import { useUiStore } from "../../stores/uiStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { focusController } from "../../lib/focusController";
import { LauncherCoveredContext } from "../../lib/tabAccounts";
import { dashboardStrings } from "./dashboardStrings";
import "./DashboardView.css";
import "./DetachedDashboardSurface.css";

const DetachedDashboardBackground = lazy(() => import("./DetachedDashboardBackground"));
const DashboardView = lazy(() => import("./DashboardView").then(module => ({ default: module.DashboardView })));

/** Keep terminals mounted while the shared dashboard occupies this shell. */
export function DetachedDashboardSurface({ children }: { children: ReactNode }) {
  const open = useDashboardViewStore(state => state.open);
  useDashboardTerminalVisibility(open);
  const close = useDashboardViewStore(state => state.close);
  const wallpaper = useThemeStore(state => displayedBackground(state).showOnDashboard === true);
  const wasOpen = useRef(false);
  const returnSession = useRef<string | null>(null);
  useLayoutEffect(() => {
    const ui = useUiStore.getState();
    if (open) {
      if (!wasOpen.current) returnSession.current = ui.activePaneId ?? ui.lastActivePaneId;
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const localTerminals = new Set(useWorkspaceListStore.getState().workspaces.flatMap(workspace => (
      workspace.panes.flatMap(pane => pane.tabs.filter(tab => !tab.type || tab.type === "terminal").map(tab => tab.sessionId))
    )));
    const candidates = [ui.activePaneId, ui.lastActivePaneId, returnSession.current]
      .filter((sessionId): sessionId is string => Boolean(sessionId && localTerminals.has(sessionId)));
    returnSession.current = null;
    const target = focusController.resolveEligibleTerminal(...candidates);
    if (target) focusController.focusEligibleTerminal(target);
  }, [open]);
  return <div className="cmux-detached-dashboard-host" style={{ flex: 1, minHeight: 0, minWidth: 0, position: "relative", overflow: "hidden" }}>
    <div data-detached-terminal="true" data-dashboard-terminals="true" aria-hidden={open} inert={open} style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column",
      visibility: open ? "hidden" : "visible", pointerEvents: open ? "none" : "auto" }}>
      <LauncherCoveredContext.Provider value={open}>{children}</LauncherCoveredContext.Provider>
    </div>
    {open && wallpaper && <Suspense fallback={null}><DetachedDashboardBackground /></Suspense>}
    {open && <Suspense fallback={<div role="region" aria-label={dashboardStrings.viewAriaLabel} className="cmux-dashboard-view">{dashboardStrings.buttonTitle}</div>}>
      <DashboardView onClose={close} />
    </Suspense>}
  </div>;
}
