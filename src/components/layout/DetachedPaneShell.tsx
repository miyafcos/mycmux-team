import { applyTabAccountToLaunchEnv } from "../terminal/terminalLaunchParams";
import { useDetachedPaneTitle } from "./useDetachedPaneTitle";
import { ClaudeSessionLaunchBadge } from "./ClaudeLaunchBadge";
import { TabAccountBadge } from "./TabAccountBadge";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { TEAR_OUT_DRAG_THRESHOLD_PX } from "../../lib/tearOutDiagnostics";
import {
  DETACHED_DRAG_EVENT,
  WINDOW_DRAG_EVENT,
  type DetachedDragPayload,
  type WindowDragSample,
} from "../../stores/detachedDockStore";
import XTermWrapper from "../terminal/XTermWrapper";
import { DetachedContentSwitch } from "../terminal/ContentSwitch";
import LauncherPane from "../workspace/LauncherPane";
import BrowserPane from "../workspace/BrowserPane";
import WebPaneController, { isChildWebviewPreview } from "../workspace/WebPaneController";
import WebPaneStatusBar from "../workspace/WebPaneStatusBar";
import { useWorkspaceLayoutStore } from "../../stores/workspaceLayoutStore";
import { tabScopedLaunchEnv } from "../../lib/terminalPaneLaunchEnv";
import { buildLaunchArgs } from "../../lib/terminalLaunchArgs";
import { buildTerminalPaneLaunch, withoutSpentCommand } from "../../lib/terminalPaneLaunch";
import { buildThemeVars } from "./themeVars";
import { attachGlobalFontZoom } from "../terminal/terminalMouseInputFilter";
import { isMacPlatform } from "../../lib/keybindings";
import { closePreparedTrialWindow, closeWindowWorkspacesAndDestroy, prepareTrialWindowClose } from "./SocketListener";
import { agentWireTrialBoot, cancelPreparedTrialClose, trialClosePresentation } from "../../lib/agentWireProduct";
import { useThemeStore } from "../../stores/themeStore";
import { useUiStore } from "../../stores/uiStore";
import { isRecoverablePaneSend, useComposerStore } from "../../stores/composerStore";
import { useToastStore } from "../../stores/toastStore";
import {
  beginTrialClose, clearClosingNotice, endTrialClose, showTabClosingNotice, turnAwayTrialClose,
} from "../../stores/closingNoticeStore";
import "../composer/composer.css";
import { getAgent, getDefaultAgent } from "../../lib/agents";
import type { SaveEditableArtifactResult } from "../../lib/ipc";
import { requiresLauncherDispatch } from "../../lib/launcherDispatch";
import { focusController, registerFocusReturnOwner } from "../../lib/focusController";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { hasDirtyArtifactDrafts, type ArtifactDiscardConsent } from "../../stores/artifactDraftStore";
import { windowHasUnsentDrafts } from "../../lib/tearout/dockDrafts";
import { confirmPaneClose } from "../../lib/paneCloseConfirmation";
import { isRestorableTab } from "../../lib/tabLifecycle";
import { tearoutStrings } from "./tearoutStrings";
import type { DetachedWorkspace } from "../../lib/detachedPane";
import { DashboardIcon } from "./DashboardIcon";
import { dashboardStrings } from "../dashboard/dashboardStrings";
import { toggleDetachedDashboard } from "./openDashboardForTab";
import { DetachedDashboardSurface } from "../dashboard/DetachedDashboardSurface";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { mountDetachedDashboardHost } from "../../lib/dashboardHost";
import { handleDetachedDashboardKey } from "../../lib/detachedDashboardKeys";

