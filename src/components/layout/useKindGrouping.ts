/**
 * Keeps the 「種類ごと」 plans of an open panel up to date: the number side by
 * side, tabs that come and go, projects as they arrive, and the other windows.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useShallow } from "zustand/react/shallow";
import { aiFeatureSetFrom } from "../../lib/aiFeature";
import { readGroupingParents } from "../../lib/groupingParents";
import { GROUPING_SCAN_TIMEOUT_MS, runAttributeGroupingJudge } from "../../lib/groupingPrecompute";
import { boundedGroupingWait } from "../../lib/groupingWaits";
import { onHumanSentChanged } from "../../lib/humanSent";
import { getPtyMetadataSnapshot, getWindowFragments, listRunningSessionIds, WINDOW_REGISTRY_CHANGED_EVENT } from "../../lib/ipc";
import { paneRegistry } from "../../lib/paneEvidence";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { useTabNameStore } from "../../lib/tabNameStore";
import { loadKeptTabNames } from "../../lib/tabNames";
import { windowLabel } from "../../lib/windowContext";
import { useAiSettingsStore } from "../../stores/aiSettingsStore";
import { useLauncherDirsStore } from "../../stores/launcherDirsStore";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { useThemeStore } from "../../stores/themeStore";
import { useUiStore } from "../../stores/uiStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { charactersPerPane } from "./kindGrouping";
import { countOtherWindowConversations } from "./kindGroupingPlan";
import {
  askKindAgain,
  askKindProjects,
  buildKindAnalysis,
  displayKey,
  kindChoice,
  kindLabels,
  kindScan,
  terminalCellWidth,
  type KindChoice,
} from "./kindGroupingScreen";
import type { GroupingAnalysisResult, GroupingScan } from "./tabGrouping";

function useKindDisplay(enabled: boolean) {
  const kept = useSettingsStore((state) => state.groupingCapacityByDisplay);
  const fontSize = useThemeStore((state) => state.fontSize);
  const fontFamily = useThemeStore((state) => state.fontFamily);
  const sidebar = useUiStore((state) => state.sidebarCollapsed ? 0 : state.sidebarWidth);
  const [unsaved, setUnsaved] = useState<{ display: string; choice: KindChoice } | null>(null);
  const [viewport, setViewport] = useState("");
  const refresh = useCallback(() => setViewport(`${displayKey()}/${window.innerWidth}`), []);
  useEffect(() => {
    if (!enabled) {
      setUnsaved(null);
      return;
    }
    // Moving between monitors need not resize the webview.
    window.addEventListener("resize", refresh);
    window.addEventListener("focus", refresh);
    const signals = [
      Promise.resolve().then(() => getCurrentWindow().onMoved(refresh)),
      Promise.resolve().then(() => getCurrentWindow().onScaleChanged(refresh)),
    ].map((signal) => signal.catch(() => undefined));
    refresh();
    return () => {
      window.removeEventListener("resize", refresh);
      window.removeEventListener("focus", refresh);
      for (const signal of signals) void signal.then((stop) => stop?.());
    };
  }, [enabled, refresh]);

  const measured = useMemo(() => enabled && typeof window !== "undefined"
    ? { display: displayKey(), width: window.innerWidth - sidebar, cell: terminalCellWidth(fontSize, fontFamily) }
    : null, [enabled, fontSize, fontFamily, sidebar, viewport]);
  const saveFailed = Boolean(measured && unsaved?.display === measured.display);
  const choice = measured ? kindChoice(saveFailed ? unsaved?.choice : kept?.[measured.display], measured.width, measured.cell) : null;
  const keep = (next: KindChoice) => {
    const display = displayKey();
    refresh();
    try {
      useSettingsStore.getState().setGroupingCapacity(display, next);
      setUnsaved(null);
    } catch {
      setUnsaved({ display, choice: next });
    }
  };
  return { measured, choice, keep, saveFailed };
}

function useOtherConversations(enabled: boolean, retry: number) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setCount(0);
      return;
    }
    let current = true;
    let reading: AbortController | undefined;
    const refresh = async () => {
      if (!current) return;
      reading?.abort();
      reading = new AbortController();
      const { signal } = reading;
      try {
        const fragments = await boundedGroupingWait(getWindowFragments(), GROUPING_SCAN_TIMEOUT_MS, signal);
        if (signal.aborted) return;
        const label = windowLabel();
        // A snapshot can only add information for a peer terminal with a session ID.
        const needsSnapshot = fragments.some((fragment) => fragment.window_label !== label
          && fragment.workspaces?.some((workspace) => workspace.panes.some((pane) =>
            pane.tabs?.some((tab) => tab.session_id && (!tab.type || tab.type === "terminal")))));
        const processes = needsSnapshot
          ? await boundedGroupingWait(getPtyMetadataSnapshot(), GROUPING_SCAN_TIMEOUT_MS, signal).catch(() => ({})) : {};
        if (!signal.aborted) setCount(countOtherWindowConversations(fragments, label,
          useWorkspaceListStore.getState().workspaces.map((workspace) => workspace.id), processes));
      } catch {
        // Keep the most recent count until the next successful read.
      } finally {
        if (!signal.aborted) reading = undefined;
      }
    };
    void refresh();
    const listener = listen(WINDOW_REGISTRY_CHANGED_EVENT, () => { void refresh(); }).catch(() => undefined);
    // A peer publishing its tabs raises no ownership event. Follow the dashboard's refresh interval.
    const interval = window.setInterval(() => { if (!document.hidden && !reading) void refresh(); }, 3000);
    return () => {
      current = false;
      reading?.abort();
      window.clearInterval(interval);
      void listener.then((stop) => stop?.());
    };
  }, [enabled, retry]);
  return count;
}

export function useKindGrouping({ enabled, paused, untouched, confirming, show }: {
  /** The panel is open on 「種類ごと」. */
  enabled: boolean;
  /** An apply is under way or its result is on screen. */
  paused: boolean;
  /** Nothing the user did would be lost by building the plans again. */
  untouched: boolean;
  confirming: boolean;
  show: (analysis: GroupingAnalysisResult) => void;
}) {
  const workspaces = useWorkspaceListStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspaceListStore((state) => state.activeWorkspaceId);
  const activeSessionId = useUiStore((state) => state.activePaneId ?? state.lastActivePaneId);
  const names = useTabNameStore((state) => state.names);
  const registryView = useLauncherDirsStore((state) => state.view);
  const loading = useLauncherDirsStore((state) => state.loading);
  const aiOn = useAiSettingsStore((state) => Boolean(aiFeatureSetFrom(state, "tab_rearrange")));
  const [namesReady, setNamesReady] = useState(false);
  const [revision, setRevision] = useState(0);
  const [retry, setRetry] = useState(0);
  const [asking, setAsking] = useState(false);
  const [askFailed, setAskFailed] = useState(false);
  const askingRef = useRef<Promise<void> | null>(null);
  const { measured, choice: nextChoice, keep, saveFailed } = useKindDisplay(enabled);
  const otherWindows = useOtherConversations(enabled, retry);

  useEffect(() => {
    if (!enabled) {
      setNamesReady(false);
      setAsking(false);
      setAskFailed(false);
      return;
    }
    let current = true;
    void loadKeptTabNames().then(() => { if (current) setNamesReady(true); }).catch(() => {});
    const dirs = useLauncherDirsStore.getState();
    if (!dirs.view && !dirs.loading) void dirs.load();
    const stop = onHumanSentChanged(() => setRevision((value) => value + 1));
    return () => { current = false; askingRef.current = null; stop(); };
  }, [enabled, retry]);

  // Ignore terminal output and clocks. A tab can acquire a conversation without changing its id.
  const sessions = useMemo(() => workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) =>
    pane.tabs.map((tab) => tab.sessionId))), [workspaces]);
  const identities = usePaneMetadataStore(useShallow((state) => !enabled ? [] : sessions.flatMap((id) => {
    const meta = state.metadata[id], live = state.volatileMetadata[id];
    return [meta?.agentSessionId, meta?.claudeSessionId, meta?.agentKind, meta?.cwd,
      live?.liveAgentKind, live?.ptyAlive, live?.liveAgentObservationKnown, live?.liveAgentSessionId];
  })));
  const layout = useMemo(() => JSON.stringify(workspaces.map((workspace) => [
    workspace.id, workspace.name, workspace.nameSource, workspace.splitColumns,
    workspace.panes.map((pane) => [pane.id, pane.cwd, pane.activeTabId, pane.pinnedTabId, pane.tabs.map((tab) => [
      tab.id, tab.sessionId, tab.type, tab.agentId, tab.agentKind, tab.agentSessionId, tab.claudeSessionId, tab.cwd,
      tab.label, tab.labelSource, tab.displayName, tab.displayNameSource, tab.lastProcess, tab.commandArgv,
      tab.launchEnv?.MYCMUX_LAUNCH_TARGET, tab.launchEnv?.MYCMUX_AGENT_KIND, tab.launchEnv?.MYCMUX_RESUME,
      tab.agentAccountId ?? tab.launchEnv?.MYCMUX_LAUNCH_ACCOUNT,
      tab.lifecycle, tab.origin, tab.delegatedByTabId, tab.delegatedAt,
    ])]),
  ])), [workspaces]);

  const scan = useMemo(() => {
    if (!enabled) return null;
    const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
    return kindScan(useWorkspaceListStore.getState().workspaces, metadata, Date.now(), volatileMetadata);
  }, [enabled, layout, identities, retry]);
  const [linked, setLinked] = useState<{ scan: GroupingScan; result: GroupingScan } | null>(null);
  useEffect(() => {
    setLinked(null);
    if (!scan) return;
    let current = true;
    void readGroupingParents(scan, true).then((result) => {
      if (current && result !== scan) setLinked({ scan, result });
    });
    return () => { current = false; };
  }, [scan]);

  const source = linked && linked.scan === scan ? linked.result : scan;
  const ready = namesReady && Boolean(registryView) && !loading;
  const inputs = useMemo(() => ({ source }), [source, activeWorkspaceId, activeSessionId, names, registryView,
    aiOn, ready, revision]);
  const [built, setBuilt] = useState<{
    inputs: typeof inputs;
    choice: KindChoice;
    projects: ReturnType<typeof kindLabels>;
    displayNames: Map<string, string>;
  } | null>(null);
  useEffect(() => {
    if (!enabled) {
      setBuilt(null);
      return;
    }
    if (paused || !source || !nextChoice) return;
    const reuse = built !== null && built.inputs === inputs;
    if (reuse && built.choice.count === nextChoice.count && built.choice.rows === nextChoice.rows) return;
    // A new scan invalidates an unedited confirmation. A late judge reply does not.
    if (built && (!untouched || (confirming && built.inputs.source === source))) return;
    const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
    // Changing the grid does not change the evidence for any project's name.
    const projects = reuse ? built.projects : kindLabels(source, paneRegistry(), names);
    const displayNames = reuse ? built.displayNames : new Map(source.workspaces.flatMap((workspace) =>
      workspace.panes.flatMap((pane) => pane.tabs.map((tab) => [
        tab.id, getTabDisplayLabel(tab, pane.activeTabId === tab.id, metadata, volatileMetadata),
      ] as const))));
    setBuilt({ inputs, choice: nextChoice, projects, displayNames });
    show(buildKindAnalysis({
      scan: source, labels: projects.labels, displayNames, choice: nextChoice, metadata, volatileMetadata,
      activeWorkspaceId, activeSessionId,
    }));
    if (reuse || !aiOn || askingRef.current || !ready || (!projects.pending && !projects.undecided.length)) return;
    const request = projects.pending ?? askKindProjects(projects,
      (prompt) => runAttributeGroupingJudge(prompt, crypto.randomUUID()));
    askingRef.current = request;
    setAsking(true);
    setAskFailed(false);
    void request.catch(() => {
      if (askingRef.current === request) setAskFailed(true);
    }).finally(() => {
      if (askingRef.current !== request) return;
      askingRef.current = null;
      setAsking(false);
      setRevision((value) => value + 1);
    });
  }, [activeSessionId, activeWorkspaceId, aiOn, built, confirming, enabled, inputs, names, nextChoice, paused, ready, show, source, untouched]);

  const choice = built?.choice ?? nextChoice;
  const characters = measured && choice
    ? charactersPerPane(measured.width, measured.cell, Math.ceil(choice.count / choice.rows)) : 0;
  return {
    choice: enabled ? choice : null,
    labels: built?.projects.labels,
    displayNames: built?.displayNames,
    characters,
    asking,
    askFailed: askFailed && !asking,
    otherWindows,
    keep,
    saveFailed,
    /** 「再分析する」: ask once more and build the plans again. */
    reanalyze: () => {
      askKindAgain();
      askingRef.current = null;
      setAsking(false);
      setAskFailed(false);
      setBuilt(null);
      setRetry((value) => value + 1);
    },
  };
}

/** Running terminals, so that an apply starts no other; nothing when they cannot be read. */
export async function runningSessions(signal?: AbortSignal): Promise<Set<string> | undefined> {
  try {
    const ids = await boundedGroupingWait(listRunningSessionIds(), GROUPING_SCAN_TIMEOUT_MS, signal);
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? new Set(ids) : undefined;
  } catch {
    return undefined;
  }
}
