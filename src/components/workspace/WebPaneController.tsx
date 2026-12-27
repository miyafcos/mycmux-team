import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { folderAwareAssetUrl } from "../../lib/localAssetUrl";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { usePaneDragStore } from "../../stores/paneDragStore";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { useSavepointDragStore } from "../../stores/savepointDragStore";
import { paneContainsSession, useWorkspaceListStore } from "../../stores/workspaceListStore";
import { useUiStore } from "../../stores/uiStore";
import { focusController } from "../../lib/focusController";
import { isNonTerminalEditor } from "../../lib/keybindings";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import {
  OCCLUDER_SELECTOR,
  WEB_FOCUS_BLOCKERS,
  OPERATOR_FOCUS_ACCEPTED_EVENT,
  OPERATOR_FOCUS_EVENT,
  requestOperatorFocusInWindow,
  findOperatorFocusWindow,
  isOperatorFocusBlocked,
  jumpToOperatorFocusTab,
  parseOperatorFocusRequest,
  useOperatorFocusNoticeStore,
  type OperatorFocusRefusal,
} from "../../lib/operatorFocusRequest";
import { webPaneStrings } from "./webPaneStrings";
import { useWebPaneTranscriptStore } from "../../stores/webPaneTranscriptStore";
import { isPlacementSamplingEnabled, recordPerf, recordPlacementSample } from "../../lib/perfTimeline";
import type { Workspace } from "../../types";
import {
  createWebPane,
  destroyWebPane,
  reloadPreviewWebPane,
  updateWebPane,
  WEB_PANE_SIGNIN_EVENT,
  type WebPaneBounds,
  type WebPaneSigninEvent,
} from "./webPaneApi";
import {
  deriveWebPaneForwardedShortcuts,
  dispatchWebPaneKeydown,
  displayedPaneShortcutSource,
  WEB_PANE_KEYDOWN_EVENT,
  WEB_PANE_SHORTCUT_WAITING_EVENT,
  type WebPaneForwardedKey,
} from "./webPaneShortcuts";

const PLACEMENT_MUTATION_SELECTOR = `${OCCLUDER_SELECTOR},[data-web-pane-host-tab-id]`;

function placementMutation(records: MutationRecord[], hosts: ReadonlySet<HTMLElement>): boolean {
  for (const record of records) {
    const target = record.target;
    if (!(target instanceof Element) || target.closest(".xterm")) continue;
    if (record.type === "childList") {
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (node instanceof Element && (node.matches(PLACEMENT_MUTATION_SELECTOR)
          || node.querySelector(PLACEMENT_MUTATION_SELECTOR))) return true;
      }
      continue;
    }
    // Session/status decorations change class and style during ordinary output.
    // A changed tab-bar height is independently reported by the host observer.
    if (target.closest(".pane-tabbar") && !target.matches(OCCLUDER_SELECTOR)) continue;
    if (target.matches(PLACEMENT_MUTATION_SELECTOR)
      || target.querySelector(PLACEMENT_MUTATION_SELECTOR)) return true;
    for (const host of hosts) if (target.contains(host)) return true;
    if (record.attributeName === "class" && /cmux-overlay-backdrop|cmux-popover-panel/.test(record.oldValue ?? "")) return true;
    if (record.attributeName === "role" && record.oldValue === "menu") return true;
    if (record.attributeName === "aria-modal" && record.oldValue === "true") return true;
    if (record.attributeName === "data-cmux-native-webview-occluder" && record.oldValue !== null) return true;
  }
  return false;
}

export interface WebPaneTabDescriptor {
  tabId: string;
  presetId: string;
  webBackground?: boolean;
  webInitialUrl?: string;
  /**
   * The file a document preview shows. Only the `preview` preset has one:
   * it is turned into an asset URL by the controller, which is where the
   * Tauri API lives, so this stays a plain path that a test can read.
   */
  previewPath?: string;
  /**
   * Bumped when the file has been written again. An existing preview is
   * navigated back to its original file in the same child webview.
   */
  previewReload?: number;
}

