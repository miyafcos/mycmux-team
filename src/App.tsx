import { lazy, Suspense, useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isScreenDocked } from "./lib/settingsDock";
import { recordPerf } from "./lib/perfTimeline";
import { reportRendererReady } from "./lib/perfDiagnostics";
import { connectOperatorFocusWindowNavigation } from "./lib/operatorFocusRequest";
import { connectClosedTabRequests } from "./lib/closedTabRestore";
import { startAgentServiceDetectionOnStartup } from "./stores/agentServiceDetectionStore";
import { startAutomaticUpdateChecks } from "./lib/updateAvailabilityScheduler";
import { listen } from "@tauri-apps/api/event";
import {
  useWorkspaceListStore,
  usePaneMetadataStore
} from "./stores/workspaceStore";
import { createWorkspaceAtCwd } from "./lib/workspaceBootstrap";
import { useWorkspacePersist, persistLoaded } from "./components/layout/SocketListener";
import { retainTrialWindow } from "./stores/trialConversationStore";
import {
  preloadTerminalConfig,
  onPtyMetadata,
  onPtyWorkDone,
  getLaunchCwd,
  layoutPublicationId,
  readWindowCloseIntentDocument,
  revealMainWindow,
  readAgentSessionMappings,
  getTerminalConfig,
  takePendingOpenPaths,
} from "./lib/ipc";
import { OPEN_PATHS_EVENT, openPathsInMainWindow } from "./lib/openWithPaths";
import { isPreparingLayoutQuit } from "./lib/layoutQuit";
import { isMainWindow, windowLabel, useWindowRole } from "./lib/windowContext";
import { installChildWindowDevHook } from "./lib/multiWindowDev";
import { useUiStore } from "./stores/uiStore";
import { agentSessionIdentityKey } from "./stores/workspaceListStore";
import { useSettingsStore } from "./stores/settingsStore";
import { applyPtyMetadata, connectLiveAgentHydration } from "./lib/liveAgentMetadata";
import type { AgentSessionKind } from "./types";
import {
  STARTUP_RESTORE_COMPLETE_EVENT,
  collectStartupSessionIds,
  getStartupSessionGateSnapshot,
  prepareStartupSessionGate,
  waitForStartupSessionGate,
} from "./lib/startupSessionGate";
import DetachedPaneShell from "./components/layout/DetachedPaneShell";
import NativePaneShell, { TearoutSourceGap } from "./components/layout/NativePaneShell";
import { isTearoutChild, markTearoutChildReady } from "./lib/tearout/runtime";
import { usesNativePaneShell } from "./lib/tearout/feature";
import { detachedWorkspaceForWindow } from "./lib/detachedPane";
import ErrorBoundary, { AppFontScope } from "./components/common/ErrorBoundary";
import ToastHost from "./components/common/ToastHost";
import ClosingNotice from "./components/common/ClosingNotice";
import { initDefaultShell } from "./lib/agents";
import { followBrowserTabTitles } from "./lib/browserTabTitles";
import { isSavepointTransferPath, receiveSavepointTransfer } from "./lib/savepointTransfer";
import { useToastStore } from "./stores/toastStore";
import { onlineStrings } from "./components/online/onlineStrings";
import { useAgentDormancy } from "./hooks/useAgentDormancy";
import { connectSessionAttentionStore } from "./stores/sessionAttentionStore";
import { connectStallStore } from "./stores/stallStore";
import { connectDispatchWatchdog } from "./stores/dispatchWatchdogStore";
import { startAutoPaneNaming, stopAutoPaneNaming } from "./lib/autoPaneNaming";
import { startSeatTabs } from "./lib/seatTabs";
import { startTabNames } from "./lib/tabNames";
import { startNameRunner } from "./lib/autoNameAiRunner";
import { startFinishedChildWatch } from "./lib/finishedChildWatch";
import { watchUserPresence } from "./lib/userPresence";
import { IS_MAC } from "./lib/keybindings";
import { routeReplyImageDrop } from "./components/dashboard/replyImages";
import { handleTerminalPathDrop } from "./components/terminal/terminalPathDrop";
import { installReloadDraftPersistence, showRecoveryMessage } from "./lib/reloadDrafts";

