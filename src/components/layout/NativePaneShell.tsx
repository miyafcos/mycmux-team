import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import WorkspaceView from "../workspace/WorkspaceView";
import PaneDragOverlay from "../workspace/PaneDragOverlay";
import { buildThemeVars } from "./themeVars";
import { attachGlobalFontZoom } from "../terminal/terminalMouseInputFilter";
import { isMacPlatform } from "../../lib/keybindings";
import { useThemeStore } from "../../stores/themeStore";
import { useTearoutStore, regrabTearoutWindow } from "../../lib/tearout/runtime";
import { nativePaneTearoutEnabled } from "../../lib/tearout/feature";
import { useSettingsStore } from "../../stores/settingsStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { hasDirtyArtifactDrafts, type ArtifactDiscardConsent } from "../../stores/artifactDraftStore";
import { windowHasUnsentDrafts } from "../../lib/tearout/dockDrafts";
import { confirmPaneClose } from "../../lib/paneCloseConfirmation";
import { useDetachedPaneTitle } from "./useDetachedPaneTitle";
import { closePreparedTrialWindow, closeWindowWorkspacesAndDestroy, prepareTrialWindowClose } from "./SocketListener";
import { agentWireTrialBoot, cancelPreparedTrialClose, trialClosePresentation } from "../../lib/agentWireProduct";
import { tearoutStrings } from "./tearoutStrings";
import {
  beginTrialClose, clearClosingNotice, endTrialClose, showClosingNotice, showTabClosingNotice, turnAwayTrialClose,
} from "../../stores/closingNoticeStore";
import { TearoutRecord } from "../../lib/tearout/record";
import { windowLabel } from "../../lib/windowContext";
import { getWindowFragments } from "../../lib/ipc";
import { WindowControls, buttonStyle } from "./WindowControls";
import { DashboardIcon } from "./DashboardIcon";
import { dashboardStrings } from "../dashboard/dashboardStrings";
import { toggleDetachedDashboard } from "./openDashboardForTab";
import { DetachedDashboardSurface } from "../dashboard/DetachedDashboardSurface";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { mountDetachedDashboardHost } from "../../lib/dashboardHost";
import { handleDetachedDashboardKey } from "../../lib/detachedDashboardKeys";
import { reopenClosedTrialWindow } from "../../lib/trialClosedTab";
import { reopenLatestClosedTab } from "../../lib/closedTabRestore";
import { TAB_RESTORE_CLOSED_EVENT } from "./tabSweep";
import { localTearoutRefusal, LocalTearoutRefusal } from "../../lib/tearout/operation";
import { recordTearoutRefusal } from "../../lib/tearout/refusal";
import { windowsNativeBand } from "../../lib/tearout/windowBehavior";