/**
 * The preset a local document preview runs under.
 *
 * It is not in the launcher: nobody opens an empty preview. It exists so a
 * report can be shown by a real browser view -- its scripts run, its
 * relative pictures resolve, and laying out 13 MB of it no longer blocks the
 * thread that paints the terminal.
 */
export const DOCUMENT_PREVIEW_PRESET_ID = "preview";

/**
 * Which kinds are shown by a child webview rather than by an iframe.
 *
 * Only HTML. Markdown, text and the Office previews are documents the app
 * renders itself and paints in the current theme, and the pane has to reach
 * into them to answer their links; PDF is already handed to the platform's
 * own viewer.
 */
export function isChildWebviewPreview(tab: {
  type?: string;
  sourceKind?: string;
  previewPath?: string;
}): boolean {
  return tab.type === "browser" && tab.sourceKind === "html" && Boolean(tab.previewPath);
}

export function collectWebPaneTabs(workspaces: readonly Workspace[]): WebPaneTabDescriptor[] {
  return workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => (
    pane.tabs.flatMap((tab): WebPaneTabDescriptor[] => {
      if (tab.type === "web" && tab.presetId) {
        return [{
          tabId: tab.id,
          presetId: tab.presetId,
          webBackground: tab.webBackground,
          webInitialUrl: tab.webInitialUrl,
        }];
      }
      // The same fallback the pane uses for its own host rectangle. A tab
      // that carries only htmlPath would otherwise show a host with no
      // webview over it: a white rectangle and no way to tell why.
      const previewPath = tab.previewPath ?? tab.htmlPath;
      if (isChildWebviewPreview({ ...tab, previewPath })) {
        return [{
          tabId: tab.id,
          presetId: DOCUMENT_PREVIEW_PRESET_ID,
          previewPath,
          previewReload: tab.reloadCounter ?? 0,
        }];
      }
      return [];
    })
  )));
}

function findHost(tabId: string): HTMLElement | null {
  const hosts = document.querySelectorAll<HTMLElement>("[data-web-pane-host-tab-id]");
  for (const host of hosts) {
    if (host.dataset.webPaneHostTabId === tabId) return host;
  }
  return null;
}