const loadAppShell = () => import("./components/layout/AppShell");
const AppShell = lazy(loadAppShell);

/** Longest a visible window waits for its first frames before it reveals anyway. */
const REVEAL_FRAME_FALLBACK_MS = 250;

// Kick off config fetch immediately — will be cached by the time terminals mount
preloadTerminalConfig();

// unhandledrejection is handled once in main.tsx (registered earlier, logs and
// surfaces a throttled toast) — do not register a second listener here.

function waitForSettingsHydration(): Promise<void> {
  if (useSettingsStore.persist.hasHydrated()) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let unsubscribe = () => {};
    unsubscribe = useSettingsStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
    if (useSettingsStore.persist.hasHydrated()) {
      unsubscribe();
      resolve();
    }
  });
}

function inferAgentKindFromProcessTitle(processTitle?: string): AgentSessionKind | null {
  const lowerTitle = processTitle?.toLowerCase() ?? "";
  if (lowerTitle.includes("claude-codex")) return "claude-codex";
  if (lowerTitle.includes("grok")) return "grok";
  if (lowerTitle.includes("claude")) return "claude";
  if (lowerTitle.includes("codex")) return "codex";
  return null;
}

function inferAgentKindFromTab(sessionId: string): AgentSessionKind | null {
  const { workspaces } = useWorkspaceListStore.getState();
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) {
        if (tab.sessionId !== sessionId) continue;
        if (tab.agentKind) return tab.agentKind;
        if (tab.agentId === "claude-code") return "claude";
        if (tab.agentId === "codex") return "codex";
        if (tab.agentId === "grok") return "grok";
        if (tab.agentId === "claude-codex") return "claude-codex";
      }
    }
  }
  return null;
}

async function applyAgentSessionMappings(): Promise<void> {
  const sessionIds = useWorkspaceListStore.getState().workspaces.flatMap((workspace) =>
    workspace.panes.flatMap((pane) => [pane.sessionId, ...pane.tabs.map((tab) => tab.sessionId)]),
  );
  const mappings = await readAgentSessionMappings(sessionIds);
  for (const [sessionId, mapping] of Object.entries(mappings)) {
    const metadataState = usePaneMetadataStore.getState();
    const current = metadataState.metadata[sessionId];
    if (current?.processIsShell) {
      continue;
    }
    const processKind = inferAgentKindFromProcessTitle(metadataState.volatileMetadata[sessionId]?.processTitle);
    const tabKind = inferAgentKindFromTab(sessionId);
    const kind = mapping.agent_kind ?? processKind ?? tabKind;
    if (!kind) {
      continue;
    }
    if (!processKind && tabKind && tabKind !== kind) {
      continue;
    }
    const payload = {
      claudeSessionId: kind === "claude"
        ? mapping.session_id
        : (current?.claudeSessionId ?? undefined),
      agentKind: kind,
      agentSessionId: mapping.session_id,
    };
    const claim = useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata(sessionId, payload);
    if (claim.conflict) {
      const currentKey = agentSessionIdentityKey(
        current?.agentKind,
        current?.agentSessionId,
        current?.claudeSessionId,
      );
      if (currentKey === claim.conflict.key) {
        usePaneMetadataStore.getState().clearAgentSessionId(sessionId);
        usePaneMetadataStore.getState().clearClaudeSessionId(sessionId);
      }
      continue;
    }
    usePaneMetadataStore.getState().setMetadata(sessionId, {
      agentKind: kind,
      agentSessionId: mapping.session_id,
      claudeSessionId: kind === "claude" ? mapping.session_id : current?.claudeSessionId,
    });
  }
}