/** The same live pane renderer and drag feedback, without a sidebar. */
export default function NativePaneShell() {
  const theme = useThemeStore();
  const workspaces = useWorkspaceListStore((state) => state.workspaces);
  const panes = workspaces.flatMap((workspace) => workspace.panes);
  const tabs = panes.flatMap((pane) => pane.tabs);
  const title = useDetachedPaneTitle(tabs);
  const [failed, setFailed] = useState(false);
  const [closing, setClosing] = useState(false);
  const stopBand = useRef(() => {});
  const windowsBand = windowsNativeBand(useSettingsStore((state) => state.nativePaneTearoutEnabled));
  const lastPress = useRef<{ at: number; x: number; y: number; moved: boolean } | null>(null);
  const toggledAt = useRef(0);
  const bandMoving = useRef(false);
  const bandOwner = useRef<symbol | null>(null);
  const bandRecordId = useRef<string | null>(null);
  const dashboardOpen = useDashboardViewStore(state => state.open);
  useLayoutEffect(mountDetachedDashboardHost, []);
  // A torn-out window has no window-wide zoom; only its conversations take Ctrl+wheel here.
  useEffect(() => attachGlobalFontZoom(window, { conversationOnly: true }), []);
  useLayoutEffect(() => {
    if (tabs.length) return;
    // A native tearout window can remain mounted while its last tab returns.
    useDashboardViewStore.setState({ open: false, selectedTabId: null, chatColumnTabIds: [],
      pinnedChatColumnTabIds: [], previewColumn: null, yourTurnTabId: null, pendingDashboardRequest: null, userTurnRequests: {} });
  }, [tabs.length]);
  useEffect(() => {
    const reopen = agentWireTrialBoot() ? () => { void reopenClosedTrialWindow(); }
      : () => { void reopenLatestClosedTab(undefined, { sameWorkspaces: true }); };
    const keydown = (event: KeyboardEvent) => handleDetachedDashboardKey(event, undefined, reopen);
    window.addEventListener(TAB_RESTORE_CLOSED_EVENT, reopen);
    window.addEventListener("keydown", keydown);
    return () => {
      window.removeEventListener(TAB_RESTORE_CLOSED_EVENT, reopen);
      window.removeEventListener("keydown", keydown);
    };
  }, []);
  useEffect(() => () => stopBand.current(), []);
  const beginBand = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY, id: event.pointerId, at: Date.now() };
    const native = workspaces.length === 1 && nativePaneTearoutEnabled(useSettingsStore.getState().nativePaneTearoutEnabled);
    const kind = panes.length > 1 ? "workspace" : tabs.length > 1 ? "tab" : "pane";
    const makeRecord = (id = crypto.randomUUID()) => {
      const record = new TearoutRecord(id, tabs[0]?.id ?? workspaces[0]?.id ?? "missing", windowLabel(), start.at, kind, tabs.length);
      record.input?.(event.nativeEvent, "band"); return record;
    };
    const refusal = localTearoutRefusal() ?? (bandOwner.current ? new LocalTearoutRefusal("moving", "overlap", "band", bandRecordId.current) : null);
    if (refusal) { void recordTearoutRefusal(makeRecord(), refusal); return; }
    stopBand.current();
    const owner = Symbol(); bandOwner.current = owner;
    const release = () => {
      if (bandOwner.current !== owner) return;
      bandOwner.current = null; bandRecordId.current = null; bandMoving.current = false;
    };
    const regrab = () => {
      const record = makeRecord(); bandRecordId.current = record.id;
      return regrabTearoutWindow(record, (sample) => {
        if (bandOwner.current !== owner) return;
        release();
        if (lastPress.current) lastPress.current.moved = sample.moved === true;
      });
    };
    const failedMove = (error: unknown) => {
      release();
      if (error instanceof LocalTearoutRefusal && error.phase === "moving") {
        lastPress.current = null; return;
      }
      setFailed(true); console.warn("[tearout] band move failed", error);
    };
    if (windowsBand) {
      const previous = lastPress.current;
      if (previous && !previous.moved && !bandMoving.current && start.at - previous.at < 300
        && Math.hypot(start.x - previous.x, start.y - previous.y) < 9) {
        release();
        lastPress.current = null;
        toggledAt.current = start.at;
        void getCurrentWindow().toggleMaximize().catch(failedMove);
        return;
      }
      lastPress.current = { at: start.at, x: start.x, y: start.y, moved: false };
      bandMoving.current = true;
      // Windows owns the move immediately, including restore-under-cursor.
      void (native ? regrab() : getCurrentWindow().startDragging().finally(release))
        .catch(failedMove);
      return;
    }
    // Mac and the OFF route retain their existing pointer threshold.
    let started = false;
    const cleanup = () => {
      if (!started) release();
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== start.id || Math.hypot(next.clientX - start.x, next.clientY - start.y) < 9) return;
      started = true; bandMoving.current = true;
      cleanup();
      void (native ? regrab() : getCurrentWindow().startDragging().finally(release)).catch(failedMove);
    };
    stopBand.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };
  const doubleClickBand = (event: React.MouseEvent<HTMLElement>) => {
    if (!windowsBand || (event.target as HTMLElement).closest("button") || bandMoving.current
      || lastPress.current?.moved || Date.now() - toggledAt.current < 100) return;
    lastPress.current = null;
    void getCurrentWindow().toggleMaximize().catch((error) => {
      setFailed(true); console.warn("[tearout] maximize failed", error);
    });
  };
  const close = async () => {
    if (closing) return;
    setClosing(true);
    // The window's X, Alt+F4 and the taskbar hold the same mark (C3 R0 review R3-1): a close begun one
    // way is not prepared, asked or cancelled by a request the other way.
    let trialMark: number | undefined;
    try {
      if (agentWireTrialBoot()) {
        trialMark = beginTrialClose();
        if (trialMark === undefined) {
          turnAwayTrialClose();
          return;
        }
      }
      const peerWindowCount = tabs.length > 1
        ? new Set((await getWindowFragments()).map((fragment) => fragment.window_label)
          .filter((label) => label && label !== windowLabel())).size
        : 0;
      const approvedDrafts: ArtifactDiscardConsent = new Set();
      if (agentWireTrialBoot()) {
        const plan = await prepareTrialWindowClose();
        if (!plan) return;
        // Words shown below are taken down unless the window went (C3 R0 review Q-2); only these words
        // (review R2-1).
        let wordsUp: number | undefined;
        try {
          const { panes: confirmedPanes, targetLabels } = trialClosePresentation(
            plan, useWorkspaceListStore.getState().workspaces, { kind: "window" },
          );
          const scope = targetLabels.length === 1 ? "pane" : "window";
          if ((targetLabels.length || hasDirtyArtifactDrafts() || windowHasUnsentDrafts()) && !await confirmPaneClose(confirmedPanes, scope,
            { peerWindowCount, targetLabels, closingWindow: true, approvedDrafts })) return;
          // As on a window's X, say what is happening while the tabs are stopped, in the words of the
          // confirmation just answered. A window with nothing to stop asks nothing and shows nothing.
          if (targetLabels.length) {
            wordsUp = scope === "pane" ? showTabClosingNotice() : showClosingNotice(peerWindowCount);
          }
          if (await closePreparedTrialWindow(plan, approvedDrafts)) wordsUp = undefined;
        } finally {
          if (wordsUp !== undefined) clearClosingNotice(wordsUp);
          await cancelPreparedTrialClose(plan);
        }
        return;
      }
      if (!await confirmPaneClose(panes, tabs.length === 1 ? "pane" : "window", { peerWindowCount, closingWindow: true, approvedDrafts })) return;
      await closeWindowWorkspacesAndDestroy(approvedDrafts);
    } catch (error) {
      setFailed(true);
      console.warn("[tearout] close failed", error);
    } finally {
      endTrialClose(trialMark);
      setClosing(false);
    }
  };
  const themeVars = buildThemeVars({
    ...theme, background: theme.themeTweaks.background, isMac: isMacPlatform(), mediaActive: false,
  });
  return <div data-native-pane-shell="true" data-cmux-themed-root="true" style={{ ...themeVars,
    display: "flex", flexDirection: "column", width: "100%", height: "100%", position: "relative", background: "var(--cmux-bg)" }}>
    <div data-native-pane-band="true" onPointerDown={beginBand} onDoubleClick={doubleClickBand} style={{ height: "var(--cmux-dashboard-band-height)", flex: "0 0 var(--cmux-dashboard-band-height)", display: "flex", alignItems: "center",
      padding: "0 6px 0 10px", userSelect: "none", touchAction: "none", background: "var(--cmux-surface)",
      borderBottom: "1px solid var(--cmux-border-hairline)", color: "var(--cmux-text-secondary)" }}>
      <span title={title} style={{ flex: 1, fontSize: "var(--cmux-font-size-sm)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
      {!dashboardOpen ? <button type="button" className={windowsBand ? "cmux-title-btn" : undefined}
        title={dashboardStrings.buttonTitle} aria-label={dashboardStrings.buttonTitle} aria-pressed={dashboardOpen}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => toggleDetachedDashboard()}
        style={windowsBand ? buttonStyle : { height: 22, width: 22, display: "flex", alignItems: "center", justifyContent: "center",
          border: "none", borderRadius: "var(--cmux-radius-sm)", background: "transparent", color: "inherit", cursor: "pointer" }}>
        <DashboardIcon />
      </button> : null}
      {windowsBand ? <WindowControls onClose={() => { void close(); }} closing={closing}
        closeLabel={tearoutStrings.close} closeHint={tearoutStrings.closeHint} /> : <>
      <button type="button" aria-label={tearoutStrings.close} title={tearoutStrings.closeHint} disabled={closing}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { void close(); }} style={{ height: 22, width: 22, border: "none", borderRadius: "var(--cmux-radius-sm)",
          background: "transparent", color: "inherit", cursor: "pointer" }}>{"\u00d7"}</button>
      </>}
    </div>
    {failed && <div role="alert" style={{ fontSize: "var(--cmux-text-12)", padding: "4px 10px", color: "var(--cmux-red)" }}>{tearoutStrings.failed}</div>}
    <DetachedDashboardSurface><div style={{ flex: 1, minHeight: 0, position: "relative" }}><WorkspaceView /></div></DetachedDashboardSurface>
    <PaneDragOverlay />
  </div>;
}

export function TearoutSourceGap() {
  const gap = useTearoutStore((state) => state.gap);
  const label = useTearoutStore((state) => state.gapLabel);
  return gap ? <div aria-hidden="true" title={label} style={{ position: "fixed", left: gap.x, top: gap.y,
    width: gap.width, height: gap.height, border: "1px dashed var(--cmux-border)", opacity: 0.55,
    pointerEvents: "none", zIndex: 10000 }} /> : null;
}
