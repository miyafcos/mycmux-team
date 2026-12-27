import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { Workspace } from "../../types";
import { useSurfaceInk } from "../../lib/theme/surfaceInk";
import { readingPlan } from "../../lib/theme/readingSurfaces";
import "../theme/themeBackground.css";
import {
  useWorkspaceListStore,
  useWorkspaceLayoutStore,
  useUiStore,
} from "../../stores/workspaceStore";
import { isMainWindow, windowLabel } from "../../lib/windowContext";
import { attachGlobalFontZoom } from "../terminal/terminalMouseInputFilter";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "../../lib/constants";
import { sidebarStrings } from "../../lib/sidebarStrings";
import TabBar from "./TabBar";
import TitleBar from "./TitleBar";
import WorkspaceView from "../workspace/WorkspaceView";
import { LauncherCoveredContext } from "../../lib/tabAccounts";
import PaneDragOverlay from "../workspace/PaneDragOverlay";
import SavepointDragOverlay from "../online/SavepointDragOverlay";
import WorkspaceSetup from "../setup/WorkspaceSetup";
import { selectFirstWorkspaceTab, useNewWorkspace } from "../setup/useNewWorkspace";
import EmptyWorkspaceState from "../setup/EmptyWorkspaceState";
import type { WorkspaceSetupResult } from "../setup/WorkspaceSetup";
import {
  activeWorkspaceCwd,
  createWorkspaceAtCwd,
  resolveEmptyWorkspaceState,
} from "../../lib/workspaceBootstrap";
import SocketListener from "./SocketListener";
import { ResumeSessionsPanel } from "./ResumeSessionsPanel";
import KeybindingsModal from "./KeybindingsModal";
import CrsmPalette, { preloadCrsmSessions } from "../CommandPalette/CrsmPalette";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { canRunInComposer, isEditableTarget, isMacPlatform } from "../../lib/keybindings";
import { TERMINAL_SEARCH_EVENT } from "../terminal/terminalSearchEvents";
import { TAB_RESTORE_CLOSED_EVENT, openTabSweepInDashboard } from "./tabSweep";
import { openDashboardForActiveSession } from "./openDashboardForTab";
import { connectAppShellRequests, refusePendingAccountManagementRequests } from "../../lib/mainDashboardRequests";
import { DashboardView } from "../dashboard/DashboardView";
import { GroupingFlightHost } from "./GroupingFlightHost";
import { GroupingStatusBar } from "../dashboard/GroupingStatusBar";
import { displayedBackground, useThemeStore } from "../../stores/themeStore";
import ErrorBoundary from "../common/ErrorBoundary";
import { resolveCompositionPolicy } from "../../lib/theme/resolveTheme";
import {
  cachedWallpaperPath,
  downloadWallpaper,
  refreshWallpaperCache,
  useWallpaperCache,
} from "../../lib/wallpaperCache";
import { useCompositionStore, useEffectiveMediaActive } from "../../stores/compositionStore";
import { focusController } from "../../lib/focusController";
import { OVERLAY_EXIT_MS, useDeferredUnmount } from "../../hooks/useDeferredUnmount";
import { closePaneOperation } from "../../lib/paneCloseOperation";
import { beginLayoutOperation, isPreparingLayoutQuit } from "../../lib/layoutQuit";
import type { ArtifactDiscardConsent } from "../../stores/artifactDraftStore";
import { confirmPaneClose } from "../../lib/paneCloseConfirmation";
import { closeWorkspaceAfterConfirmation, prepareTrialWorkspaceClose } from "../../lib/workspaceClose";
import { agentWireTrialBoot, cancelPreparedTrialClose, trialClosePresentation } from "../../lib/agentWireProduct";
import { reopenClosedTrialWindow } from "../../lib/trialClosedTab";
import { reopenLatestClosedTab } from "../../lib/closedTabRestore";
import { loadClosedPanes, noteCloseByKey, withCloseSource } from "../../stores/closedPaneStore";
import { closeTrialConversation, selectedTrialPaneTab } from "../../stores/trialConversationStore";
import { useOnlineSavepointStore } from "../../stores/onlineSavepointStore";
import { paneContainsSession } from "../../stores/workspaceListStore";
import {
  resolveNextAttentionTarget,
  useSessionAttentionStore,
} from "../../stores/sessionAttentionStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useDashboardTerminalVisibility } from "../../lib/terminalVisibilityTracker";
import { isScreenDocked } from "../../lib/settingsDock";
import { frontDialog } from "../../lib/overlayIsolation";
import { buildThemeVars } from "./themeVars";
import { AppBackgroundLayer } from "../theme/AppBackgroundLayer";
export { dashboardTypographyVars, buildThemeVars } from "./themeVars";

type Direction = "up" | "down" | "left" | "right";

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

// Read back by the inline script in index.html before the React bundle loads,
// so a light theme no longer flashes the dark default ground on every launch.
const BOOT_CHROME_STORAGE_KEY = "mycmux-boot-chrome";

/**
 * Find the best pane to focus when navigating in a direction.
 * Uses actual DOM positions for accurate navigation in any layout.
 */
function findPaneInDirection(
  currentSessionId: string,
  direction: Direction,
  panes: { sessionId: string }[]
): string | null {
  const currentEl = document.querySelector<HTMLElement>(`[data-session-id="${currentSessionId}"]`);
  if (!currentEl) return null;
  
  const currentRect = currentEl.getBoundingClientRect();
  const currentCenterX = currentRect.left + currentRect.width / 2;
  const currentCenterY = currentRect.top + currentRect.height / 2;
  
  let bestCandidate: string | null = null;
  let bestScore = Infinity;
  
  for (const pane of panes) {
    if (pane.sessionId === currentSessionId) continue;
    
    const el = document.querySelector<HTMLElement>(`[data-session-id="${pane.sessionId}"]`);
    if (!el) continue;
    
    const rect = el.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    
    // Check if pane is in the correct direction
    let isInDirection = false;
    let primaryDistance = 0;
    let secondaryDistance = 0;
    
    switch (direction) {
      case "up":
        // Pane must be above (its bottom edge above our top edge, with some tolerance)
        isInDirection = rect.bottom <= currentRect.top + 5;
        primaryDistance = currentRect.top - rect.bottom; // Distance in primary direction
        secondaryDistance = Math.abs(centerX - currentCenterX); // Horizontal alignment
        break;
      case "down":
        // Pane must be below (its top edge below our bottom edge, with some tolerance)
        isInDirection = rect.top >= currentRect.bottom - 5;
        primaryDistance = rect.top - currentRect.bottom;
        secondaryDistance = Math.abs(centerX - currentCenterX);
        break;
      case "left":
        // Pane must be to the left (its right edge left of our left edge)
        isInDirection = rect.right <= currentRect.left + 5;
        primaryDistance = currentRect.left - rect.right;
        secondaryDistance = Math.abs(centerY - currentCenterY);
        break;
      case "right":
        // Pane must be to the right (its left edge right of our right edge)
        isInDirection = rect.left >= currentRect.right - 5;
        primaryDistance = rect.left - currentRect.right;
        secondaryDistance = Math.abs(centerY - currentCenterY);
        break;
    }
    
    if (!isInDirection || primaryDistance < 0) continue;
    
    // Score: prioritize closest in primary direction, then best alignment
    // Lower score = better candidate
    const score = primaryDistance + secondaryDistance * 0.5;
    
    if (score < bestScore) {
      bestScore = score;
      bestCandidate = pane.sessionId;
    }
  }
  
  return bestCandidate;
}

