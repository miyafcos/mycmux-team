import { recoverNamesFromContent, undoRecoveredNames, type NameRecoveryFeedback } from "../../lib/nameRecoveryAction";
import { useAutoNameRuntimeStore } from "../../stores/autoNameRuntimeStore";
import { memo, useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import type { CSSProperties, MutableRefObject, ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useWorkspaceListStore, usePaneMetadataStore } from "../../stores/workspaceStore";
import { openChildWindow } from "../../lib/ipc";
import { useDetachedDockStore } from "../../stores/detachedDockStore";
import { usePaneDragStore } from "../../stores/paneDragStore";
import { useSavepointDragStore } from "../../stores/savepointDragStore";
import { aggregatePetTier, classifyPetTier, petSpriteStateFor } from "../../lib/petState";
import { clampMenuPosition } from "../../lib/menuPosition";
import { workspaceTabCount, workspaceTabPreview } from "../../lib/workspaceRow";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { frontConversationNames } from "../../lib/autoWorkspaceNaming";
import { useAiNamingOn } from "../../lib/tabNames";
import type { PaneMetadata, PaneVolatileMetadata } from "../../stores/paneMetadataStore";
import { sidebarStrings } from "../../lib/sidebarStrings";
import {
  summarizeUnseenAttention,
  useSessionAttentionStore,
  type SessionAttention,
} from "../../stores/sessionAttentionStore";
import { useDismissOnOutside } from "../../hooks/useDismissOnOutside";
import {
  WORKSPACE_COLORS,
  WORKSPACE_COLOR_NONE_LABEL,
  resolveWorkspaceColor,
} from "../../lib/workspaceColors";
import TabItem from "./TabItem";
import { LiveTailSidebarConsumer, WorkspaceLiveTailList } from "./LiveTailList";
import { useUiStore } from "../../stores/uiStore";
import { paneContainsSession } from "../../stores/workspaceListStore";
import { captureInputFocusReturn, focusController } from "../../lib/focusController";
import { isRestorableTab } from "../../lib/tabLifecycle";
import { useSettingsStore } from "../../stores/settingsStore";
import { tearOutWorkspaceToNewWindow } from "../../lib/workspaceTearOut";
import { beginNativeWorkspaceDrag, usesNativeWorkspaceDrag } from "../../lib/tearout/pointerDrag";
import { LocalTearoutRefusal } from "../../lib/tearout/operation";
import { isOutsideWindowViewport } from "../../lib/windowEdge";
import { TearOutBanner } from "../workspace/PaneDragOverlay";
import { paneDndStrings } from "../workspace/paneDndStrings";
import { useToastStore } from "../../stores/toastStore";
import { formatShortcutLabel, withKey } from "../../lib/keybindings";
import { useKeybindingStore } from "../../stores/keybindingStore";
import type { Workspace } from "../../types";
import { resolvePet } from "../../lib/pets";
import { usePetSettingsStore } from "../../stores/petSettingsStore";
import {
  WORKSPACE_DRAG_HORIZONTAL_THRESHOLD_PX,
  WORKSPACE_DRAG_VERTICAL_THRESHOLD_PX,
  createTearOutDragTrace,
  observeTearOutDestination,
  type TearOutDragTrace,
  type TearOutMeasurementSnapshot,
  type TearOutPointerSample,
} from "../../lib/tearOutDiagnostics";
import { shownName } from "../../lib/autoNameOwnership";

const nameRecoveryFeedback: NameRecoveryFeedback = (result, undo) => {
  const messages = {
    applied: "名前を付け直しました。",
    failed: "名前の付け直しが途中で止まりました。変更分はワークスペースの「⋮」から「名前の付け直しを元に戻す」で戻せます。",
    undone: "名前の付け直しを元に戻しました。後から手で付けた名前は残ります。",
  };
  useToastStore.getState().pushToast(messages[result], result === "failed" ? "error" : "info", undo ? { label: "元に戻す", run: undo } : undefined);
};

function tearOutPointerSample(event: Pick<PointerEvent, "clientX" | "clientY" | "screenX" | "screenY">): TearOutPointerSample {
  return {
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  };
}

function primaryWorkspaceSessionId(workspace: Workspace): string | null {
  const pane = workspace.panes[0];
  if (!pane) return null;
  return pane.tabs.find((tab) => tab.id === pane.activeTabId)?.sessionId ?? pane.sessionId;
}

function clearTearOutMeasurementAfterDelay(): void {
  window.setTimeout(() => usePaneDragStore.getState().setTearOutMeasurement(null), 1_500);
}

function TearOutDiagnosticsHud({ measurement }: { measurement: TearOutMeasurementSnapshot | null }) {
  if (!import.meta.env.DEV || !measurement) return null;
  return (
    <div
      data-testid="tearout-diagnostics-hud"
      role="status"
      style={{
        position: "fixed",
        right: 12,
        bottom: 12,
        zIndex: 2_000,
        pointerEvents: "none",
        minWidth: 260,
        padding: "9px 11px",
        border: "1px solid var(--cmux-border)",
        borderRadius: 8,
        background: "color-mix(in srgb, var(--cmux-surface) 94%, black)",
        color: "var(--cmux-text)",
        font: "var(--cmux-text-11)/1.45 ui-monospace, SFMono-Regular, Consolas, monospace",
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.28)",
      }}
    >
      <div>tear-out {measurement.dragId}</div>
      <div>state: {measurement.state}</div>
      <div>outside: {measurement.outsideDistancePx.toFixed(1)}px / dwell: {Math.round(measurement.dwellMs)}ms</div>
      <div>candidate: {measurement.candidateDropTarget ?? "none"}</div>
      <div>capture: {measurement.pointerCaptureSucceeded === null ? "pending" : String(measurement.pointerCaptureSucceeded)}</div>
    </div>
  );
}

const PlusIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="12" y1="5" x2="12" y2="19"></line>
    <line x1="5" y1="12" x2="19" y2="12"></line>
  </svg>
);

interface TabBarProps {
  uiVariant?: "default" | "cmux";
  onNewWorkspace: () => void;
  onCloseWorkspace: (id: string) => void;
}

// Mirrors the pane tab bar's context menu chrome so the two menus read as one
// system (see PaneTabBar's paneTabContextMenuStyle).
const workspaceContextMenuStyle: CSSProperties = {
  position: "fixed",
  zIndex: 100,
  background: "var(--cmux-popover)",
  border: "1px solid var(--cmux-border)",
  borderRadius: 6,
  padding: "4px 0",
  boxShadow: "var(--cmux-shadow-pane-menu)",
  minWidth: 176,
  fontSize: "var(--cmux-text-13)",
  fontFamily: "var(--cmux-font-ui)",
};

function WorkspaceContextMenuItem({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <div
      role="menuitem"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--cmux-hover)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
      style={{
        padding: "6px 12px",
        cursor: "pointer",
        color: "var(--cmux-text)",
        userSelect: "none",
      }}
    >
      {children}
    </div>
  );
}

interface WorkspaceColorSwatchesProps {
  selected: string | undefined;
  onSelect: (color: string | undefined) => void;
}

function WorkspaceColorSwatches({ selected, onSelect }: WorkspaceColorSwatchesProps) {
  return (
    <div className="workspace-color-swatches" role="group" aria-label="ワークスペースの色">
      {WORKSPACE_COLORS.map((option) => (
        <button
          key={option.id}
          type="button"
          className="workspace-color-swatch"
          title={option.label}
          aria-label={option.label}
          aria-pressed={selected === option.value}
          style={{ "--workspace-swatch-color": option.value } as CSSProperties}
          onClick={() => onSelect(option.value)}
        />
      ))}
      <button
        type="button"
        className="workspace-color-swatch workspace-color-swatch--none"
        title={WORKSPACE_COLOR_NONE_LABEL}
        aria-label={WORKSPACE_COLOR_NONE_LABEL}
        aria-pressed={selected === undefined}
        onClick={() => onSelect(undefined)}
      />
    </div>
  );
}

interface WorkspaceTabEntryProps {
  uiVariant: "default" | "cmux";
  ws: Workspace;
  wsIndex: number;
  active: boolean;
  showLiveTails: boolean;
  dragIndex: number | null;
  dropIndex: number | null;
  paneDragActive: boolean;
  hoverWorkspaceId: string | null;
  draggingRef: MutableRefObject<boolean>;
  itemRefs: MutableRefObject<(HTMLDivElement | null)[]>;
  renameSignal: number;
  onPointerDown: (e: React.PointerEvent, index: number) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: (e: React.PointerEvent) => void;
  onPointerCancel: (e: React.PointerEvent) => void;
  onLostPointerCapture: (e: React.PointerEvent) => void;
  onContextMenu: (e: React.MouseEvent, workspaceId: string) => void;
  onMenu: (workspaceId: string, x: number, y: number) => void;
  onClick: (workspaceId: string) => void;
  onClose: (workspaceId: string) => void;
  onRename: (workspaceId: string, newName: string) => void;
}