/** The child uses App's persistence/show lifecycle, with only one pane on screen. */
export default function DetachedPaneShell({ workspace }: { workspace: DetachedWorkspace }) {
  const bandRef = useRef<HTMLDivElement>(null);
  const themeState = useThemeStore();
  const activeSessionId = useUiStore((state) => state.activePaneId);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const pane = workspace.panes[0];
  const tab = pane.tabs.find((candidate) => candidate.id === pane.activeTabId) ?? pane.tabs[0];
  const sends = useComposerStore(state => state.paneSendsBySession[tab.sessionId]);
  const recoverableSends = sends?.filter(isRecoverablePaneSend) ?? [];
  async function copyRecoveryText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      useToastStore.getState().pushToast("本文をコピーしました。", "info");
    } catch {
      useToastStore.getState().pushToast("コピーできませんでした。本文を選択してコピーしてください。", "warning");
    }
  }
  const registerFocusOwner = useCallback((root: HTMLDivElement | null) => {
    if (!root) return;
    return registerFocusReturnOwner(root, {
      isLive: () => {
        const state = useWorkspaceListStore.getState();
        const live = state.workspaces.find(ws => ws.id === workspace.id);
        const livePane = live?.panes.find(candidate => candidate.id === pane.id);
        return state.activeWorkspaceId === workspace.id
          && livePane?.activeTabId === tab.id && livePane.tabs.some(candidate => candidate.id === tab.id && candidate.sessionId === tab.sessionId);
      },
      fallback: () => root.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea") ?? root.querySelector<HTMLButtonElement>("button"),
    });
  }, [workspace.id, pane.id, tab.id, tab.sessionId]);
  const title = useDetachedPaneTitle([tab]);
  const dashboardOpen = useDashboardViewStore(state => state.open);
  useLayoutEffect(mountDetachedDashboardHost, []);
  // A torn-out window has no window-wide zoom; only its conversations take Ctrl+wheel here.
  useEffect(() => attachGlobalFontZoom(window, { conversationOnly: true }), []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => handleDetachedDashboardKey(event, { tabId: tab.id, sessionId: tab.sessionId });
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [tab.id, tab.sessionId]);
  const setBrowserTabDirty = useWorkspaceLayoutStore((state) => state.setBrowserTabDirty);
  const refreshBrowserTabPreview = useWorkspaceLayoutStore((state) => state.refreshBrowserTabPreview);
  const handleBrowserDirtyChange = useCallback((isDirty: boolean) => {
    setBrowserTabDirty(workspace.id, pane.id, tab.id, isDirty);
  }, [workspace.id, pane.id, tab.id, setBrowserTabDirty]);
  const handleBrowserSaved = useCallback((result: SaveEditableArtifactResult) => {
    refreshBrowserTabPreview(workspace.id, pane.id, tab.id, {
      previewPath: result.previewPath,
      sourcePath: result.sourcePath,
      sourceMtimeMs: result.sourceMtimeMs,
      sourceKind: tab.sourceKind ?? "html",
    });
  }, [workspace.id, pane.id, tab.id, tab.sourceKind, refreshBrowserTabPreview]);

  // The legacy calculation remains the ordinary-provider path. Only saved
  // Codex panes use the shared reason and shell-to-launcher dispatch, and so does
  // a command tab that has to resume instead of running its command again.
  const codexLaunch = useMemo(() => tab.agentKind === "codex"
    || (!tab.agentKind && !tab.claudeSessionId && tab.agentId === "codex")
    || withoutSpentCommand(tab, pane) !== tab
    ? buildTerminalPaneLaunch(pane, tab, { getAgent, getDefaultAgent }) : null, [pane, tab]);
  const launch = useMemo(() => {
    if (codexLaunch) return { agent: codexLaunch.agent!, savedSession: codexLaunch.savedAgentSession,
      args: codexLaunch.launchArgs, launchEnv: codexLaunch.launchEnv };
    const launchThroughLauncher = !tab.commandArgv?.length
      && (requiresLauncherDispatch(tab.launchEnv ?? pane.launchEnv)
        || (tab.agentAccountId !== undefined && ["claude", "codex", "grok"].includes((tab.launchEnv ?? pane.launchEnv)?.MYCMUX_LAUNCH_TARGET
          ?? tab.agentKind ?? (tab.claudeSessionId || tab.agentId === "claude-code" ? "claude" : tab.agentId))));
    const agent = launchThroughLauncher ? getDefaultAgent() : getAgent(tab.agentId) ?? getDefaultAgent();
    const savedSession = tab.agentKind && tab.agentSessionId
      ? { kind: tab.agentKind, sessionId: tab.agentSessionId }
      : tab.claudeSessionId ? { kind: "claude" as const, sessionId: tab.claudeSessionId } : null;
    const args = tab.commandArgv?.length ? tab.commandArgv.slice(1) : buildLaunchArgs(
      agent.command, agent.args, tab.agentId, savedSession, tab.id, tab.cwd ?? pane.cwd, tab.initialPrompt,
    );
    const launchEnv: Record<string, string> = {
      ...tabScopedLaunchEnv(tab, pane),
      MYCMUX_PANE_SESSION_ID: tab.sessionId,
      MYCMUX_TAB_ID: tab.id,
    };
    if (launchThroughLauncher || tab.agentId === "shell-starter") launchEnv.__CMUX_LAUNCHER_DONE = "1";
    if (savedSession && !launchEnv.MYCMUX_HANDOFF) {
      launchEnv.MYCMUX_AGENT_KIND = savedSession.kind;
      launchEnv.MYCMUX_SESSION_ID = savedSession.sessionId;
      launchEnv.MYCMUX_RESUME = savedSession.kind;
    } else if (tab.agentId === "claude-code") {
      launchEnv.MYCMUX_AGENT_KIND = "claude";
    }
    applyTabAccountToLaunchEnv(launchEnv, launchEnv.MYCMUX_LAUNCH_TARGET ?? savedSession?.kind ?? tab.agentKind
      ?? (tab.agentId === "claude-code" ? "claude" : tab.agentId), tab.agentAccountId);
    return { agent, savedSession, args, launchEnv };
  }, [pane.cwd, pane.launchEnv, tab, codexLaunch]);

  const themeVars = useMemo(() => buildThemeVars({
    ...themeState,
    background: themeState.themeTweaks.background,
    isMac: isMacPlatform(),
    mediaActive: false,
  }), [themeState]);

  // Opening a window to type in it and having to click first is a papercut.
  useEffect(() => {
    focusController.request("programmatic", { sessionId: tab.sessionId, focus: true });
  }, [tab.sessionId]);

  useEffect(() => {
    const band = bandRef.current!;
    const child = getCurrentWindow();
    type Point = { x: number; y: number };
    let dragging = false;
    let unlisten: UnlistenFn | undefined;
    let events = Promise.resolve();
    const broadcast = (phase: DetachedDragPayload["phase"], point: Point) => {
      const payload: DetachedDragPayload = { label: child.label, workspaceId: workspace.id,
        sessionId: tab.sessionId, tabId: tab.id, screenX: point.x, screenY: point.y, phase };
      events = events.then(() => emit(DETACHED_DRAG_EVENT, payload))
        .catch((reason) => setError(String(reason)));
    };

    /*
     * Windows moves the window itself, so its edge snap is the real one - no
     * imitation matches it, and a hand-rolled version read as wrong however
     * closely it was tuned (2026-09-16). The cost is that no pointer events
     * reach this page for the rest of the drag, so the backend polls the cursor
     * and sends it back. Chromium does exactly this for a torn-out tab.
     *
     * Where that poll is unavailable (macOS, until Core Graphics is a
     * dependency) the window is moved from pointer events as before: no OS
     * snap, but dropping it back into the main window still works.
     */
    let manual: { pointerId: number; start: Point; latest: Point; origin?: Point; offset?: Point } | null = null;
    let frame: number | null = null;
    let moves = Promise.resolve();
    const position = (point: Point) => {
      moves = moves.then(() => child.setPosition(new LogicalPosition(point.x, point.y)))
        .catch((reason) => setError(String(reason)));
    };
    const flushManual = () => {
      frame = null;
      if (!manual?.offset) return;
      position({ x: manual.latest.x - manual.offset.x, y: manual.latest.y - manual.offset.y });
      broadcast("move", manual.latest);
    };
    const finishManual = (cancel: boolean) => {
      if (!manual) return;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      if (cancel && manual.origin) position(manual.origin);
      broadcast(cancel ? "cancel" : "end", manual.latest);
      const pointerId = manual.pointerId;
      manual = null;
      dragging = false;
      try {
        if (band.hasPointerCapture(pointerId)) band.releasePointerCapture(pointerId);
      } catch {
        // Capture can already be gone when the pointer left with the window.
      }
    };
    const beginManual = (event: PointerEvent) => {
      const current = { pointerId: event.pointerId,
        start: { x: event.screenX, y: event.screenY }, latest: { x: event.screenX, y: event.screenY } };
      manual = current;
      try {
        band.setPointerCapture(event.pointerId);
      } catch {
        // Non-critical; the window follows the cursor, so the band keeps
        // receiving the move stream even without capture.
      }
      void Promise.all([child.outerPosition(), child.scaleFactor()]).then(([outer, scale]) => {
        if (manual !== current) return;
        manual.origin = { x: outer.x / scale, y: outer.y / scale };
        manual.offset = { x: current.start.x - manual.origin.x, y: current.start.y - manual.origin.y };
        if (frame === null) frame = requestAnimationFrame(flushManual);
      }).catch((reason) => { if (manual === current) finishManual(true); setError(String(reason)); });
    };

    const stopWatching = () => {
      unlisten?.();
      unlisten = undefined;
      dragging = false;
    };
    const down = (event: PointerEvent) => {
      if (dragging || event.button !== 0 || (event.target as Element).closest("button")) return;
      event.preventDefault();
      dragging = true;
      const start = { x: event.screenX, y: event.screenY };
      broadcast("start", start);
      void listen<WindowDragSample>(WINDOW_DRAG_EVENT, ({ payload }) => {
        if (!dragging || manual) return;
        if (payload.done) {
          // A click on the band is not a drag. Without this floor, pressing the
          // header while the window happens to overlap the main one docks it
          // instantly, because the button comes up before anything has moved.
          const moved = Math.hypot(payload.x - start.x, payload.y - start.y);
          broadcast(moved >= TEAR_OUT_DRAG_THRESHOLD_PX ? "end" : "cancel",
            { x: payload.x, y: payload.y });
          stopWatching();
          return;
        }
        broadcast("move", { x: payload.x, y: payload.y });
      }).then((off) => {
        if (dragging) unlisten = off;
        else off();
      }).catch((reason) => setError(String(reason)));
      // Start the poll before the move loop: once the OS owns the drag this
      // page stops being scheduled reliably, and a command issued then can sit
      // unsent until the button comes up.
      void invoke<boolean>("watch_window_drag")
        .then((tracked) => {
          if (!dragging) return;
          if (!tracked) {
            stopWatching();
            dragging = true;
            beginManual(event);
            return;
          }
          return child.startDragging();
        })
        .catch((reason) => {
          broadcast("cancel", start);
          stopWatching();
          setError(String(reason));
        });
    };
    const move = (event: PointerEvent) => {
      if (manual?.pointerId !== event.pointerId) return;
      manual.latest = { x: event.screenX, y: event.screenY };
      if (frame === null) frame = requestAnimationFrame(flushManual);
    };
    const up = (event: PointerEvent) => {
      if (manual?.pointerId !== event.pointerId) return;
      manual.latest = { x: event.screenX, y: event.screenY };
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      if (manual.offset) position({ x: manual.latest.x - manual.offset.x, y: manual.latest.y - manual.offset.y });
      finishManual(false);
    };
    const cancel = (event: PointerEvent) => {
      if (manual?.pointerId === event.pointerId) finishManual(true);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && manual) { event.preventDefault(); finishManual(true); }
    };
    band.addEventListener("pointerdown", down);
    band.addEventListener("pointermove", move);
    band.addEventListener("pointerup", up);
    band.addEventListener("pointercancel", cancel);
    band.addEventListener("lostpointercapture", cancel);
    window.addEventListener("keydown", escape);
    return () => {
      if (manual) finishManual(true);
      else if (dragging) broadcast("cancel", { x: 0, y: 0 });
      stopWatching();
      band.removeEventListener("pointerdown", down);
      band.removeEventListener("pointermove", move);
      band.removeEventListener("pointerup", up);
      band.removeEventListener("pointercancel", cancel);
      band.removeEventListener("lostpointercapture", cancel);
      window.removeEventListener("keydown", escape);
    };
  }, [workspace.id, tab.id, tab.sessionId]);

  // × closes the pane, the way it does in the main window's tab strip — the way
  // back is to drag the window onto a tab strip. Closing the window itself
  // (Alt+F4, the taskbar) still hands the pane to main: an OS close means "put
  // this window away", not "end what is running in it".
  const closePane = async () => {
    if (closing) return;
    setClosing(true);
    // The window's X, Alt+F4 and the taskbar hold the same mark (C3 R0 review R3-1): a close begun one
    // way is not prepared, asked or cancelled by a request the other way.
    let trialMark: number | undefined;
    try {
      const approvedDrafts: ArtifactDiscardConsent = new Set();
      if (agentWireTrialBoot()) {
        trialMark = beginTrialClose();
        if (trialMark === undefined) {
          turnAwayTrialClose();
          return;
        }
        const plan = await prepareTrialWindowClose();
        if (!plan) return;
        // Words shown below are taken down unless the window went (C3 R0 review Q-2); only these words
        // (review R2-1).
        let wordsUp: number | undefined;
        try {
          const { panes, targetLabels } = trialClosePresentation(
            plan, useWorkspaceListStore.getState().workspaces, { kind: "window" },
          );
          if ((targetLabels.length || hasDirtyArtifactDrafts() || windowHasUnsentDrafts()) && !await confirmPaneClose(panes, "pane",
            { targetLabels, closingWindow: true, approvedDrafts })) return;
          // As on a window's X, say what is happening while the tabs are stopped, in the words of the
          // confirmation just answered. A window with nothing to stop asks nothing and shows nothing.
          if (targetLabels.length) wordsUp = showTabClosingNotice();
          if (await closePreparedTrialWindow(plan, approvedDrafts)) wordsUp = undefined;
        } finally {
          if (wordsUp !== undefined) clearClosingNotice(wordsUp);
          await cancelPreparedTrialClose(plan);
        }
        return;
      }
      if (!await confirmPaneClose([pane], "pane", { closingWindow: true, approvedDrafts })) return;
      await closeWindowWorkspacesAndDestroy(approvedDrafts);
    } catch (reason) {
      setError(tearoutStrings.failed);
      console.warn("[tearout] close failed", reason);
    } finally {
      endTrialClose(trialMark);
      setClosing(false);
    }
  };

  return (
    <div ref={registerFocusOwner} data-detached-pane-shell="true" data-cmux-themed-root="true" style={{
      ...themeVars, width: "100vw", height: "100vh", display: "flex", flexDirection: "column",
      overflow: "hidden", background: "var(--cmux-bg-solid)", color: "var(--cmux-text)",
    }}>
      <div ref={bandRef} style={{
        height: "var(--cmux-dashboard-band-height)", flex: "0 0 var(--cmux-dashboard-band-height)", display: "flex", alignItems: "center", gap: 8,
        padding: "0 6px 0 10px", background: "var(--cmux-surface)", userSelect: "none",
        borderBottom: "1px solid var(--cmux-border-hairline)", cursor: "default", touchAction: "none",
      }}>
        <span title={title} style={{
          flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          fontSize: "var(--cmux-font-size-sm)", color: "var(--cmux-text-secondary)", pointerEvents: "none",
        }}>
          {title}
        </span>
        {dashboardOpen ? null : <DetachedContentSwitch tab={tab} />}
        <ClaudeSessionLaunchBadge kind={tab.agentKind} sessionId={tab.agentSessionId ?? tab.claudeSessionId} />
        <TabAccountBadge accountId={tab.agentAccountId} sessionId={tab.sessionId} />
        {!dashboardOpen ? <button type="button" title={dashboardStrings.buttonTitle} aria-label={dashboardStrings.buttonTitle} aria-pressed={dashboardOpen}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => toggleDetachedDashboard({ tabId: tab.id, sessionId: tab.sessionId })}
          style={{ height: 22, width: 22, display: "flex", alignItems: "center", justifyContent: "center",
            fontSize: "var(--cmux-text-13)", lineHeight: 1, color: "var(--cmux-text-secondary)", background: "transparent", border: "none",
            borderRadius: "var(--cmux-radius-sm)", cursor: "pointer" }}
          onPointerEnter={(event) => { event.currentTarget.style.background = "var(--cmux-hover)"; }}
          onPointerLeave={(event) => { event.currentTarget.style.background = "transparent"; }}>
          <DashboardIcon />
        </button> : null}
        <button
          type="button"
          disabled={closing}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => { void closePane(); }}
          aria-label="このタブを閉じる"
          title="このタブを閉じます。戻すには、閉じる前に上部のバーを戻したいウィンドウのタブ欄へドラッグしてください。"
          style={{
            height: 22, width: 22, display: "flex", alignItems: "center", justifyContent: "center",
            fontSize: "var(--cmux-text-13)", lineHeight: 1, color: "var(--cmux-text-secondary)", background: "transparent",
            border: "none", borderRadius: "var(--cmux-radius-sm)", cursor: "pointer",
          }}
          onPointerEnter={(event) => { event.currentTarget.style.background = "var(--cmux-hover)"; }}
          onPointerLeave={(event) => { event.currentTarget.style.background = "transparent"; }}
        >
          ×
        </button>
      </div>
      {error && <div role="alert" style={{ padding: "4px 10px", fontSize: "var(--cmux-text-12)", color: "var(--cmux-red)" }}>{error}</div>}
      {recoverableSends.length > 0 && <details style={{ padding: "4px 10px", fontSize: "var(--cmux-font-size-sm)" }}>
        <summary>タブを移動したときに送信を確認できなかった本文</summary>
        <span>タブの入力行を確認してから本文を使ってください。</span>
        {recoverableSends.map(({ id, text }, index) => <div key={id} className="cmux-composer-recovery">
          <textarea aria-label={`送信結果が未確認の本文 ${index + 1}`} readOnly value={text} rows={2}
            style={{ flex: "1 0 100%", resize: "vertical", color: "var(--cmux-text)", background: "var(--cmux-surface)" }} />
          <button type="button" aria-label={`本文 ${index + 1} をコピー`} onClick={() => { void copyRecoveryText(text); }}>コピー</button>
        </div>)}
      </details>}
      <DetachedDashboardSurface>
      <div role="group" aria-label={`${title} の端末`} tabIndex={0} onKeyDown={(event) => { if (event.target === event.currentTarget && event.key === "Enter") { event.preventDefault(); focusController.request("pointer", { sessionId: tab.sessionId, focus: true }); } }} data-session-id={tab.sessionId} style={{ flex: 1, minHeight: 0, position: "relative" }}
        onPointerDown={() => focusController.request("pointer", { sessionId: tab.sessionId, focus: true })}>
        {tab.type === "browser" && tab.htmlPath ? (
          <>
            {/* An HTML preview here is a child webview like the Web panes are,
                and it needs the controller that measures its host and moves the
                view onto it. Without this the window shows an empty rectangle. */}
            {isChildWebviewPreview({
              type: tab.type,
              sourceKind: tab.sourceKind,
              previewPath: tab.previewPath ?? tab.htmlPath,
            }) && <WebPaneController />}
            <BrowserPane tabId={tab.id} htmlPath={tab.htmlPath} sourcePath={tab.sourcePath} sourceKind={tab.sourceKind}
              previewPath={tab.previewPath ?? tab.htmlPath} reloadKey={tab.reloadCounter ?? 0}
              isDirty={tab.isDirty ?? false} onDirtyChange={handleBrowserDirtyChange} onSaved={handleBrowserSaved} />
          </>
        ) : tab.type === "web" ? (
          <div data-web-pane-content="true"
            style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column" }}>
            <WebPaneController />
            <WebPaneStatusBar tabId={tab.id} presetId={tab.presetId ?? ""} />
            <div data-web-pane-host-tab-id={tab.id} data-web-pane-preset-id={tab.presetId}
              style={{ flex: 1, minHeight: 0 }} />
          </div>
        ) : tab.type === "launcher" ? (
          <LauncherPane workspaceId={workspace.id} paneId={pane.id} tabId={tab.id}
            sessionId={tab.sessionId} isActive={activeSessionId === tab.sessionId} cwd={tab.cwd ?? pane.cwd} />
        ) : tab.type !== "browser" && isRestorableTab(tab) ? (
          <XTermWrapper key={tab.sessionId} workspaceId={workspace.id} sessionId={tab.sessionId}
            command={codexLaunch?.launchCommand ?? tab.commandArgv?.[0] ?? launch.agent.command} args={launch.args} agentId={tab.agentId}
            agentKind={launch.savedSession?.kind ?? tab.agentKind} cwd={tab.cwd ?? pane.cwd}
            initialReplay={tab.terminalSnapshot} launchEnv={launch.launchEnv} restoreReason={codexLaunch?.restoreReason} />
        ) : <div style={{ padding: 12, fontSize: "var(--cmux-text-12)" }}>まだ起動していません</div>}
      </div>
      </DetachedDashboardSurface>
    </div>
  );
}