function paneMatchesSession(
  pane: { sessionId: string; tabs?: Array<{ sessionId: string }> },
  sessionId: string | null | undefined,
): boolean {
  return Boolean(
    sessionId
    && (pane.sessionId === sessionId || pane.tabs?.some((tab) => tab.sessionId === sessionId)),
  );
}

type PaneFocusOwner = { workspaceId: string; paneId: string };

function livePaneFocusOwner(target: Element | null, workspace: Workspace): PaneFocusOwner | null {
  const root = target?.closest<HTMLElement>("[data-dnd-pane-id],[data-pane-focus-pane-id]");
  const workspaceId = root?.dataset.paneFocusWorkspaceId ?? root?.dataset.dndWorkspaceId;
  const paneId = root?.dataset.paneFocusPaneId ?? root?.dataset.dndPaneId;
  if (!paneId || workspaceId !== workspace.id || !workspace.panes.some(pane => pane.id === paneId)) return null;
  return { workspaceId, paneId };
}

function trackDocumentPaneFocus(
  doc: Document,
  getWorkspace: () => Workspace | undefined,
  remember: (owner: PaneFocusOwner | null) => void,
): () => void {
  const ownerFor = (target: EventTarget | null): PaneFocusOwner | null => {
    const workspace = getWorkspace();
    const ElementConstructor = doc.defaultView?.Element;
    return workspace && ElementConstructor && target instanceof ElementConstructor && target.ownerDocument === doc
      ? livePaneFocusOwner(target, workspace) : null;
  };
  const onFocus = (event: FocusEvent) => remember(ownerFor(event.target));
  const onPointerDown = (event: PointerEvent) => { if (!ownerFor(event.target)) remember(null); };
  doc.addEventListener("focusin", onFocus, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    doc.removeEventListener("focusin", onFocus, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    remember(null);
  };
}

function closeKeySourcePaneId(event: KeyboardEvent, workspace: Workspace, lastFocusedPane: PaneFocusOwner | null = null): string | null {
  let target = event.target;
  if (target === window || (target instanceof Window && target.document === document)
    || target === document || target === document.body) {
    const active = document.activeElement;
    target = active instanceof HTMLIFrameElement || active instanceof HTMLEmbedElement ? active : null;
  }
  // DOM attributes identify a candidate only. Resolve it in this window's
  // live foreground workspace before treating it as an attributable source.
  const source = target instanceof Element ? livePaneFocusOwner(target, workspace) : null;
  if (source) return source.paneId;
  if (document.activeElement && document.activeElement !== document.body) return null;
  return lastFocusedPane?.workspaceId === workspace.id && workspace.panes.some(pane => pane.id === lastFocusedPane.paneId)
    ? lastFocusedPane.paneId : null;
}

function isPlainXtermInputEvent(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (!target?.closest(".xterm")) return false;
  return event.key.length === 1 || TERMINAL_PLAIN_INPUT_KEYS.has(event.key);
}

// The hidden helper textarea is terminal input, not an editor.
function isXtermTarget(target: EventTarget | null): boolean {
  return Boolean((target as HTMLElement | null)?.closest(".xterm"));
}

// Compact fallback for chrome-region ErrorBoundaries: a crash in a chrome
// widget (title bar, sidebar, palette, etc.) should not unmount the whole
// AppShell — and with it every live terminal pane, which already has its own
// per-pane ErrorBoundary further down the tree. This renders a small inline
// bar in the crashed region's place instead of taking down the app.
function chromeCrashFallback(label: string) {
  return (error: Error, reset: () => void) => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 10px",
        fontSize: "var(--cmux-text-11)",
        color: "var(--cmux-text-secondary, rgba(255,255,255,0.6))",
        background: "var(--cmux-surface, #161616)",
        border: "1px solid var(--cmux-border, rgba(255,255,255,0.1))",
      }}
    >
      <span style={{ color: "var(--cmux-red)" }}>⚠</span>
      <span style={{ color: "var(--cmux-text, #ededed)" }}>
        {label}が予期せず停止しました
      </span>
      <span style={{ color: "var(--cmux-text-tertiary, rgba(255,255,255,0.3))" }}>
        ({error.message})
      </span>
      <button
        onClick={reset}
        style={{
          marginLeft: "auto",
          padding: "3px 10px",
          fontSize: "var(--cmux-text-11)",
          background: "var(--cmux-bg, #0a0a0a)",
          border: "1px solid var(--cmux-border, rgba(255,255,255,0.1))",
          borderRadius: 4,
          color: "var(--cmux-text, #ededed)",
          cursor: "pointer",
        }}
      >
        再試行
      </button>
    </div>
  );
}

interface AppShellProps {
  uiVariant?: "default" | "cmux";
}

interface SidebarResizerProps {
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;
  onResizingChange: (resizing: boolean) => void;
}