const WorkspaceTabEntry = memo(function WorkspaceTabEntry({
  uiVariant,
  ws,
  wsIndex,
  active,
  showLiveTails,
  dragIndex,
  dropIndex,
  paneDragActive,
  hoverWorkspaceId,
  draggingRef,
  itemRefs,
  renameSignal,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  onContextMenu,
  onMenu,
  onClick,
  onClose,
  onRename,
}: WorkspaceTabEntryProps) {
  const aiNaming = useAiNamingOn();
  const ruleDescription = useAutoNameRuntimeStore(state => aiNaming ? undefined : state.descriptions.get(ws.id));
  const petDisplayMode = usePetSettingsStore((state) => state.petDisplayMode);
  const pets = usePetSettingsStore((state) => state.pets);
  const renameInputReturn = useRef<ReturnType<typeof captureInputFocusReturn> | null>(null);
  const suppressRowClick = useRef(false);
  const workspaceTabs = useMemo(
    () => ws.panes.flatMap((pane) => pane.tabs),
    [ws.panes],
  );
  const sessionIds = useMemo(
    () => workspaceTabs.map((tab) => tab.sessionId),
    [workspaceTabs],
  );
  const tabMetadata = usePaneMetadataStore(useShallow((s) =>
    sessionIds.map((sessionId) => s.metadata[sessionId]),
  ));
  const tabVolatileMetadata = usePaneMetadataStore(useShallow((s) =>
    sessionIds.map((sessionId) => s.volatileMetadata[sessionId]),
  ));
  const tabAttention = useSessionAttentionStore(useShallow((s) =>
    sessionIds.map((sessionId) => s.attentionBySession[sessionId]),
  ));
  const tabSeats = useSessionAttentionStore(useShallow((s) =>
    sessionIds.map((sessionId) => s.seatBySession[sessionId]),
  ));
  const tabSeenAttention = useSessionAttentionStore(useShallow((s) =>
    workspaceTabs.map((tab) => s.seenAttentionByTab.get(tab.id)),
  ));
  const seenAttentionByTab = new Map(workspaceTabs.flatMap((tab, index) => {
    const seen = tabSeenAttention[index];
    return seen === undefined ? [] : [[tab.id, seen] as const];
  }));

  let totalWsNotifications = 0;
  const attentionBySession: Record<string, SessionAttention | undefined> = {};
  // The sidebar names a tab the way its own pane tab bar does. Both need the
  // process title and cwd, which live per session rather than on the tab.
  const metadataBySession: Record<string, PaneMetadata | undefined> = {};
  const volatileMetadataBySession: Record<string, PaneVolatileMetadata | undefined> = {};
  sessionIds.forEach((sessionId, index) => {
    attentionBySession[sessionId] = tabAttention[index];
    metadataBySession[sessionId] = tabMetadata[index];
    volatileMetadataBySession[sessionId] = tabVolatileMetadata[index];
    totalWsNotifications += tabMetadata[index]?.notificationCount ?? 0;
  });
  // A background workspace holding an unread error/approval used to look idle
  // in the sidebar unless it also bumped a notification counter.
  const unseenAttention = summarizeUnseenAttention(
    workspaceTabs,
    attentionBySession,
    seenAttentionByTab,
  );
  const petState = petSpriteStateFor(aggregatePetTier(workspaceTabs.map((tab, index) => classifyPetTier({
    tabType: tab.type === "launcher" ? undefined : tab.type,
    seat: tabSeats[index],
  }))));

  const tabPreview = workspaceTabPreview(ws, (tab, isTabActive) =>
    getTabDisplayLabel(tab, isTabActive, metadataBySession, volatileMetadataBySession));
  const isDragged = draggingRef.current && dragIndex === wsIndex;
  const showLine = draggingRef.current && dropIndex === wsIndex && dragIndex !== wsIndex;
  const isPaneDropHover = paneDragActive && hoverWorkspaceId === ws.id;

  return (
    <>
    <div
      data-dnd-workspace-target-id={ws.id}
      ref={(el) => { itemRefs.current[wsIndex] = el; }}
      onMouseDownCapture={(e) => {
        if (e.detail < 2 && !(e.target instanceof HTMLInputElement)) renameInputReturn.current = captureInputFocusReturn();
      }}
      onDoubleClickCapture={() => { renameInputReturn.current ??= captureInputFocusReturn(); }}
      onKeyDown={(e) => {
        if (!(e.target instanceof HTMLInputElement) || e.target.ownerDocument.activeElement !== e.target
          || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || (e.key !== "Enter" && e.key !== "Escape")) return;
        // The terminal is focused before the keypress of this key and would receive it.
        e.preventDefault();
        renameInputReturn.current?.();
        renameInputReturn.current = null;
      }}
      onPointerDown={(e) => {
        suppressRowClick.current = e.button !== 0 || paneDragActive || !!e.currentTarget.querySelector("input");
        onPointerDown(e, wsIndex);
      }}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => {
        if (draggingRef.current) suppressRowClick.current = true;
        onPointerUp(e);
      }}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      onContextMenu={(e) => {
        renameInputReturn.current ??= captureInputFocusReturn();
        onContextMenu(e, ws.id);
      }}
      style={{
        touchAction: "none",
        opacity: isDragged ? 0.35 : 1,
        borderTop: showLine ? "2px solid var(--cmux-accent, #007aff)" : "2px solid transparent",
        outline: isPaneDropHover ? "1px solid var(--cmux-accent, #007aff)" : "1px solid transparent",
        outlineOffset: -2,
        background: isPaneDropHover ? "color-mix(in srgb, var(--cmux-accent) 16%, transparent)" : undefined,
      }}
    >
      <TabItem
        uiVariant={uiVariant}
        name={shownName(ws.name)}
        description={aiNaming ? frontConversationNames(ws).map(row => row.name).join("\n") : ruleDescription}
        tabCount={workspaceTabCount(ws)}
        activeTabs={tabPreview.rows}
        remainingTabCount={tabPreview.remainingCount}
        notificationCount={totalWsNotifications || undefined}
        petState={petState}
        petAtlasUrl={resolvePet(pets, ws.pet).atlasUrl}
        showPet={petDisplayMode !== "none"}
        unseenAttentionCount={unseenAttention.count}
        unseenAttentionCategory={unseenAttention.category}
        color={ws.color}
        active={active}
        renameSignal={renameSignal}
        onClick={() => {
          if (suppressRowClick.current || draggingRef.current || paneDragActive) return;
          onClick(ws.id);
          const sessionId = useUiStore.getState().activePaneId;
          const pane = ws.panes.find(candidate => paneContainsSession(candidate, sessionId));
          const tab = pane?.tabs.find(candidate => candidate.id === pane.activeTabId) ?? pane?.tabs[0];
          if (tab && (tab.type === undefined || tab.type === "terminal") && isRestorableTab(tab)) {
            focusController.request("tab-click", { sessionId: tab.sessionId });
          }
          if (!active) renameInputReturn.current = captureInputFocusReturn();
        }}
        onClose={() => onClose(ws.id)}
        onMenu={(x, y) => {
          renameInputReturn.current ??= captureInputFocusReturn();
          onMenu(ws.id, x, y);
        }}
        onRename={(newName) => onRename(ws.id, newName)}
      />
    </div>
    {showLiveTails && <WorkspaceLiveTailList workspace={ws} metadataBySession={metadataBySession} volatileMetadataBySession={volatileMetadataBySession} />}
    </>
  );
});