export function webPaneBoundsForHost(host: HTMLElement | null): WebPaneBounds | null {
  if (!host) return null;
  const style = window.getComputedStyle(host);
  if (style.display === "none" || style.visibility === "hidden") return null;
  const rect = host.getBoundingClientRect();
  if (
    !Number.isFinite(rect.x)
    || !Number.isFinite(rect.y)
    || !Number.isFinite(rect.width)
    || !Number.isFinite(rect.height)
    || rect.width <= 0
    || rect.height <= 0
  ) return null;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/**
 * What makes this tab's webview the one it already has. A change here tears
 * the webview down and builds it again.
 */
export function webPaneIdentity(tab: WebPaneTabDescriptor): string {
  return tab.presetId === DOCUMENT_PREVIEW_PRESET_ID
    ? `${tab.presetId}:${tab.previewPath ?? ""}`
    : tab.presetId;
}

/**
 * The address the webview is pointed at. A preview names a file on disk; the
 * asset protocol is what a webview is allowed to read it through.
 */
export function webPaneUrl(
  tab: WebPaneTabDescriptor | undefined,
  toAssetUrl: (path: string) => string = folderAwareAssetUrl,
): string | undefined {
  if (!tab) return undefined;
  if (tab.presetId !== DOCUMENT_PREVIEW_PRESET_ID) return tab.webInitialUrl;
  return tab.previewPath ? toAssetUrl(tab.previewPath) : undefined;
}

function frameKey(bounds: WebPaneBounds | null): string {
  return bounds
    ? `${bounds.x.toFixed(2)}:${bounds.y.toFixed(2)}:${bounds.width.toFixed(2)}:${bounds.height.toFixed(2)}`
    : "hidden";
}

function activeTerminalSession() {
  const { activeWorkspaceId, workspaces } = useWorkspaceListStore.getState();
  const session = useUiStore.getState().activePaneId;
  const workspace = workspaces.find(item => item.id === activeWorkspaceId);
  const pane = workspace?.panes.find(item => paneContainsSession(item, session));
  const target = pane?.tabs.find(tab => tab.id === pane.activeTabId) ?? pane?.tabs[0];
  return target && (target.type === undefined || target.type === "terminal") ? target.sessionId : null;
}

function isWebPaneInputBlocked() {
  return useDashboardViewStore.getState().open || useUiStore.getState().isKeybindingsOpen
    || document.querySelector(WEB_FOCUS_BLOCKERS) !== null;
}

// A checkbox of the resume panel holds no draft, so the terminal can take the input back from it.
function holdsDraft(element: Element | null) {
  return isNonTerminalEditor(element)
    && !element?.matches("[data-pane-hover-focus-ignore='resume'] input[type='checkbox']");
}

function focusVisibleTerminal(session: string, alreadyRequested = false) {
  // A native child can take input while the primary still remembers another draft.
  const active = document.activeElement;
  const composer = active?.closest<HTMLElement>("[data-composer-session]")?.dataset.composerSession;
  if (composer === session) return;
  if (composer && active instanceof HTMLElement) active.blur();
  else if (alreadyRequested || holdsDraft(active)) return;

  // Workspace history can point to a hidden tab in the same pane.
  const ui = useUiStore.getState();
  if (ui.activePaneId !== session) ui.setActivePaneId(session);
  focusController.focusSessionSoon(session);
}

export default function WebPaneController() {
  const [linkBlocked, setLinkBlocked] = useState(false);
  const blockedNotice = useOperatorFocusNoticeStore(({ notices }) =>
    Array.from(notices.values()).includes("blocked"));
  const workspaces = useWorkspaceListStore((state) => state.workspaces);
  const keybindings = useKeybindingStore((state) => state.keybindings);
  const paneDragActive = usePaneDragStore((state) => state.item !== null);
  const savepointDragActive = useSavepointDragStore((state) => state.item !== null);
  const readingTabIds = useWebPaneTranscriptStore((state) => state.readingTabIds);
  const tabs = useMemo(() => collectWebPaneTabs(workspaces), [workspaces]);
  // File identity controls creation. The reload counter has its own effect so
  // opening changed contents keeps the same native child webview.
  const hasWebPanes = tabs.length > 0;
  const tabsSignature = tabs
    .map((tab) => `${tab.tabId}:${webPaneIdentity(tab)}`)
    .sort()
    .join("|");
  const forwardedShortcuts = useMemo(
    () => deriveWebPaneForwardedShortcuts(keybindings),
    [keybindings],
  );
  const shortcutsSignature = forwardedShortcuts.join("|");

  const descriptorsRef = useRef(tabs);
  descriptorsRef.current = tabs;
  const desiredRef = useRef(new Map<string, string>());
  const knownRef = useRef(new Map<string, string>());
  const reloadsRef = useRef(new Map<string, number>());
  const reloadIdentitiesRef = useRef(new Map<string, string>());
  const identitiesRef = useRef(new Map<string, string>());
  const createdRef = useRef(new Set<string>());
  const openingRef = useRef(new Set<string>());
  const failedRef = useRef(new Set<string>());
  const transferRetryRef = useRef(new Map<string, { attempts: number; retryAt: number }>());
  const lastFrameRef = useRef(new Map<string, string>());
  // Tabs whose profile folder is currently held by a sign-in browser window.
  // Recreating a webview then would fight the other process for the folder.
  const suspendedRef = useRef(new Set<string>());
  const operationsRef = useRef(new Map<string, Promise<void>>());
  const dragBlockedRef = useRef(false);
  const forwardedShortcutsRef = useRef(new Set<string>());
  // Tabs the dashboard is reading. They are parked instead of hidden so the
  // page keeps running while the dashboard covers the workspace.
  const readingRef = useRef(new Set<string>());
  // Placement is event driven. The ref lets workspace and drag state wake the
  // scheduler without rebuilding its observers for every store update.
  const wakePlacementRef = useRef<(() => void) | null>(null);

  desiredRef.current = new Map(tabs.map((tab) => [tab.tabId, tab.presetId]));
  identitiesRef.current = new Map(tabs.map((tab) => [tab.tabId, webPaneIdentity(tab)]));
  dragBlockedRef.current = paneDragActive || savepointDragActive;
  forwardedShortcutsRef.current = new Set(forwardedShortcuts);
  readingRef.current = new Set(readingTabIds);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const primary = getCurrentWebview();
    void primary.listen<WebPaneForwardedKey>(WEB_PANE_KEYDOWN_EVENT, (event) => {
      if (cancelled) return;
      const previousWorkspace = useWorkspaceListStore.getState().activeWorkspaceId;
      let accepted = false;
      const handled = !dispatchWebPaneKeydown(
        event.payload,
        forwardedShortcutsRef.current,
        new Set(desiredRef.current.keys()),
        (tabId) => {
          if (suspendedRef.current.has(tabId) || isWebPaneInputBlocked()) return false;
          const tab = displayedPaneShortcutSource(tabId);
          if (!tab || !(tab.type === "web" && tab.presetId
            || isChildWebviewPreview({ ...tab, previewPath: tab.previewPath ?? tab.htmlPath }))) return false;
          const ui = useUiStore.getState();
          if (ui.activePaneId === tab.sessionId) ui.bumpFocusRevision();
          ui.setActivePaneId(tab.sessionId);
          accepted = true;
          return true;
        },
      );
      // Only a consumed shortcut that actually selected a terminal gives up child input.
      if (!accepted || !handled) return;
      const session = activeTerminalSession();
      if (!session) return;
      void emit("mycmux:web-pane-return-focus", { owner: primary.label, tabId: event.payload.tabId }).catch(() => undefined);
      // Pane and tab commands already schedule terminal focus. Workspace changes only select it.
      const alreadyRequested = previousWorkspace === useWorkspaceListStore.getState().activeWorkspaceId
        && useUiStore.getState().activePaneId === session;
      focusVisibleTerminal(session, alreadyRequested);
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      unlisten?.();
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelFocusWait: (() => void) | undefined;
    const primary = getCurrentWebview();
    const returned = primary.listen("mycmux:web-pane-input-returned", () => {
      cancelFocusWait?.();
      if (cancelled || document.hidden || isWebPaneInputBlocked()) return;
      const session = activeTerminalSession();
      if (!session) return;
      if (document.hasFocus()) {
        focusVisibleTerminal(session);
        return;
      }

      // Native acknowledgement can precede the primary window's focus event.
      const revision = useUiStore.getState().focusRevision;
      const previous = document.activeElement;
      const onFocus = () => {
        cancelFocusWait?.();
        if (!document.hasFocus() || document.hidden || isWebPaneInputBlocked()
          || useUiStore.getState().focusRevision !== revision || activeTerminalSession() !== session
          || (document.activeElement !== previous && holdsDraft(document.activeElement))) return;
        focusVisibleTerminal(session);
      };
      const expiry = window.setTimeout(() => cancelFocusWait?.(), 100);
      cancelFocusWait = () => {
        window.clearTimeout(expiry);
        window.removeEventListener("focus", onFocus);
        cancelFocusWait = undefined;
      };
      window.addEventListener("focus", onFocus, { once: true });
    }).catch(() => undefined);
    const subscription = primary.listen("web-pane-link-blocked", () => {
      if (cancelled) return;
      setLinkBlocked(true);
      clearTimeout(timer);
      timer = setTimeout(() => setLinkBlocked(false), 8_000);
    }).catch(() => undefined);
    return () => {
      clearTimeout(timer);
      cancelled = true;
      cancelFocusWait?.();
      void returned.then(unlisten => unlisten?.());
      void subscription.then(unlisten => unlisten?.());
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    void getCurrentWebview().listen<unknown>(WEB_PANE_SHORTCUT_WAITING_EVENT, ({ payload: tabId }) => {
      if (cancelled || typeof tabId !== "string" || suspendedRef.current.has(tabId)
        || document.visibilityState === "hidden" || displayedPaneShortcutSource(tabId)?.type !== "web") return;
      clearTimeout(timers.get(tabId));
      useOperatorFocusNoticeStore.setState(({ waitingShortcuts }) => ({ waitingShortcuts: new Set(waitingShortcuts).add(tabId) }));
      timers.set(tabId, setTimeout(() => {
        timers.delete(tabId);
        useOperatorFocusNoticeStore.setState(({ waitingShortcuts }) => {
          const remaining = new Set(waitingShortcuts);
          remaining.delete(tabId);
          return { waitingShortcuts: remaining };
        });
      }, 8_000));
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    }).catch(() => undefined);

    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      cancelled = true;
      unlisten?.();
      useOperatorFocusNoticeStore.setState({ waitingShortcuts: new Set() });
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const noticeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const windowLookups = new Map<string, object>();

    function showNotice(tabId: string, reason: OperatorFocusRefusal | null) {
      clearTimeout(noticeTimers.get(tabId));
      noticeTimers.delete(tabId);
      useOperatorFocusNoticeStore.setState(state => {
        if (!reason && !state.notices.has(tabId)) return state;
        const notices = new Map(state.notices);
        if (reason) notices.set(tabId, reason);
        else notices.delete(tabId);
        return { notices };
      });
      if (reason) {
        noticeTimers.set(tabId, setTimeout(() => showNotice(tabId, null), 8_000));
      }
    }

    void getCurrentWebview().listen<unknown>(OPERATOR_FOCUS_EVENT, async (event) => {
      const request = parseOperatorFocusRequest(event.payload);
      if (cancelled || !request || suspendedRef.current.has(request.tabId)) return;
      const source = displayedPaneShortcutSource(request.tabId);
      if (source?.type !== "web" || source.presetId !== "browser") return;
      if (document.visibilityState === "hidden") return;
      windowLookups.delete(request.tabId);
      if ("refused" in request) {
        showNotice(request.tabId, request.refused);
        return;
      }

      const reason = isOperatorFocusBlocked(dragBlockedRef.current) ? "blocked"
        : jumpToOperatorFocusTab(request.targetTabId);
      if (reason === "missing") {
        windowLookups.set(request.tabId, request);
        const otherWindow = await findOperatorFocusWindow(request.targetTabId).catch(() => null);
        if (cancelled || windowLookups.get(request.tabId) !== request) return;
        windowLookups.delete(request.tabId);
        if (otherWindow) {
          if (isOperatorFocusBlocked(dragBlockedRef.current)) {
            showNotice(request.tabId, "blocked");
            return;
          }
          showNotice(request.tabId, null);
          windowLookups.set(request.tabId, request);
          void requestOperatorFocusInWindow(otherWindow, request.targetTabId, request.requestId).then(result => {
            if (cancelled || windowLookups.get(request.tabId) !== request) return;
            windowLookups.delete(request.tabId);
            showNotice(request.tabId, result);
          });
          return;
        }
      }
      showNotice(request.tabId, reason);
      if (reason === null) {
        void emit(OPERATOR_FOCUS_ACCEPTED_EVENT, { requestId: request.requestId }).catch(() => undefined);
      }
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      for (const timer of noticeTimers.values()) clearTimeout(timer);
      cancelled = true;
      unlisten?.();
      useOperatorFocusNoticeStore.setState({ notices: new Map() });
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<WebPaneSigninEvent>(WEB_PANE_SIGNIN_EVENT, (event) => {
      const { tabIds, state } = event.payload;
      for (const tabId of tabIds) {
        if (state === "running") {
          // Rust already closed these webviews to free the profile folder, so
          // forget they exist -- otherwise the pane stays blank for good.
          suspendedRef.current.add(tabId);
          createdRef.current.delete(tabId);
          openingRef.current.delete(tabId);
          failedRef.current.delete(tabId);
          lastFrameRef.current.delete(tabId);
        } else {
          suspendedRef.current.delete(tabId);
        }
      }
      wakePlacementRef.current?.();
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      unlisten?.();
      cancelled = true;
    };
  }, []);

  const enqueue = useCallback((tabId: string, operation: () => Promise<void>): void => {
    const previous = operationsRef.current.get(tabId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(operation)
      .catch((error) => {
        console.error("[web-pane] operation failed", tabId, error);
      });
    operationsRef.current.set(tabId, next);
    void next.finally(() => {
      if (operationsRef.current.get(tabId) === next) operationsRef.current.delete(tabId);
    });
  }, []);

  useEffect(() => {
    const next = new Map(tabs.map((tab) => [tab.tabId, webPaneIdentity(tab)]));
    for (const [tabId, previousIdentity] of knownRef.current) {
      const nextIdentity = next.get(tabId);
      if (nextIdentity === previousIdentity) continue;
      openingRef.current.delete(tabId);
      failedRef.current.delete(tabId);
      lastFrameRef.current.delete(tabId);
      transferRetryRef.current.delete(tabId);
      enqueue(tabId, async () => {
        await destroyWebPane(tabId);
        createdRef.current.delete(tabId);
      });
    }
    knownRef.current = next;
    for (const tabId of next.keys()) failedRef.current.delete(tabId);
    wakePlacementRef.current?.();
  }, [enqueue, tabsSignature]);

  useEffect(() => {
    const next = new Map(tabs.filter((tab) => tab.presetId === DOCUMENT_PREVIEW_PRESET_ID)
      .map((tab) => [tab.tabId, tab.previewReload ?? 0]));
    for (const tab of tabs) {
      if (tab.presetId !== DOCUMENT_PREVIEW_PRESET_ID) continue;
      const previous = reloadsRef.current.get(tab.tabId);
      if (previous === undefined || previous === (tab.previewReload ?? 0)) continue;
      if (reloadIdentitiesRef.current.get(tab.tabId) !== webPaneIdentity(tab)) continue;
      if (!createdRef.current.has(tab.tabId) && !openingRef.current.has(tab.tabId)) continue;
      enqueue(tab.tabId, async () => {
        try {
          await reloadPreviewWebPane(tab.tabId);
          recordPerf("webpane.preview.reloaded", tab.tabId);
        } catch (error) {
          // A failed reload must not leave a stale document visible. Recreate
          // only on that exceptional path using the current descriptor.
          await destroyWebPane(tab.tabId);
          createdRef.current.delete(tab.tabId);
          lastFrameRef.current.delete(tab.tabId);
          wakePlacementRef.current?.();
          throw error;
        }
      });
    }
    reloadsRef.current = next;
    reloadIdentitiesRef.current = new Map(tabs.map((tab) => [tab.tabId, webPaneIdentity(tab)]));
  }, [enqueue, tabs]);

  useEffect(() => {
    wakePlacementRef.current?.();
  }, [workspaces, paneDragActive, savepointDragActive, readingTabIds]);

  useEffect(() => {
    if (!hasWebPanes) return;
    let cancelled = false;
    let rafId = 0;
    let frameFallback: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let settleUntil = 0;
    let stableFrames = 0;
    let previousFrames = "";
    const observedHosts = new Set<HTMLElement>();
    const hostObserver = typeof ResizeObserver === "undefined"
      ? null : new ResizeObserver(() => wake());

    const stopIdleTimer = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = null;
    };

    const scheduleIdleCheck = (delay = 1000) => {
      if (cancelled || idleTimer !== null) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        schedule();
      }, delay);
    };

    const schedule = () => {
      if (cancelled || rafId !== 0) return;
      rafId = window.requestAnimationFrame(tick);
      // A hidden WKWebView can stop rAF entirely. Placement still has to
      // recover when that window becomes visible or a transfer finishes.
      frameFallback = setTimeout(() => {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
        tick();
      }, 100);
    };

    const wake = () => {
      if (cancelled) return;
      settleUntil = performance.now() + 250;
      stableFrames = 0;
      stopIdleTimer();
      schedule();
    };

    const tick = () => {
      rafId = 0;
      if (frameFallback !== null) clearTimeout(frameFallback);
      frameFallback = null;
      if (cancelled) return;
      if (
        desiredRef.current.size === 0
        && createdRef.current.size === 0
        && openingRef.current.size === 0
      ) {
        for (const host of observedHosts) hostObserver?.unobserve(host);
        observedHosts.clear();
        return;
      }
      const samplePlacement = isPlacementSamplingEnabled();
      const placementStart = samplePlacement ? performance.now() : 0;
      let hostQueries = 0;
      const occluders = [...document.querySelectorAll<HTMLElement>(OCCLUDER_SELECTOR)];
      const domOccluded = document.visibilityState === "hidden"
        || occluders.some(element => element.dataset.cmuxNativeWebviewOccluder !== "overlap");
      const blocked = dragBlockedRef.current || domOccluded;
      const overlapBounds = blocked ? [] : occluders
        .filter(element => !element.closest("[hidden],[inert],[aria-hidden='true']")
          && getComputedStyle(element).visibility !== "hidden")
        .map(element => element.getBoundingClientRect())
        .filter(bounds => bounds.width > 0 && bounds.height > 0);
      const currentHosts = new Set<HTMLElement>();
      const frameParts: string[] = [];
      let nextRetryAt = Infinity;

      for (const [tabId, presetId] of desiredRef.current) {
        if (suspendedRef.current.has(tabId)) continue;
        const retry = transferRetryRef.current.get(tabId);
        if (retry && Date.now() < retry.retryAt) {
          nextRetryAt = Math.min(nextRetryAt, retry.retryAt);
          continue;
        }
        const host = blocked ? null : findHost(tabId);
        if (host) {
          currentHosts.add(host);
          if (!observedHosts.has(host)) hostObserver?.observe(host);
        }
        if (samplePlacement && !blocked) hostQueries += 1;
        const hostBounds = webPaneBoundsForHost(host);
        const bounds = hostBounds && overlapBounds.some(overlay =>
          overlay.left < hostBounds.x + hostBounds.width && overlay.right > hostBounds.x
          && overlay.top < hostBounds.y + hostBounds.height && overlay.bottom > hostBounds.y)
          ? null : hostBounds;
        const tab = descriptorsRef.current.find((candidate) => candidate.tabId === tabId);
        const park = bounds === null && (tab?.webBackground === true || readingRef.current.has(tabId));
        const key = `${park ? "parked" : frameKey(bounds)}:${shortcutsSignature}`;
        frameParts.push(`${tabId}:${key}`);

        if ((bounds || tab?.webBackground) && !createdRef.current.has(tabId) && !openingRef.current.has(tabId) && !failedRef.current.has(tabId)) {
          openingRef.current.add(tabId);
          recordPerf("webpane.create.queued", tabId);
          enqueue(tabId, async () => {
            try {
              const url = webPaneUrl(tab);
              recordPerf("webpane.create.invoke", tabId);
              if (bounds) {
                await createWebPane(tabId, presetId, bounds, forwardedShortcuts,
                  url === undefined ? undefined : { url });
              } else {
                await createWebPane(tabId, presetId,
                  { x: 0, y: 0, width: 1024, height: 768 }, forwardedShortcuts,
                  { visible: false, url });
              }
              if (!desiredRef.current.has(tabId)) {
                await destroyWebPane(tabId);
                createdRef.current.delete(tabId);
                return;
              }
              transferRetryRef.current.delete(tabId);
              createdRef.current.add(tabId);
              recordPerf("webpane.create.resolved", tabId);
              lastFrameRef.current.delete(tabId);
            } catch (error) {
              // The source controller releases the old webview after adoption.
              // Retry only that ownership collision, without destroying its view.
              const attempts = transferRetryRef.current.get(tabId)?.attempts ?? 0;
              if (String(error).includes(`web pane ${tabId} is attached to a different window`)
                && desiredRef.current.has(tabId) && attempts < 20) {
                transferRetryRef.current.set(tabId, { attempts: attempts + 1, retryAt: Date.now() + 250 });
                return;
              }
              transferRetryRef.current.delete(tabId);
              failedRef.current.add(tabId);
              throw error;
            } finally {
              openingRef.current.delete(tabId);
              wakePlacementRef.current?.();
            }
          });
        } else if (createdRef.current.has(tabId) && lastFrameRef.current.get(tabId) !== key) {
          lastFrameRef.current.set(tabId, key);
          recordPerf(bounds ? "webpane.position.visible" : "webpane.position.hidden", tabId);
          // A background tab is parked off-screen rather than hidden: a hidden
          // WebView2 pauses requestAnimationFrame and Gemini's streamed answer
          // never reaches the DOM (2026-09-07).
          enqueue(tabId, () => (park
            ? updateWebPane(tabId, null, false, forwardedShortcuts, { park: true })
            : updateWebPane(tabId, bounds, bounds !== null, forwardedShortcuts)));
        }
      }

      for (const host of observedHosts) {
        if (!currentHosts.has(host)) hostObserver?.unobserve(host);
      }
      observedHosts.clear();
      for (const host of currentHosts) observedHosts.add(host);

      if (samplePlacement) recordPlacementSample(performance.now() - placementStart, hostQueries);
      const frames = frameParts.join("|");
      if (frames !== previousFrames) {
        previousFrames = frames;
        settleUntil = performance.now() + 250;
        stableFrames = 0;
      } else stableFrames += 1;
      if (performance.now() < settleUntil || stableFrames < 2) schedule();
      else scheduleIdleCheck(Number.isFinite(nextRetryAt)
        ? Math.max(1, Math.min(1000, nextRetryAt - Date.now())) : 1000);
    };

    const domObserver = new MutationObserver((records) => {
      if (placementMutation(records, observedHosts)) wake();
    });
    domObserver.observe(document.body, {
      subtree: true, childList: true, attributes: true, attributeOldValue: true,
      attributeFilter: ["class", "style", "hidden", "aria-hidden", "open", "data-state",
        "role", "aria-modal", "data-cmux-native-webview-occluder"],
    });
    window.addEventListener("resize", wake);
    window.visualViewport?.addEventListener("resize", wake);
    document.addEventListener("visibilitychange", wake);
    wakePlacementRef.current = wake;
    wake();
    return () => {
      cancelled = true;
      wakePlacementRef.current = null;
      domObserver.disconnect();
      hostObserver?.disconnect();
      window.removeEventListener("resize", wake);
      window.visualViewport?.removeEventListener("resize", wake);
      document.removeEventListener("visibilitychange", wake);
      stopIdleTimer();
      if (frameFallback !== null) clearTimeout(frameFallback);
      window.cancelAnimationFrame(rafId);
    };
  }, [enqueue, forwardedShortcuts, shortcutsSignature, hasWebPanes]);

  if (!blockedNotice && !linkBlocked) return null;
  // Stay above the native pane. Only the operator notice is also announced in the strip.
  return createPortal(
    <div data-operator-focus-blocked-notice={blockedNotice || undefined}
      aria-hidden={blockedNotice || undefined} role={blockedNotice ? undefined : "status"} style={{
      position: "fixed", zIndex: 10_001, top: 8, left: "50%", transform: "translateX(-50%)",
      maxWidth: "calc(100vw - 32px)", padding: "6px 10px", pointerEvents: "none",
      fontSize: "var(--cmux-text-12)", color: "var(--cmux-text)", background: "var(--cmux-popover, #161616)",
      border: "1px solid var(--cmux-border)", borderRadius: 6,
    }}>
      {blockedNotice ? webPaneStrings.operatorFocus.blocked : webPaneStrings.linkBlocked}
    </div>,
    document.body,
  );
}