export function SidebarResizer({
  sidebarCollapsed,
  sidebarWidth,
  setSidebarWidth,
  onResizingChange,
}: SidebarResizerProps) {
  const resizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const finishResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current?.pointerId !== event.pointerId) return;
    resizeRef.current = null;
    setResizing(false);
    onResizingChange(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The browser can release capture before pointerup/cancel is delivered.
    }
  }, [onResizingChange]);
  const beginResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    resizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: sidebarWidth };
    setResizing(true);
    onResizingChange(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable in a few embedded WebViews.
    }
  }, [onResizingChange, sidebarWidth]);
  const moveResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setSidebarWidth(drag.startWidth + (event.clientX - drag.startX));
  }, [setSidebarWidth]);
  const resizeByKeyboard = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 32 : 16;
    const next = event.key === "ArrowLeft" ? sidebarWidth - step
      : event.key === "ArrowRight" ? sidebarWidth + step
        : event.key === "Home" ? SIDEBAR_MIN_WIDTH
          : event.key === "End" ? SIDEBAR_MAX_WIDTH
            : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    setSidebarWidth(next);
  }, [setSidebarWidth, sidebarWidth]);

  if (sidebarCollapsed) return null;

  return (
    <div
      data-sidebar-resizer="true"
      className={resizing ? "is-resizing" : undefined}
      role="separator"
      tabIndex={0}
      aria-label={sidebarStrings.resizerLabel}
      aria-orientation="vertical"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      aria-valuenow={sidebarWidth}
      style={{
        position: "relative",
        zIndex: 1,
        width: 8,
        minHeight: 0,
        flex: "0 0 8px",
        // Paint the same backdrop the panes sit on; left bare the strip shows
        // the raw wallpaper as a bright seam between sidebar and terminals.
        background: "var(--cmux-bg)",
        borderLeft: `1px solid ${resizing ? "var(--cmux-accent)" : "var(--cmux-border-hairline)"}`,
        cursor: "col-resize",
        touchAction: "none",
        outline: "none",
      }}
      onPointerDown={beginResize}
      onPointerMove={moveResize}
      onPointerUp={finishResize}
      onPointerCancel={finishResize}
      onLostPointerCapture={finishResize}
      onKeyDown={resizeByKeyboard}
    />
  );
}