export default function TabBar({ uiVariant = "default", onNewWorkspace, onCloseWorkspace }: TabBarProps) {
  const workspaces = useWorkspaceListStore((s) => s.workspaces);
  const sidebarOpen = useUiStore((s) => !s.sidebarCollapsed && s.zoomedPaneId === null);
  // Off by default: the peek reads every visible tab's screen on a timer.
  const liveTailsEnabled = useSettingsStore((s) => s.sidebarLiveTailEnabled);
  const showLiveTails = sidebarOpen && liveTailsEnabled;
  const activeId = useWorkspaceListStore((s) => s.activeWorkspaceId);
  const setActive = useWorkspaceListStore((s) => s.setActiveWorkspace);
  const reorder = useWorkspaceListStore((s) => s.reorderWorkspaces);
  const rename = useWorkspaceListStore((s) => s.renameWorkspace);
  const setWorkspaceColor = useWorkspaceListStore((s) => s.setWorkspaceColor);
  const paneMoveDragActive = usePaneDragStore((s) => s.item !== null);
  const paneMoveHoverWorkspaceId = usePaneDragStore((s) => s.hoverWorkspaceId);
  const savepointDragActive = useSavepointDragStore((s) => s.item !== null);
  const savepointHoverWorkspaceId = useSavepointDragStore((s) => s.hoverWorkspaceId);
  const nativeWorkspaceHoverActive = !paneMoveDragActive && paneMoveHoverWorkspaceId !== null;
  const paneDragActive = paneMoveDragActive || savepointDragActive || nativeWorkspaceHoverActive;
  const hoverWorkspaceId = paneMoveHoverWorkspaceId ?? savepointHoverWorkspaceId;
  const paneNewWorkspaceDropActive = usePaneDragStore((s) => s.target?.kind === "new-workspace");
  const detachedNewWorkspaceDropActive = useDetachedDockStore((s) => s.target?.kind === "workspace");
  // Row dwell only opens a workspace. Sidebar release still creates a new one;
  // while waiting, show the row mark instead of two competing destinations.
  const newWorkspaceDropActive = paneNewWorkspaceDropActive || detachedNewWorkspaceDropActive && !nativeWorkspaceHoverActive;
  const tearOutMeasurement = usePaneDragStore((s) => s.tearOutMeasurement);
  const newWorkspaceShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["workspace.new"]));

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  // Pointer is currently outside the window mid-drag: releasing tears the
  // workspace out to a new OS window instead of reordering.
  const [tearOutReady, setTearOutReady] = useState(false);
  const recovery = useAutoNameRuntimeStore(state => state.recovery);
  const [contextMenu, setContextMenu] = useState<{ workspaceId: string; x: number; y: number } | null>(null);
  const [contextMenuPos, setContextMenuPos] = useState({ left: 0, top: 0 });
  const [renameSignals, setRenameSignals] = useState<Record<string, number>>({});
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
  const startY = useRef(0);
  const startX = useRef(0);
  const dragging = useRef(false);
  const nativeWorkspaceDragging = useRef(false);
  const pointerIdRef = useRef<number | null>(null);
  const dragElRef = useRef<HTMLElement | null>(null);
  const tearOutTraceRef = useRef<TearOutDragTrace | null>(null);

  useEffect(() => {
    observeTearOutDestination(workspaces.map((workspace) => workspace.id));
  }, [workspaces]);

  const handlePointerDown = useCallback((e: React.PointerEvent, index: number) => {
    if (paneDragActive) return;
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.tagName === "BUTTON" || target.tagName === "INPUT" || target.closest("button, input")) return;
    const workspaceId = workspaces[index]?.id;
    if (workspaceId && usesNativeWorkspaceDrag(workspaceId)) {
      let destination = index;
      const accepted = beginNativeWorkspaceDrag(e.nativeEvent, e.currentTarget as HTMLElement, workspaceId, {
        suppress: value => {
          dragging.current = value;
          if (value) setDragIndex(index);
          else {
            nativeWorkspaceDragging.current = false;
            setDragIndex(null); setDropIndex(null);
          }
        },
        resolve: (_x, y) => {
          destination = 0;
          for (let i = 0; i < itemRefs.current.length; i++) {
            const rect = itemRefs.current[i]?.getBoundingClientRect();
            if (rect && y > rect.top + rect.height / 2) destination = i + 1;
          }
          destination = Math.min(destination, useWorkspaceListStore.getState().workspaces.length - 1);
          setDropIndex(destination === index ? null : destination);
        },
        commit: () => {
          const sourceIndex = useWorkspaceListStore.getState().workspaces.findIndex(workspace => workspace.id === workspaceId);
          if (sourceIndex >= 0 && sourceIndex !== destination) reorder(sourceIndex, destination);
        },
      });
      if (accepted) nativeWorkspaceDragging.current = true;
      return;
    }
    startY.current = e.clientY;
    startX.current = e.clientX;
    dragging.current = false;
    pointerIdRef.current = e.pointerId;
    dragElRef.current = e.currentTarget as HTMLElement;
    tearOutTraceRef.current = createTearOutDragTrace({
      itemKind: "workspace",
      itemId: workspaces[index]?.id ?? `workspace-index-${index}`,
      pointerId: e.pointerId,
      pointer: tearOutPointerSample(e.nativeEvent),
    }, {
      sink: (measurement) => usePaneDragStore.getState().setTearOutMeasurement(measurement),
    });
    setDragIndex(index);
  }, [paneDragActive, workspaces, reorder]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (nativeWorkspaceDragging.current) return;
    if (paneDragActive) return;
    if (dragIndex === null) return;
    if (!dragging.current) {
      // Vertical movement starts a reorder; a mostly-horizontal pull (out of
      // the sidebar) starts the same drag so it can leave the window.
      if (
        Math.abs(e.clientY - startY.current) < WORKSPACE_DRAG_VERTICAL_THRESHOLD_PX
        && Math.abs(e.clientX - startX.current) < WORKSPACE_DRAG_HORIZONTAL_THRESHOLD_PX
      ) return;
      dragging.current = true;
      if (dragElRef.current && pointerIdRef.current !== null) {
        dragElRef.current.setPointerCapture(pointerIdRef.current);
        tearOutTraceRef.current?.dragging(dragElRef.current.hasPointerCapture(pointerIdRef.current));
      }
    }
    // Pointer capture keeps the moves coming after the cursor leaves the
    // window; out there the gesture stops meaning "reorder" and starts
    // meaning "tear out" (Phase 3c).
    const outside = isOutsideWindowViewport(
      e.clientX,
      e.clientY,
      window.innerWidth,
      window.innerHeight,
    );
    setTearOutReady(outside);
    const pointer = tearOutPointerSample(e.nativeEvent);
    if (outside) {
      tearOutTraceRef.current?.arm(pointer);
      setDropIndex(null);
      return;
    }
    tearOutTraceRef.current?.disarm(pointer, "workspace-reorder");
    tearOutTraceRef.current?.updateCandidate(pointer, "workspace-reorder");
    const y = e.clientY;
    let target = 0;
    for (let i = 0; i < itemRefs.current.length; i++) {
      const el = itemRefs.current[i];
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (y > rect.top + rect.height / 2) target = i + 1;
    }
    target = Math.min(target, workspaces.length - 1);
    setDropIndex(target === dragIndex ? null : target);
  }, [dragIndex, paneDragActive, workspaces.length]);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (nativeWorkspaceDragging.current) return;
    if (paneDragActive) return;
    const trace = tearOutTraceRef.current;
    trace?.pointerEvent("pointerup", tearOutPointerSample(e.nativeEvent));
    if (dragging.current && tearOutReady && dragIndex !== null) {
      const workspace = workspaces[dragIndex];
      if (workspace) {
        trace?.commitPending(workspace.id, primaryWorkspaceSessionId(workspace));
        trace?.windowCreateRequested();
        void tearOutWorkspaceToNewWindow(workspace.id, {
          x: e.screenX - 40,
          y: e.screenY - 20,
        }).then((label) => {
          if (!label) {
            trace?.failed("transfer-failed", "workspace transfer returned no destination window");
            trace?.rolledBack("source workspace remained in its original window");
            clearTearOutMeasurementAfterDelay();
            return;
          }
          trace?.windowLabelAccepted(label);
          trace?.sourceDetached();
          trace?.committed();
          clearTearOutMeasurementAfterDelay();
        }).catch((err) => {
            if (err instanceof LocalTearoutRefusal && err.phase === "moving") {
              trace?.transition("cancelled", "workspace transfer refused while another move is pending");
              clearTearOutMeasurementAfterDelay();
              return;
            }
            trace?.failed("create-failed", String(err));
            trace?.rolledBack("source workspace remained in its original window");
            clearTearOutMeasurementAfterDelay();
            console.error("[multiwindow] drag tear-out failed", err);
            useToastStore.getState().pushToast(sidebarStrings.newWindowFailed, "error");
          });
      }
    } else if (dragIndex !== null && dropIndex !== null && dragging.current) {
      trace?.transition("cancelled", "workspace was reordered instead of torn out");
      clearTearOutMeasurementAfterDelay();
      reorder(dragIndex, dropIndex);
    } else {
      trace?.transition("cancelled", "pointerup did not have a tear-out target");
      clearTearOutMeasurementAfterDelay();
    }
    setTearOutReady(false);
    setDragIndex(null);
    setDropIndex(null);
    dragging.current = false;
    pointerIdRef.current = null;
    dragElRef.current = null;
    tearOutTraceRef.current = null;
  }, [dragIndex, dropIndex, paneDragActive, reorder, tearOutReady, workspaces]);

  const handlePointerCancel = useCallback((e: React.PointerEvent) => {
    tearOutTraceRef.current?.pointerEvent("pointercancel", tearOutPointerSample(e.nativeEvent));
    tearOutTraceRef.current?.transition("cancelled", "workspace pointercancel received");
    clearTearOutMeasurementAfterDelay();
  }, []);

  const handleLostPointerCapture = useCallback((e: React.PointerEvent) => {
    if (!dragging.current) return;
    tearOutTraceRef.current?.pointerEvent("lostpointercapture", tearOutPointerSample(e.nativeEvent));
    tearOutTraceRef.current?.transition("capture-lost", "workspace pointer capture was lost");
  }, []);

  useEffect(() => {
    const up = (event: PointerEvent) => {
      if (nativeWorkspaceDragging.current) return;
      if (dragIndex !== null) {
        tearOutTraceRef.current?.pointerEvent("pointerup", tearOutPointerSample(event));
        tearOutTraceRef.current?.transition("cancelled", "window pointerup fallback cleared the drag");
        clearTearOutMeasurementAfterDelay();
        setDragIndex(null);
        setDropIndex(null);
        setTearOutReady(false);
        dragging.current = false;
        tearOutTraceRef.current = null;
      }
    };
    window.addEventListener("pointerup", up);
    return () => window.removeEventListener("pointerup", up);
  }, [dragIndex]);

  const handleContextMenu = useCallback((e: React.MouseEvent, workspaceId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ workspaceId, x: e.clientX, y: e.clientY });
  }, []);

  // The primary, mouse-only route to the same menu: the ⋮ hover button on the
  // row. Right-click still works but nothing depends on it.
  const handleMenuButton = useCallback((workspaceId: string, x: number, y: number) => {
    setContextMenu((prev) => (prev?.workspaceId === workspaceId ? null : { workspaceId, x, y }));
  }, []);

  useDismissOnOutside(Boolean(contextMenu), contextMenuRef, () => setContextMenu(null));

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    const { left, top } = clampMenuPosition(contextMenu.x, contextMenu.y, rect.width, rect.height);
    setContextMenuPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
  }, [contextMenu]);

  // A workspace closed while its menu is open must not leave a menu pointing at
  // nothing.
  useEffect(() => {
    if (contextMenu && !workspaces.some((ws) => ws.id === contextMenu.workspaceId)) {
      setContextMenu(null);
    }
  }, [contextMenu, workspaces]);

  const contextWorkspace = contextMenu
    ? workspaces.find((ws) => ws.id === contextMenu.workspaceId)
    : undefined;

  return (
    <div
      data-tauri-drag-region
      data-dnd-workspace-sidebar="true"
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--cmux-sidebar)",
        // No border here: the resizer immediately to the right draws its own
        // left border, so the seam carried two lines a pixel apart at
        // different brightness -- measured on the Mac, 40,43,45 against
        // 30,31,32, because each sat on its own ground. The resizer's line is
        // the one to keep: it goes accent while you drag, and the resizer
        // paints the pane backdrop so a wallpaper cannot show through the
        // seam either.
        flexShrink: 0,
        overflowY: "hidden",
        overflowX: "hidden",
        position: "relative",
        // Theme-adaptive sidebar text contrast. AppShell aliases
        // --cmux-text-secondary and --cmux-text-tertiary to chrome.textMuted
        // which is often too dim to read workspace labels against. Derive
        // brighter variants from the theme's own --cmux-text so the cascade
        // stays theme-aware (works on both dark and light themes).
        "--cmux-text-secondary": "color-mix(in srgb, var(--cmux-text) 82%, transparent)",
        "--cmux-text-tertiary":  "color-mix(in srgb, var(--cmux-text) 58%, transparent)",
      } as React.CSSProperties}
    >
      <LiveTailSidebarConsumer open={sidebarOpen} tailEnabled={liveTailsEnabled} />
      <div
        style={{
          // The pane tab bar is a 36px row plus its 1px rule, so 37 lands this
          // heading's rule on exactly the same scanline. Measured on the Mac
          // they ended 7px apart, which read as two panels built separately.
          height: 37,
          boxSizing: "border-box",
          padding: "0 12px 0 16px",
          borderBottom: "1px solid var(--cmux-border-hairline)",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          color: "var(--cmux-text-tertiary)",
          fontSize: "var(--cmux-text-11)",
          fontWeight: 600,
          letterSpacing: "0.02em",
        }}
      >
        <span>{sidebarStrings.workspacesHeading}</span>
        <span>{workspaces.length}</span>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden", paddingTop: 4 }}>
        {workspaces.map((ws, wsIndex) => {
          return (
            <WorkspaceTabEntry
              key={ws.id}
              uiVariant={uiVariant}
              ws={ws}
              wsIndex={wsIndex}
              active={ws.id === activeId}
              showLiveTails={showLiveTails}
              dragIndex={dragIndex}
              dropIndex={dropIndex}
              paneDragActive={paneDragActive}
              hoverWorkspaceId={hoverWorkspaceId}
              draggingRef={dragging}
              itemRefs={itemRefs}
              renameSignal={renameSignals[ws.id] ?? 0}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              onLostPointerCapture={handleLostPointerCapture}
              onContextMenu={handleContextMenu}
              onMenu={handleMenuButton}
              onClick={setActive}
              onClose={onCloseWorkspace}
              onRename={rename}
            />
          );
        })}
      </div>

      {/* New workspace button at bottom */}
      <button
        type="button"
        data-dnd-new-workspace-target="true"
        onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
        onClick={onNewWorkspace}
        title={withKey(sidebarStrings.newWorkspace, newWorkspaceShortcut)}
        className={`tab-new-workspace-btn${uiVariant === "cmux" ? " cmux-title-btn" : ""}`}
        data-pane-drag-active={paneDragActive ? "true" : undefined}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: "100%",
          background: newWorkspaceDropActive
            ? "color-mix(in srgb, var(--cmux-accent) 18%, transparent)"
            : "none",
          border: "none",
          borderTop: newWorkspaceDropActive
            ? "1px solid color-mix(in srgb, var(--cmux-accent) 70%, var(--cmux-border))"
            : "1px solid var(--cmux-border-hairline)",
          color: newWorkspaceDropActive ? "var(--cmux-text)" : "var(--cmux-text-tertiary)",
          cursor: "pointer",
          padding: "10px 16px",
          fontSize: "var(--cmux-text-12)",
          fontFamily: "var(--cmux-font-ui)",
          textAlign: "left",
          flexShrink: 0,
          outline: newWorkspaceDropActive ? "1px solid var(--cmux-accent)" : "1px solid transparent",
          outlineOffset: -3,
          boxShadow: newWorkspaceDropActive
            ? "inset 0 0 0 1px color-mix(in srgb, var(--cmux-accent) 38%, transparent)"
            : "none",
        }}
      >
        <PlusIcon />
        <span>{sidebarStrings.newWorkspace}</span>
      </button>

      <button
        type="button"
        data-open-sidebar-window="true"
        onClick={() => {
          void openChildWindow().catch((error) => {
            console.error("[multiwindow] open sidebar window failed", error);
            useToastStore.getState().pushToast(sidebarStrings.newWindowFailed, "error");
          });
        }}
        className={`tab-new-workspace-btn${uiVariant === "cmux" ? " cmux-title-btn" : ""}`}
        style={{
          width: "100%", background: "none", border: "none",
          borderTop: "1px solid var(--cmux-border-hairline)",
          color: "var(--cmux-text-tertiary)", cursor: "pointer",
          padding: "10px 16px", fontSize: "var(--cmux-text-12)", fontFamily: "var(--cmux-font-ui)",
          textAlign: "left", flexShrink: 0,
        }}
      >
        {sidebarStrings.newWindow}
      </button>

      {tearOutReady && <TearOutBanner label={`⬈ ${paneDndStrings.dropInNewWindow}`} />}
      <TearOutDiagnosticsHud measurement={tearOutMeasurement} />

      {contextMenu && contextWorkspace && (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="ワークスペースの操作"
          style={{
            ...workspaceContextMenuStyle,
            top: contextMenuPos.top,
            left: contextMenuPos.left,
          }}
        >
          <div
            style={{
              padding: "4px 12px 2px",
              color: "var(--cmux-text-tertiary)",
              fontSize: "var(--cmux-text-11)",
              fontWeight: 600,
              userSelect: "none",
            }}
          >
            色
          </div>
          <WorkspaceColorSwatches
            selected={resolveWorkspaceColor(contextWorkspace.color)?.value}
            onSelect={(color) => {
              setWorkspaceColor(contextWorkspace.id, color);
              setContextMenu(null);
            }}
          />
          <div
            style={{
              height: 1,
              margin: "4px 0",
              background: "var(--cmux-border-hairline)",
            }}
          />
          <WorkspaceContextMenuItem
            onClick={() => {
              const workspaceId = contextWorkspace.id;
              setContextMenu(null);
              setRenameSignals((prev) => ({ ...prev, [workspaceId]: (prev[workspaceId] ?? 0) + 1 }));
            }}
          >
            名前を変更
          </WorkspaceContextMenuItem>
          <WorkspaceContextMenuItem onClick={() => { const id = contextWorkspace.id; setContextMenu(null); void recoverNamesFromContent(id, nameRecoveryFeedback); }}>
            中身から名前を付け直す
          </WorkspaceContextMenuItem>
          {recovery && <WorkspaceContextMenuItem onClick={() => { setContextMenu(null); undoRecoveredNames(nameRecoveryFeedback); }}>
            名前の付け直しを元に戻す
          </WorkspaceContextMenuItem>}
          <WorkspaceContextMenuItem
            onClick={() => {
              // Tear-out (Phase 3b). The workspace moves to a new OS window
              // with its sessions still running; closing that window merges it
              // back here. Allowed even for the last workspace — the sessions
              // live on in the new window and this one shows its empty state.
              const workspaceId = contextWorkspace.id;
              setContextMenu(null);
              void tearOutWorkspaceToNewWindow(workspaceId, {
                x: window.screenX + 80,
                y: window.screenY + 60,
              }).catch((err) => {
                if (err instanceof LocalTearoutRefusal && err.phase === "moving") return;
                console.error("[multiwindow] tear-out failed", err);
                useToastStore
                  .getState()
                  .pushToast(sidebarStrings.newWindowFailed, "error");
              });
            }}
          >
            新しいウィンドウで開く
          </WorkspaceContextMenuItem>
        </div>
      )}
    </div>
  );
}