function App() {
  useEffect(retainTrialWindow, []);
  const [ready, setReady] = useState(false);
  const [startupMaskVisible, setStartupMaskVisible] = useState(true);
  const [childProbeError, setChildProbeError] = useState<string | null>(null);
  const uiVariantEnv = import.meta.env.VITE_UI_VARIANT;
  const uiVariant = uiVariantEnv === "mycmux" || uiVariantEnv === "cmux" ? "cmux" : "default";
  // Startup identity controls hydration/reveal; shared tasks follow the role.
  const isMain = isMainWindow();
  useEffect(() => { if (ready) return startAgentServiceDetectionOnStartup(); }, [ready]);
  useEffect(() => { if (ready) return startAutomaticUpdateChecks(); }, [ready]);
  useEffect(() => { if (ready) return connectOperatorFocusWindowNavigation(); }, [ready]);
  useEffect(() => { if (ready) return connectClosedTabRequests(); }, [ready]);
  const hasRole = useWindowRole();
  // Selecting the workspace itself (not the array) keeps the main window off
  // this subscription entirely: it resolves to a stable null, so unrelated
  // layout churn no longer re-renders the whole shell.
  const detachedWorkspace = useWorkspaceListStore(
    (state) => detachedWorkspaceForWindow(state.workspaces, isMain),
  );
  const nativeTearoutEnabled = useSettingsStore((state) => state.nativePaneTearoutEnabled);

  const [recoveryMessage, setRecoveryMessage] = useState<string>();
  useEffect(() => installReloadDraftPersistence(setRecoveryMessage), []);
  useEffect(() => {
    if (!ready || startupMaskVisible || childProbeError) return;
    const publisher = layoutPublicationId();
    let live = true;
    void readWindowCloseIntentDocument(publisher).then(generation => {
      if (live) reportRendererReady(publisher, generation);
    }).catch(() => {});
    return () => { live = false; };
  }, [ready, startupMaskVisible, childProbeError]);
  useEffect(() => {
    if (!ready || startupMaskVisible || !recoveryMessage) return;
    const show = () => {
      if (document.hidden) return;
      showRecoveryMessage(recoveryMessage);
      setRecoveryMessage(undefined);
    };
    if (!document.hidden) return show();
    document.addEventListener("visibilitychange", show);
    return () => document.removeEventListener("visibilitychange", show);
  }, [ready, startupMaskVisible, recoveryMessage]);
  useEffect(() => watchUserPresence(), []);
  useEffect(() => { if (ready) return startSeatTabs(); }, [ready]);
  useEffect(() => { if (ready) return startTabNames(); }, [ready]);
  useEffect(() => { if (ready && hasRole) return startNameRunner(); }, [ready, hasRole]);
  useEffect(() => { if (ready) return startFinishedChildWatch(); }, [ready]);
  useWorkspacePersist();
  useAgentDormancy(ready, hasRole);

  useEffect(() => {
    if (!ready || !isMain) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    let drainTail: Promise<void> = Promise.resolve();
    const drain = () => {
      drainTail = drainTail.then(async () => {
        if (!live) return;
        const paths = await takePendingOpenPaths();
        await openPathsInMainWindow(paths);
      }).catch((error) => {
        if (live) useToastStore.getState().pushToast(`Failed to receive file-open request: ${String(error)}`, "error");
      });
    };
    void listen(OPEN_PATHS_EVENT, drain).then((unsubscribe) => {
      if (!live) unsubscribe();
      else { unlisten = unsubscribe; drain(); }
    }).catch((error) => {
      if (live) useToastStore.getState().pushToast(`Failed to listen for file-open requests: ${String(error)}`, "error");
    });
    return () => { live = false; unlisten?.(); };
  }, [ready, isMain]);

  useEffect(() => {
    if (!ready || !hasRole) return;
    return connectDispatchWatchdog();
  }, [ready, hasRole]);

  useEffect(() => {
    if (!ready) return;
    startAutoPaneNaming();
    return stopAutoPaneNaming;
  }, [ready]);

  useEffect(followBrowserTabTitles, []);

  useEffect(() => {
    async function bootstrap() {
      await Promise.all([persistLoaded, initDefaultShell(), isMain ? loadAppShell() : Promise.resolve()]);
      await waitForSettingsHydration();
      const listStore = useWorkspaceListStore.getState();
      let launchCwd: string | null = null;
      if (isMain) try {
        launchCwd = await getLaunchCwd();
      } catch { /* ignore */ }

      // No launch cwd (Start Menu / pinned shortcut) intentionally creates
      // nothing — AppShell shows the empty-state panel instead of dropping the
      // user into a bare app behind a modal.
      // Child windows never bootstrap a workspace either: they start empty and
      // receive their workspaces by adoption (Phase 3b), so creating one here
      // would spawn a stray PTY on every tear-out.
      if (isPreparingLayoutQuit()) return;
      if (isMain && listStore.workspaces.length === 0 && launchCwd) {
        createWorkspaceAtCwd(launchCwd);
      }

      const currentListState = useWorkspaceListStore.getState();
      const activeWorkspaceId = currentListState.activeWorkspaceId
        ?? currentListState.workspaces[0]?.id
        ?? null;
      const startupSessionIds = collectStartupSessionIds(
        currentListState.workspaces,
        activeWorkspaceId,
      );
      prepareStartupSessionGate(startupSessionIds);
      setStartupMaskVisible(true);

      setReady(true);
    }
    bootstrap();

    // PTY metadata listener — also computes processIsShell which drives the
    // "working" indicator (blue dot). Rust sysinfo polls every 5 seconds, and
    // the deepest-child heuristic can transiently report a shell while an
    // agent runs tool subprocesses, so a single observation is NOT a reliable
    // exit signal — marker clearing goes through confirmShellObservation.
    //
    // Mirrors agent session metadata into BOTH paneMetadataStore (live UI) AND
    // workspaceListStore (persisted via toConfig). Without the latter mirror,
    // toConfig only sees stale Pane.claudeSessionId and saves null, which is
    // why session restore was broken before v0.6.1.
    const unlistenMeta = onPtyMetadata(applyPtyMetadata);
    const disconnectLiveAgentHydration = connectLiveAgentHydration(persistLoaded);

    // Work-done listener: backend detects a foreground process transition
    // from a working process (claude/node/python/…) back to a shell and
    // emits this event. Badge the pane unless it's currently focused.
    // Deliberately does NOT clear agent session markers here: the transition
    // signal fires for agent tool subprocesses too, and a single misfire used
    // to permanently delete the persisted session id. The metadata listener's
    // confirmShellObservation guard above owns marker clearing.
    const unlistenWorkDone = onPtyWorkDone((evt) => {
      const activePaneId = useUiStore.getState().activePaneId;
      if (activePaneId === evt.session_id) return;
      usePaneMetadataStore.getState().notifyWorkDone(evt.session_id);
    });
    const unlistenAttention = connectSessionAttentionStore();
    unlistenAttention.catch((error) => {
      console.warn("[attention] Failed to subscribe to session status changes", error);
    });
    const disconnectStallDetection = connectStallStore();

    // Drag-and-drop: route folder drops to the correct terminal pane
    const unlistenDragDrop = getCurrentWebview().onDragDropEvent(async (event) => {
      if (event.payload.type !== "drop" || isScreenDocked()) return;
      const { paths, position } = event.payload;
      if (!paths || paths.length === 0) return;

      if (paths.length === 1 && isSavepointTransferPath(paths[0])) {
        try {
          const result = await receiveSavepointTransfer(paths[0]);
          useToastStore.getState().pushToast(
            result.imported
              ? onlineStrings.transferReceived
              : onlineStrings.transferAlreadyReceived,
            "info",
          );
        } catch (error) {
          console.error("[mycmux] failed to receive dropped savepoint transfer", error);
          useToastStore.getState().pushToast(
            onlineStrings.transferReceiveErrorPrefix + String(error),
            "error",
          );
        }
        return;
      }

      // Convert physical pixels to CSS pixels
      const scale = window.devicePixelRatio || 1;
      const cssX = position.x / scale;
      const cssY = position.y / scale;

      // Find the terminal pane under the drop position
      const el = document.elementFromPoint(cssX, cssY);
      if (routeReplyImageDrop(paths, el)) return;
      await handleTerminalPathDrop(paths, el);
    });

    const refreshAgentSessionMappings = (): void => {
      void applyAgentSessionMappings().catch((error) => {
        console.warn("[sessions] Failed to read agent session mappings:", error);
      });
    };
    refreshAgentSessionMappings();
    window.addEventListener(STARTUP_RESTORE_COMPLETE_EVENT, refreshAgentSessionMappings);
    const mappingFallbackTimer = window.setTimeout(refreshAgentSessionMappings, 15000);

    return () => {
      unlistenMeta.then((f) => f()).catch(() => {});
      unlistenWorkDone.then((f) => f()).catch(() => {});
      unlistenAttention.then((f) => f()).catch(() => {});
      disconnectStallDetection();
      disconnectLiveAgentHydration();
      unlistenDragDrop.then((f) => f()).catch(() => {});
      window.removeEventListener(STARTUP_RESTORE_COMPLETE_EVENT, refreshAgentSessionMappings);
      window.clearTimeout(mappingFallbackTimer);
    };
  }, []);

  // Child boot probe: prove IPC actually works in this window before letting it
  // masquerade as a usable shell. A capability mismatch (capabilities/default.json
  // must list the `mycmux-w*` glob) leaves a child window permission-less, and
  // then *every* invoke fails — which would otherwise show up as an empty,
  // inert window with errors buried in a devtools console nobody opened.
  useEffect(() => {
    installChildWindowDevHook();
    if (isMain) return;

    let cancelled = false;
    getTerminalConfig()
      .then(() => {
        if (!cancelled) setChildProbeError(null);
      })
      .catch((error) => {
        console.error("[multiwindow] child window IPC probe failed", error);
        if (!cancelled) {
          setChildProbeError(error instanceof Error ? error.message : String(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isMain]);

  useEffect(() => {
    if (!ready) return;

    let cancelled = false;
    let started = false;
    let rafA = 0;
    let rafB = 0;
    let frameFallback: ReturnType<typeof setTimeout> | null = null;

    const reveal = async (): Promise<void> => {
      if (cancelled || started) return;
      started = true;
      cancelAnimationFrame(rafA);
      cancelAnimationFrame(rafB);
      if (frameFallback !== null) clearTimeout(frameFallback);
      try {
        recordPerf("window.reveal.request", windowLabel());
        if (!isMain) {
          // Restored children clear their one-shot marker as soon as they report ready.
          const tearout = isTearoutChild();
          if (tearout) setStartupMaskVisible(false);
          await markTearoutChildReady();
          if (tearout) return;
          recordPerf("window.visible", windowLabel());
          setStartupMaskVisible(false);
          requestAnimationFrame(() => requestAnimationFrame(() => recordPerf("workspace.first.frame", windowLabel())));
          return;
        }
        const { expected } = getStartupSessionGateSnapshot();
        const startupTimeoutMs = Math.min(12000, Math.max(1800, 700 + expected * 350));
        const gateCompletion = waitForStartupSessionGate(startupTimeoutMs);
        await revealMainWindow();
        recordPerf("window.visible", windowLabel());
        if (cancelled) return;
        setStartupMaskVisible(false);
        requestAnimationFrame(() => requestAnimationFrame(() => recordPerf("workspace.first.frame", windowLabel())));
        void gateCompletion.then((gateResult) => {
          if (gateResult.timedOut) {
            console.warn(`[startup] session gate timed out with ${gateResult.pending} sessions still pending`);
          }
        });
      } catch (error) {
        console.error(error);
        setStartupMaskVisible(false);
      }
    };

    // Normally the window shows after its second frame, so the first paint is
    // already there. WKWebView runs no animation frames for a window that is not
    // on screen, though, and every child window is built hidden: on macOS those
    // frames never came, and a torn-out pane sat invisible until the 6 s Rust
    // fallback showed it (measured on a Mac mini, 2026-09-17). A hidden Mac page
    // therefore reveals right away and paints once it is visible; anywhere else
    // a missing frame (an occluded window) costs at most the fallback delay.
    rafA = requestAnimationFrame(() => {
      rafB = requestAnimationFrame(() => { void reveal(); });
    });
    frameFallback = setTimeout(
      () => { void reveal(); },
      IS_MAC && document.visibilityState === "hidden" ? 0 : REVEAL_FRAME_FALLBACK_MS,
    );

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafA);
      cancelAnimationFrame(rafB);
      if (frameFallback !== null) clearTimeout(frameFallback);
    };
  }, [ready, isMain]);

  if (childProbeError) {
    return (
      <AppFontScope>
        <div
          style={{
            width: "100vw",
            height: "100vh",
            background: "color-mix(in srgb, var(--cmux-red) 16%, var(--cmux-boot-bg, #0a0a0a))",
            color: "var(--cmux-boot-fg, #ededed)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            padding: 32,
            textAlign: "center",
            fontSize: "var(--cmux-text-13)",
            lineHeight: 1.6,
            userSelect: "text",
          }}
        >
          <div style={{ fontSize: "var(--cmux-text-18)", fontWeight: 700 }}>
            このウィンドウはバックエンドに接続できません
          </div>
          <div style={{ maxWidth: 620 }}>
            ウィンドウ <code>{windowLabel()}</code> からの IPC が失敗しました。
            <br />
            src-tauri/capabilities/default.json の windows に
            <code> &quot;mycmux-w*&quot; </code>
            が含まれているか確認してください。
          </div>
          <pre
            style={{
              maxWidth: "80vw",
              maxHeight: "40vh",
              overflow: "auto",
              background: "rgba(0,0,0,0.35)",
              padding: 12,
              borderRadius: 6,
              fontSize: "var(--cmux-text-12)",
              whiteSpace: "pre-wrap",
            }}
          >
            {childProbeError}
          </pre>
        </div>
      </AppFontScope>
    );
  }

  if (!ready) {
    return (
      <div
        style={{
          width: "100vw",
          height: "100vh",
          background: "var(--cmux-boot-bg, #0a0a0a)",
        }}
      />
    );
  }

  return (
    <AppFontScope>
      <div style={{ position: "relative", width: "100vw", height: "100vh", background: "var(--cmux-boot-bg, #0a0a0a)" }}>
        <ErrorBoundary>
          {usesNativePaneShell(isTearoutChild(), detachedWorkspace !== null, nativeTearoutEnabled) ? <NativePaneShell /> : detachedWorkspace
            ? <DetachedPaneShell workspace={detachedWorkspace} />
            : <Suspense fallback={<div style={{ width: "100%", height: "100%" }} />}>
                <AppShell uiVariant={uiVariant} />
              </Suspense>}
          <ToastHost />
          <ClosingNotice />
          <TearoutSourceGap />
        </ErrorBoundary>
        {startupMaskVisible && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: "var(--cmux-boot-bg, #0a0a0a)",
              zIndex: 9999,
              pointerEvents: "none",
            }}
          />
        )}
      </div>
    </AppFontScope>
  );
}

export default App;