export default function AppShell({ uiVariant = "default" }: AppShellProps) {
  const showSetup = useUiStore(s => s.workspaceSetupVisible);
  const setShowSetup = useUiStore(s => s.setWorkspaceSetupVisible);
  const [setupDefaultCwd, setSetupDefaultCwd] = useState<string | null>(null);
  const [accountsPanelOpen, setAccountsPanelOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  // Sticky once this session has held a workspace — drives first-run vs
  // "you closed your last workspace" copy in the empty state.
  const [hasCreatedWorkspace, setHasCreatedWorkspace] = useState(false);
  const [isCrsmPaletteOpen, setIsCrsmPaletteOpen] = useState(false);
  const workspaces = useWorkspaceListStore((s) => s.workspaces);
  const dashboardOpen = useDashboardViewStore((s) => s.open);
  useDashboardTerminalVisibility(dashboardOpen);
  const toggleDashboard = useDashboardViewStore((s) => s.toggle);
  const closeDashboard = useDashboardViewStore((s) => s.close);
  const activeId = useWorkspaceListStore((s) => s.activeWorkspaceId);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const setActiveWorkspace = useWorkspaceListStore((s) => s.setActiveWorkspace);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const activePaneId = useUiStore((s) => s.activePaneId);
  const lastActivePaneId = useUiStore((s) => s.lastActivePaneId);
  const zoomedPaneId = useUiStore((s) => s.zoomedPaneId);
  const accountsPanelVisible = accountsPanelOpen && (!zoomedPaneId || dashboardOpen);
  const setZoomedPaneId = useUiStore((s) => s.setZoomedPaneId);
  const addPaneToWorkspace = useWorkspaceLayoutStore((s) => s.addPaneToWorkspace);
  const addPaneToWorkspaceWithOptions = useWorkspaceLayoutStore((s) => s.addPaneToWorkspaceWithOptions);
  const openOnlinePanel = useWorkspaceLayoutStore((s) => s.openOnlinePanel);
  const addTabToPane = useWorkspaceLayoutStore((s) => s.addTabToPane);
  const setActivePaneTab = useWorkspaceLayoutStore((s) => s.setActivePaneTab);
  const togglePaneTabPin = useWorkspaceLayoutStore((s) => s.togglePaneTabPin);
  const isKeybindingsOpen = useUiStore((s) => s.isKeybindingsOpen);
  const setIsKeybindingsOpen = useUiStore((s) => s.setIsKeybindingsOpen);
  const { mounted: keybindingsMounted, closing: keybindingsClosing } = useDeferredUnmount(
    isKeybindingsOpen,
    OVERLAY_EXIT_MS,
  );
  const getActionsForEvent = useKeybindingStore((s) => s.getActionsForEvent);
  const currentTheme = useThemeStore((s) => s.theme);
  const themeBackground = useThemeStore(displayedBackground);
  const dashboardWallpaper = dashboardOpen && themeBackground.showOnDashboard === true;
  const fontFamily = useThemeStore((s) => s.fontFamily);
  const fontSize = useThemeStore((s) => s.dragPreview?.fontSize ?? s.fontSize);
  const lineHeight = useThemeStore((s) => s.dragPreview?.lineHeight ?? s.lineHeight);
  const uiDensity = useThemeStore((s) => s.uiDensity);
  const uiFontScale = useThemeStore((s) => s.dragPreview?.uiFontScale ?? s.uiFontScale);
  const chatFontSize = useThemeStore((s) => s.dragPreview?.chatFontSize ?? s.chatFontSize);
  const uiFontSource = useThemeStore((s) => s.uiFontSource);

  useEffect(() => connectAppShellRequests(windowLabel()), []);

  // Multi-window (Phase 3a): both of these are app-wide singleton fetches
  // (crsm session index / savepoint index). Running them once per window just
  // duplicates the work and the backend chatter, so main owns them.
  useEffect(() => {
    if (!isMainWindow()) return;
    preloadCrsmSessions();
  }, []);

  useEffect(() => {
    if (!isMainWindow()) return;
    void useOnlineSavepointStore.getState().refresh();
  }, []);

  // Self-heal stale zoom: if the zoomed pane was closed (or we switched to a
  // workspace that doesn't contain it), clear zoomedPaneId so the
  // hide-during-pane-zoom CSS doesn't blank the whole workspace.
  useEffect(() => {
    if (!zoomedPaneId) return;
    const activeWs = workspaces.find((w) => w.id === activeId);
    const stillExists = activeWs?.panes.some((p) => p.id === zoomedPaneId) ?? false;
    if (!stillExists) {
      setZoomedPaneId(null);
    }
  }, [zoomedPaneId, activeId, workspaces, setZoomedPaneId]);

  const wallpaperCache = useWallpaperCache();
  const presetImagePath =
    themeBackground.mode === "preset"
      ? cachedWallpaperPath(themeBackground.presetId, wallpaperCache)
      : "";
  // The one place the glass answer is computed — a wallpaper on disk that the
  // user has not asked to paint over. Composite as if there were no wallpaper
  // until the file actually exists, otherwise the panels sit translucent over
  // nothing while a download runs. Everything downstream, terminals included,
  // reads the published boolean rather than re-deriving it from the cache, so
  // one surface cannot end up translucent while another stays opaque — and a
  // download's percent ticks cannot re-render every mounted terminal.
  const mediaActive = useEffectiveMediaActive(themeBackground, wallpaperCache);
  const readable = Boolean(themeBackground.surfacePolicy);
  const reading = useMemo(
    () => readable ? readingPlan(currentTheme, themeBackground, mediaActive) : undefined,
    [readable, currentTheme, themeBackground, mediaActive],
  );

  const { panelInk, terminalInk, terminalBackdrop } = useSurfaceInk(currentTheme, reading?.paint ?? themeBackground, presetImagePath,
    Boolean(reading && !dashboardWallpaper && reading.paint.panelOpacity * 100 < reading.panelMin),
    // The manual preview still needs the light terminal's backdrop while the dashboard covers it.
    Boolean(reading && (!dashboardWallpaper || currentTheme.colorScheme === "light")
      && reading.paint.terminalOpacity * 100 < reading.terminalMin));

  const lightBackdrop = currentTheme.colorScheme === "light" && mediaActive ? terminalBackdrop : undefined;
  useLayoutEffect(() => {
    if (useCompositionStore.getState().terminalBackdrop !== lightBackdrop) {
      useCompositionStore.setState({ terminalBackdrop: lightBackdrop });
    }
  }, [lightBackdrop]);

  const themeVars = buildThemeVars({
    theme: currentTheme,
    background: reading?.paint ?? themeBackground,
    uiDensity,
    fontFamily,
    fontSize,
    lineHeight,
    uiFontScale,
    uiFontSource,
    chatFontSize,
    isMac: isMacPlatform(),
    mediaActive,
  });
  // The wallpaper layer needs the *resolved* tone, not the stored one: a
  // light theme sitting on the stored default paints toward its own paper
  // rather than toward black.
  const backgroundComposition = resolveCompositionPolicy(
    currentTheme,
    themeBackground,
    mediaActive,
  );

  useEffect(() => {
    void refreshWallpaperCache();
  }, []);

  // An install that picked a wallpaper before it became a download still has
  // that choice; fetch it quietly rather than changing the setting. One attempt
  // per failure — a machine that is offline must not loop, and the settings
  // panel offers the retry.
  const selectedPresetId = themeBackground.mode === "preset" ? themeBackground.presetId : "";
  const selectedIsCached = Boolean(presetImagePath);
  const selectedFailed = Boolean(wallpaperCache.errors[selectedPresetId]);
  const selectedIsDownloading = typeof wallpaperCache.progress[selectedPresetId] === "number";
  useEffect(() => {
    if (!selectedPresetId || wallpaperCache.status !== "ready") return;
    if (selectedIsCached || selectedFailed || selectedIsDownloading) return;
    void downloadWallpaper(selectedPresetId);
  }, [
    selectedPresetId,
    selectedIsCached,
    selectedFailed,
    selectedIsDownloading,
    wallpaperCache.status,
  ]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        BOOT_CHROME_STORAGE_KEY,
        JSON.stringify({
          background: currentTheme.chrome.background,
          colorScheme: currentTheme.colorScheme,
        }),
      );
    } catch {
      // Storage can be unavailable (quota, restricted webview). The next boot
      // just falls back to the default ground instead of the theme's.
    }
  }, [currentTheme.chrome.background, currentTheme.colorScheme]);

  // Zero workspaces no longer force-opens the setup modal (that dropped a
  // Start-Menu launch straight into a modal over a bare app). EmptyWorkspaceState
  // owns that surface now and offers the modal as one of its actions.
  useEffect(() => {
    if (workspaces.length > 0 && !hasCreatedWorkspace) {
      setHasCreatedWorkspace(true);
    }
  }, [workspaces.length, hasCreatedWorkspace]);

  const emptyStateVariant = resolveEmptyWorkspaceState({
    workspaceCount: workspaces.length,
    setupOpen: showSetup,
    hasCreatedWorkspace,
  });

  const { handleNewWorkspace, handleLauncherEscape } = useNewWorkspace();

  const handleOpenSetup = useCallback(() => {
    // An open dashboard would cover it.
    closeDashboard();
    // Resolved once, on open: the live cwd would otherwise move under the
    // dialog while it is on screen.
    setSetupDefaultCwd(cwd => cwd ?? activeWorkspaceCwd());
    setShowSetup(true);
  }, [closeDashboard, setShowSetup]);

  const handleLaunch = useCallback(
    (result: WorkspaceSetupResult) => {
      if (isPreparingLayoutQuit()) return;
      const id = createWorkspaceAtCwd(result.cwd, {
        name: result.name,
        nameSource: result.nameSource,
        gridTemplateId: result.gridTemplateId,
        paneSpecs: result.paneSpecs,
      });
      selectFirstWorkspaceTab(id);
      setShowSetup(false);
      setSetupDefaultCwd(null);
    },
    [setShowSetup],
  );

  const handleCloseWorkspace = useCallback(
    async (id: string) => {
      const requestedWorkspace = useWorkspaceListStore.getState().getWorkspace(id);
      if (!requestedWorkspace) return;
      const finish = beginLayoutOperation();
      if (!finish) return;
      try {
        const approvedDrafts: ArtifactDiscardConsent = new Set();
        const workspaceName = requestedWorkspace.name ?? "ワークスペース";
        if (agentWireTrialBoot()) {
          const plan = await prepareTrialWorkspaceClose(id);
          try {
            const latest = useWorkspaceListStore.getState();
            const { panes, targetLabels } = trialClosePresentation(plan, latest.workspaces, { kind: "workspace", workspaceId: id });
            const currentName = latest.getWorkspace(id)?.name ?? workspaceName;
            if (!await confirmPaneClose(panes, "workspace", { workspaceName: currentName, targetLabels, approvedDrafts })) return;
            await closeWorkspaceAfterConfirmation(id, plan, approvedDrafts);
          } finally {
            await cancelPreparedTrialClose(plan);
          }
          return;
        }
        if (!await confirmPaneClose(requestedWorkspace.panes, "workspace", { workspaceName, approvedDrafts })) return;

        // Re-read fresh from the store (not the `workspaces` closure) — panes
        // can be added to this workspace while confirm() was awaited (drag-and-
        // drop, pane.reopen, etc.), and the stale closure would skip their
        // session kill / cache eviction while still removing the workspace.
        const listState = useWorkspaceListStore.getState();
        const ws = listState.workspaces.find((w) => w.id === id);
        if (ws && ws.panes.flatMap((pane) => pane.tabs).map((tab) => tab.sessionId).join("\0")
          !== requestedWorkspace.panes.flatMap((pane) => pane.tabs).map((tab) => tab.sessionId).join("\0")
          && !await confirmPaneClose(ws.panes, "workspace", { workspaceName, approvedDrafts })) return;
        await closeWorkspaceAfterConfirmation(id, undefined, approvedDrafts);
      } finally {
        finish();
      }
    },
    [],
  );

  const handleCancelSetup = useCallback(() => {
    setShowSetup(false);
    setSetupDefaultCwd(null);
    // A closed tab can bring its workspace back behind this screen without opening it.
    const { workspaces: list, activeWorkspaceId } = useWorkspaceListStore.getState();
    if (list.length && !list.some((item) => item.id === activeWorkspaceId)) setActiveWorkspace(list[list.length - 1].id);
  }, [setActiveWorkspace, setShowSetup]);

  // Keyboard shortcuts — use refs so the listener doesn't re-attach on every state change
  // isCrsmPaletteOpen and isKeybindingsOpen live here too: they flip on every
  // modal open/close, and keeping them in the effect deps tore down and
  // re-attached the window keydown listener each time. The guard below reads
  // them from the ref at event time, so the values it sees are identical to the
  // ones a re-attached listener saw.
  const lastFocusedPaneRef = useRef<PaneFocusOwner | null>(null);
  const stateRef = useRef({
    workspaces,
    activeId,
    activePaneId,
    lastActivePaneId,
    isCrsmPaletteOpen,
    isKeybindingsOpen,
    dashboardOpen,
  });
  stateRef.current = {
    workspaces,
    activeId,
    activePaneId,
    lastActivePaneId,
    isCrsmPaletteOpen,
    isKeybindingsOpen,
    dashboardOpen,
  };

  const restoreClosedPane = useCallback(() => {
    if (isPreparingLayoutQuit()) return;
    if (agentWireTrialBoot()) {
      void reopenClosedTrialWindow();
      return;
    }
    void reopenLatestClosedTab();
  }, []);

  useEffect(() => {
    // Read the kept list early, so that the reopen menu knows of it after a restart.
    void loadClosedPanes();
    window.addEventListener(TAB_RESTORE_CLOSED_EVENT, restoreClosedPane);
    return () => window.removeEventListener(TAB_RESTORE_CLOSED_EVENT, restoreClosedPane);
  }, [restoreClosedPane]);

  useEffect(() => {
    return trackDocumentPaneFocus(document, () => {
      const state = useWorkspaceListStore.getState();
      return state.workspaces.find(workspace => workspace.id === state.activeWorkspaceId);
    }, owner => { lastFocusedPaneRef.current = owner; });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Skip if modals are open
      if (
        isScreenDocked()
        || stateRef.current.isKeybindingsOpen
        || stateRef.current.isCrsmPaletteOpen
        || document.getElementById("tab-sweep-panel")
        || document.getElementById("closed-tabs-panel")
      ) return;
      if (isPlainXtermInputEvent(e)) return;
      const trialEnabled = Boolean(globalThis.window?.__MYCMUX_AGENT_WIRE_BOOT__);
      const trialFocus = trialEnabled
        ? (e.target instanceof Element && e.target !== document.body ? e.target : document.activeElement)
        : null;
      const trialBody = trialFocus?.closest("[data-trial-conversation]");
      const editable = isEditableTarget(e.target) && !isXtermTarget(e.target);
      const target = editable && e.target instanceof HTMLElement ? e.target : null;
      const composer = target?.matches("textarea.cmux-composer-field") && !trialBody ? target : null;
      const dashboard = stateRef.current.dashboardOpen;
      const dashboardSearch = dashboard && target?.matches(".cmux-dash-list-search input");
      if (editable && !trialBody) {
        if ((!composer && !dashboardSearch) || target?.closest("[role=dialog],[aria-modal=true]")) return;
        if (!e.ctrlKey && !e.metaKey) return;
      }

      const actions = getActionsForEvent(e);
      const action = editable && trialBody ? actions.find(id => id === "pane.close") : actions[0];
      if (!action || action.startsWith("dashboard.column.")) return;
      // An open dashboard covers the setup screen, so its keys still work.
      if ((useUiStore.getState().workspaceSetupVisible && !dashboard) || frontDialog()) return;
      // Opening the setup screen closes the dashboard by itself.
      const leavesDashboard = action === "workspace.new.advanced" && !dashboardSearch;
      if (dashboard && !composer && action !== "dashboard.open" && !leavesDashboard) return;
      if ((composer || dashboardSearch) && !canRunInComposer(e, action)) return;

      e.preventDefault();
      e.stopImmediatePropagation();

      // A child webview activates its source immediately before forwarding.
      // React may not have refreshed stateRef yet; route from the live stores.
      const {
        workspaces: ws,
        activeWorkspaceId: aid,
      } = useWorkspaceListStore.getState();
      const { activePaneId, lastActivePaneId: lpid } = useUiStore.getState();
      const source = composer?.closest<HTMLElement>("[data-composer-session]")?.dataset.composerSession
        ?? composer?.closest<HTMLElement>("[data-terminal-transcript-session]")?.dataset.terminalTranscriptSession
        ?? composer?.dataset.dashboardComposerSession;
      const apid = source ?? activePaneId;
      // A dashboard column can belong to a tab that isn't on screen.
      const replyWorkspace = dashboard && source ? ws.find(w => w.panes.some(p => paneMatchesSession(p, source))) : undefined;
      const leaveComposer = () => {
        // Focus retries deliberately leave a focused composer alone.
        composer?.blur();
        if (!composer || !dashboard) return;
        toggleDashboard();
        // The setup screen keeps its fields, but behind the dashboard it would stay in front of the tab.
        useUiStore.getState().setWorkspaceSetupVisible(false);
      };

      // Execute the action based on action ID
      noteCloseByKey();
      switch (action) {
        case "settings.keybindings":
          setIsKeybindingsOpen(true);
          break;

        case "crsm.palette":
          // The palette returns to the draft unless a conversation is opened.
          setIsCrsmPaletteOpen(true);
          break;

        case "tab.sweep":
          openTabSweepInDashboard();
          break;

        case "dashboard.open":
          if (stateRef.current.dashboardOpen) {
            toggleDashboard();
          } else {
            openDashboardForActiveSession();
          }
          break;

        case "terminal.search":
        case "composer.focus": {
          if (action === "terminal.search" && !composer) return;
          const name = action === "terminal.search" ? TERMINAL_SEARCH_EVENT : "mycmux:composer-focus";
          const focus = () => window.dispatchEvent(new CustomEvent(name, { detail: { sessionId: apid } }));
          if (dashboard && composer) {
            const pane = replyWorkspace?.panes.find(p => paneMatchesSession(p, source));
            const tab = pane?.tabs.find(t => t.sessionId === source);
            if (!replyWorkspace || !pane || !tab) return;
            leaveComposer();
            setActiveWorkspace(replyWorkspace.id);
            setActivePaneTab(replyWorkspace.id, pane.id, tab.id);
            requestAnimationFrame(focus);
          } else focus();
          break;
        }

        case "workspace.close":
          if (aid) void withCloseSource([aid], { from: "key" }, async () => handleCloseWorkspace(aid));
          break;

        case "sidebar.toggle":
          toggleSidebar();
          break;

        case "workspace.new":
          handleNewWorkspace();
          break;

        case "workspace.new.advanced":
          leaveComposer();
          handleOpenSetup();
          break;

        case "workspace.next":
        case "workspace.prev": {
          if (ws.length < 2) return;
          leaveComposer();
          const idx = ws.findIndex((w) => w.id === aid);
          if (action === "workspace.prev") {
            const prev = (idx - 1 + ws.length) % ws.length;
            setActiveWorkspace(ws[prev].id);
          } else {
            const next = (idx + 1) % ws.length;
            setActiveWorkspace(ws[next].id);
          }
          break;
        }

        case "workspace.jump.1":
        case "workspace.jump.2":
        case "workspace.jump.3":
        case "workspace.jump.4":
        case "workspace.jump.5":
        case "workspace.jump.6":
        case "workspace.jump.7":
        case "workspace.jump.8": {
          const num = parseInt(action.split(".")[2], 10);
          if (ws[num - 1]) { leaveComposer(); setActiveWorkspace(ws[num - 1].id); }
          break;
        }

        case "workspace.jump.9":
          if (ws.length) { leaveComposer(); setActiveWorkspace(ws[ws.length - 1].id); }
          break;

        case "pane.split.right": {
          const activeWs = ws.find((w) => w.id === aid);
          const activePane = activeWs?.panes.find((p) => paneMatchesSession(p, apid));
          if (activeWs && activePane) {
            addPaneToWorkspace(activeWs.id, activePane.id, "right");
            focusController.focusSessionSoon(useUiStore.getState().activePaneId);
          }
          break;
        }

        case "pane.split.down": {
          const activeWs = ws.find((w) => w.id === aid);
          const activePane = activeWs?.panes.find((p) => paneMatchesSession(p, apid));
          if (activeWs && activePane) {
            addPaneToWorkspace(activeWs.id, activePane.id, "down");
            focusController.focusSessionSoon(useUiStore.getState().activePaneId);
          }
          break;
        }

        case "pane.zoom.toggle": {
          const activeWs = ws.find((w) => w.id === aid);
          const activePane = activeWs?.panes.find((p) => paneMatchesSession(p, apid));
          if (activePane) {
            const currentZoomed = useUiStore.getState().zoomedPaneId;
            setZoomedPaneId(currentZoomed === activePane.id ? null : activePane.id);
          }
          break;
        }

        case "pane.tab.pin.toggle": {
          const activeWs = ws.find((w) => w.id === aid);
          const activePane = activeWs?.panes.find((p) => paneMatchesSession(p, apid));
          if (activeWs && activePane) {
            togglePaneTabPin(activeWs.id, activePane.id, activePane.activeTabId);
          }
          break;
        }

        case "pane.close": {
          const activeWs = ws.find(w => w.id === aid);
          const activePane = activeWs?.panes.find(p => paneMatchesSession(p, apid));
          if (trialEnabled && activeWs) {
            const owner = livePaneFocusOwner(trialFocus, activeWs);
            const paneId = owner?.paneId ?? activePane?.id;
            const tab = paneId ? selectedTrialPaneTab({ workspaceId: activeWs.id, paneId }) : undefined;
            if (tab) {
              void closeTrialConversation(tab);
              return;
            }
            if (trialBody || trialFocus?.closest("[data-trial-pane-tabs]")) return;
          }
          if (activeWs && activePane) {
            const displayed = activePane.tabs.find(tab => tab.id === activePane.activeTabId) ?? activePane.tabs[0];
            if (displayed && (displayed.type === undefined || displayed.type === "terminal")) {
              const sourcePaneId = closeKeySourcePaneId(e, activeWs, lastFocusedPaneRef.current);
              if (sourcePaneId && sourcePaneId !== activePane.id) return;
            }
            const target = activePane.tabs.length > 1
              ? { kind: "tab" as const, workspaceId: activeWs.id, paneId: activePane.id, tabId: activePane.activeTabId }
              : { kind: "pane" as const, workspaceId: activeWs.id, paneId: activePane.id };
            void closePaneOperation(target, "ui").then(result => {
              if (result.status !== "closed") return;
              if (target.kind === "tab") {
                focusController.focusPaneSoon(activePane.id);
                return;
              }
              const remaining = useWorkspaceListStore.getState().getWorkspace(activeWs.id)?.panes ?? [];
              const neighbor = findPaneInDirection(apid!, "right", remaining)
                || findPaneInDirection(apid!, "down", remaining)
                || findPaneInDirection(apid!, "left", remaining)
                || findPaneInDirection(apid!, "up", remaining)
                || remaining[0]?.sessionId;
              focusController.request("keyboard", { sessionId: neighbor ?? null, focus: Boolean(neighbor) });
            });
          }
          break;
        }

        case "pane.reopen": {
          restoreClosedPane();
          break;
        }

        case "pane.tab.next":
        case "pane.tab.prev": {
          const activeWs = replyWorkspace ?? ws.find((w) => w.id === aid);
          if (!activeWs) return;
          const activePane = activeWs.panes.find((p) => paneMatchesSession(p, apid))
            ?? activeWs.panes.find((p) => paneMatchesSession(p, lpid))
            ?? activeWs.panes[0];
          if (!activePane || activePane.tabs.length < 2) return;
          const idx = activePane.tabs.findIndex((t) => replyWorkspace ? t.sessionId === source : t.id === activePane.activeTabId);
          const delta = action === "pane.tab.next" ? 1 : -1;
          const nextTab = activePane.tabs[(idx + delta + activePane.tabs.length) % activePane.tabs.length];
          leaveComposer();
          if (activeWs.id !== aid) setActiveWorkspace(activeWs.id);
          setActivePaneTab(activeWs.id, activePane.id, nextTab.id);
          if (nextTab.type === undefined || nextTab.type === "terminal") {
            focusController.request("keyboard", { sessionId: nextTab.sessionId, focus: true });
          }
          break;
        }

        case "pane.attention.next": {
          const currentWorkspace = replyWorkspace ?? ws.find((workspace) => workspace.id === aid);
          const currentPane = currentWorkspace?.panes.find((pane) => paneMatchesSession(pane, apid))
            ?? currentWorkspace?.panes.find((pane) => paneMatchesSession(pane, lpid))
            ?? currentWorkspace?.panes[0];
          const currentTabId = currentPane?.tabs.find(t => t.sessionId === source)?.id ?? currentPane?.activeTabId ?? null;
          const attentionState = useSessionAttentionStore.getState();
          const target = resolveNextAttentionTarget(
            ws,
            attentionState.attentionBySession,
            attentionState.seenAttentionByTab,
            currentTabId,
          );
          if (!target) return;
          const keepZoom = useUiStore.getState().zoomedPaneId !== null;
          leaveComposer();
          setActiveWorkspace(target.workspaceId);
          setActivePaneTab(target.workspaceId, target.paneId, target.tab.id);
          if (keepZoom) setZoomedPaneId(target.paneId);
          if (target.tab.type === undefined || target.tab.type === "terminal") {
            focusController.request("keyboard", { sessionId: target.tab.sessionId, focus: true });
          } else {
            focusController.request("keyboard", { sessionId: null, focus: false });
          }
          break;
        }

        case "pane.focus.right":
        case "pane.focus.left":
        case "pane.focus.up":
        case "pane.focus.down": {
          const activeWs = ws.find((w) => w.id === aid);
          if (!activeWs || activeWs.panes.length <= 1) return;

          // activePaneId is cleared on terminal blur. Use the last non-null pane
          // as fallback, and normalize tab sessionIds back to pane sessionIds
          // because findPaneInDirection uses pane DOM nodes.
          const resolvePaneSessionId = (sid: string | null | undefined) => {
            if (!sid) return null;
            const pane = activeWs.panes.find((p) => paneContainsSession(p, sid));
            return pane?.sessionId ?? null;
          };
          const originId =
            resolvePaneSessionId(apid) ??
            resolvePaneSessionId(lpid) ??
            activeWs.panes[0]?.sessionId ??
            null;
          if (!originId) return;

          // Map action to direction
          const directionMap: Record<string, Direction> = {
            "pane.focus.right": "right",
            "pane.focus.left": "left",
            "pane.focus.up": "up",
            "pane.focus.down": "down",
          };
          const direction = directionMap[action];
          
          // Find the best pane in the requested direction using DOM positions
          const targetSessionId = findPaneInDirection(originId, direction, activeWs.panes);
          if (!targetSessionId) return; // No pane in that direction
          
          leaveComposer();
          focusController.request("keyboard", { sessionId: targetSessionId, focus: true });
          if (useUiStore.getState().zoomedPaneId) {
            const targetPane = activeWs.panes.find((p) => p.sessionId === targetSessionId);
            if (targetPane) {
              setZoomedPaneId(targetPane.id);
            }
          }
          
          break;
        }
      }
    };

    // Suggestion menus use Tab and arrows. Modified navigation belongs to
    // the app before those menus can accept a candidate or change the draft.
    const onComposerNavigation = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && (event.key === "Tab" || event.key.startsWith("Arrow"))
        && event.target instanceof HTMLTextAreaElement && event.target.matches(".cmux-composer-field")) onKeyDown(event);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", onComposerNavigation, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", onComposerNavigation, true);
    };
  }, [
    getActionsForEvent,
    setIsKeybindingsOpen,
    handleCloseWorkspace,
    toggleSidebar,
    setShowSetup,
    setActiveWorkspace,
    addPaneToWorkspace,
    addPaneToWorkspaceWithOptions,
    restoreClosedPane,
    addTabToPane,
    setActivePaneTab,
    togglePaneTabPin,
    setZoomedPaneId,
  ]);

  // Ctrl+wheel resizes the terminal font anywhere in the window.
  useEffect(() => attachGlobalFontZoom(window), []);

  // The dashboard is in front of the setup screen.
  const dashboardCovered = accountsPanelVisible || settingsMounted || keybindingsMounted || isCrsmPaletteOpen;
  const covered = showSetup || dashboardCovered;

  return (
    <div
      className={uiVariant === "cmux" ? "ui-cmux" : undefined}
      data-cmux-themed-root="true"
      data-dashboard-wallpaper={dashboardWallpaper || undefined}
      data-cmux-theme={currentTheme.id}
      data-bg-reading={readable || undefined}
      data-thin-panel={panelInk}
      data-light-panel={currentTheme.colorScheme === "light" ? panelInk : undefined}
      data-thin-terminal={dashboardWallpaper ? undefined : terminalInk}
      data-hanabi-glass={themeBackground.mode === "scene" && !themeBackground.solidSurfaces ? "true" : undefined}
      data-cmux-zoom-active={zoomedPaneId && !dashboardOpen ? "true" : undefined}
      style={{
        ...themeVars,
        // Inherit the themed text colour from here, not from #root: global.css
        // paints #root with the :root default of --cmux-text (white), and the
        // theme vars only start at this element. Light themes showed white
        // headings wherever a component left colour to inheritance.
        color: "var(--cmux-text)",
        width: "100vw",
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        position: "relative",
        overflow: "hidden",
        background: "var(--cmux-bg-solid)",
      }}
    >
      <AppBackgroundLayer
        background={reading && !mediaActive ? { ...themeBackground, mode: "solid" } : themeBackground}
        terminalColor={!readable && currentTheme.id === "hanabi" && !themeBackground.solidSurfaces ? currentTheme.terminal.background : undefined}
        presetImagePath={presetImagePath}
        tone={backgroundComposition.wallpaperTone}
        toneColor={backgroundComposition.wallpaperToneColor}
        sidebarWidth={sidebarCollapsed || (zoomedPaneId && !dashboardOpen) ? 0 : sidebarWidth}
      />
      <div data-cmux-app-screen="" style={{ position: "relative", zIndex: 1, width: "100%", height: "100%", display: "flex", flexDirection: "column" }}>
        <SocketListener />
        <div data-cmux-hide-during-pane-zoom={zoomedPaneId ? "true" : undefined}>
          <ErrorBoundary fallback={chromeCrashFallback("タイトルバー")} onError={refusePendingAccountManagementRequests}>
            <TitleBar
              onNewWorkspace={handleNewWorkspace}
              onOpenWorkspaceSetup={handleOpenSetup}
              onAccountsPanelOpenChange={setAccountsPanelOpen}
              onSettingsMountChange={setSettingsMounted}
              onOpenOnlinePanel={() => {
                const workspace = workspaces.find((candidate) => candidate.id === activeId);
                const sourcePane = workspace?.panes.find((pane) =>
                  pane.sessionId === activePaneId
                  || pane.tabs.some((tab) => tab.sessionId === activePaneId),
                ) ?? workspace?.panes[0];
                if (workspace && sourcePane) openOnlinePanel(workspace.id, sourcePane.id);
              }}
              onOpenCrsmPalette={() => setIsCrsmPaletteOpen(true)}
            />
          </ErrorBoundary>
        </div>
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "row",
            overflow: zoomedPaneId ? "visible" : "hidden",
            minHeight: 0,
          }}
        >
        {/* Sidebar — kept mounted so terminals don't remount; width animates to 0 */}
        <div
          data-cmux-hide-during-pane-zoom={zoomedPaneId ? "true" : undefined}
          data-dashboard-underlay={dashboardWallpaper || undefined} inert={dashboardWallpaper || undefined}
          style={{
            ...reading?.vars,
            width: sidebarCollapsed ? 0 : sidebarWidth,
            overflow: "hidden",
            flexShrink: 0,
            transition: isResizingSidebar ? "none" : "width 0.2s ease",
          }}
        >
          <ErrorBoundary fallback={chromeCrashFallback("ワークスペース一覧")}>
            <TabBar
              uiVariant={uiVariant}
              onNewWorkspace={handleNewWorkspace}
              onCloseWorkspace={handleCloseWorkspace}
            />
          </ErrorBoundary>
        </div>
        <SidebarResizer
          sidebarCollapsed={sidebarCollapsed}
          sidebarWidth={sidebarWidth}
          setSidebarWidth={setSidebarWidth}
          onResizingChange={setIsResizingSidebar}
        />

        {/* Main content — WorkspaceView always mounted to keep terminals alive */}
        <div
          style={{
            flex: 1,
            overflow: zoomedPaneId ? "visible" : "hidden",
            minWidth: 0,
            position: "relative",
          }}
        >
          <div data-dashboard-terminals="true" inert={showSetup || accountsPanelVisible || dashboardOpen} data-dashboard-underlay={dashboardWallpaper || undefined}
            onKeyDownCapture={handleLauncherEscape}
            style={{ ...reading?.vars, position: "absolute", inset: 0, visibility: dashboardOpen ? "hidden" : "visible", pointerEvents: dashboardOpen ? "none" : "auto" }}>
            <LauncherCoveredContext.Provider value={covered || dashboardOpen}>
              <WorkspaceView />
            </LauncherCoveredContext.Provider>
          </div>
          {dashboardOpen && (
            <ErrorBoundary fallback={chromeCrashFallback("Dashboard")}>
              <LauncherCoveredContext.Provider value={dashboardCovered}>
                <DashboardView onClose={closeDashboard} />
              </LauncherCoveredContext.Provider>
            </ErrorBoundary>
          )}
          {isMainWindow() && (
            <div data-dashboard-underlay={dashboardWallpaper || undefined}>
              <ResumeSessionsPanel />
            </div>
          )}
          <PaneDragOverlay />
          <SavepointDragOverlay />
          {keybindingsMounted && (
            <ErrorBoundary fallback={chromeCrashFallback("キーボードショートカット設定")}>
              <KeybindingsModal closing={keybindingsClosing} onClose={() => setIsKeybindingsOpen(false)} />
            </ErrorBoundary>
          )}
          {emptyStateVariant && (
            <div data-dashboard-underlay={dashboardWallpaper || undefined} data-cmux-native-webview-occluder="true" style={{ position: "absolute", inset: 0, zIndex: 45, background: "var(--cmux-bg)" }}>
              <ErrorBoundary fallback={chromeCrashFallback("ワークスペース未作成画面")}>
                <EmptyWorkspaceState variant={emptyStateVariant} onOpenSetup={handleOpenSetup} />
              </ErrorBoundary>
            </div>
          )}
          {setupDefaultCwd !== null && (
            <div hidden={!showSetup} inert={accountsPanelVisible || dashboardOpen} data-dashboard-underlay={dashboardWallpaper || undefined} data-cmux-native-webview-occluder={showSetup ? "true" : undefined}
              style={{ position: "absolute", inset: 0, zIndex: 50, background: "var(--cmux-bg)" }}>
              <ErrorBoundary fallback={chromeCrashFallback("ワークスペース作成画面")}>
                <WorkspaceSetup
                  defaultCwd={setupDefaultCwd}
                  visible={showSetup}
                  covered={accountsPanelVisible || settingsMounted || dashboardOpen}
                  onLaunch={handleLaunch}
                  onCancel={handleCancelSetup}
                />
              </ErrorBoundary>
            </div>
          )}
        </div>

        </div>
        <GroupingStatusBar />
      </div>
      <ErrorBoundary fallback={chromeCrashFallback("コマンドパレット")}>
        <CrsmPalette open={isCrsmPaletteOpen} onClose={() => setIsCrsmPaletteOpen(false)} />
      </ErrorBoundary>
      {/* Resident landing-flight layer: must stay a direct child of the themed
          root with data-cmux-overlay-root so OverlayShell isolation skips it. */}
      <GroupingFlightHost />
    </div>
  );
}
