import { useSettingsStore } from "../stores/settingsStore";
import { useWorkspaceLayoutStore } from "../stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useLauncherDirsStore } from "../stores/launcherDirsStore";
import type { Pane, PaneTab, Workspace } from "../types";
import type { GroupingScan } from "../components/layout/tabGrouping";
import { paneRegistry } from "./paneEvidence";
import { readAutoNameScan, isRecordlessTab, liveNamingBinding, liveNamingMaterialSignature, namingScanStillCurrent } from "./autoNameEvidence";
import { createAutoNamePolicy, isAutomaticNameTarget, UNKNOWN_AUTO_NAME } from "./autoNamePolicy";
import { isRecordlessAgentKind } from "./agentDisplayKind";
import { useLiveBriefStore } from "../stores/liveBriefStore";
import { aggregateWorkspaceName, createAutoWorkspaceNamePolicy, peerWorkspaceNames, workspaceNameAllocator, type WorkspaceNameSummary } from "./autoWorkspaceNaming";
import { useAutoNameRuntimeStore, isPaneNameHeld, isWorkspaceNameHeld, pruneNamingRuntime } from "../stores/autoNameRuntimeStore";
import { namingBinding, type AutoNameScan } from "./autoNameMaterial";
import type { PaneIdentityResult } from "./paneIdentity";
import { reportAutoNameFailures } from "./autoNameDiagnostics";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { onNamingSwitch, shownTabName } from "./tabNames";

export const AUTO_PANE_NAMING_DEBOUNCE_MS = 350;
export const AUTO_PANE_NAMING_INTERVAL_MS = 30_000;
export interface AutoPaneNamingDependencies {
  enabled: () => boolean;
  workspaceEnabled?: () => boolean;
  peerNames?: typeof peerWorkspaceNames;
  afterIdentify?: (scan: GroupingScan, peers?: ReadonlySet<string> | null) => void;
  scan: () => Promise<GroupingScan>;
  identify: (scan: GroupingScan) => PaneIdentityResult;
  nextCheckMs?: () => number | undefined;
  bindingMatches?: (evidence: GroupingScan["tabs"][number], tab: PaneTab, pane: Pane) => boolean;
  /** An AI or agent-given name is on this tab; no rule name goes over it. */
  namedElsewhere?: (tab: PaneTab) => boolean;
  workspaces: () => Workspace[];
  subscribe: (listener: () => void) => () => void;
  setDisplayName: (workspaceId: string, paneId: string, tabId: string, name: string | undefined) => void;
  setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval; clearInterval: typeof clearInterval;
}
export function buildAutoPaneNamingSignature(tab: {
  id: string; cwd?: string; label?: string; labelSource?: string; agentKind?: string;
  agentSessionId?: string; sessionTitle?: string | null; taskTitle?: string | null;
}): string {
  return JSON.stringify([tab.id, tab.cwd, tab.label, tab.labelSource, tab.agentKind,
    tab.agentSessionId, tab.sessionTitle, tab.taskTitle]);
}
function materialSignature(workspaces: Workspace[]): string {
  return JSON.stringify(workspaces.map(w => [w.id, w.name, w.nameSource, w.status, w.panes.map(p => [p.id, p.activeTabId, p.tabs.map(t =>
    [buildAutoPaneNamingSignature(t), t.sessionId, t.agentAccountId, t.origin, t.lifecycle])])]));
}
function metadataMaterialSignature(metadata: ReturnType<typeof usePaneMetadataStore.getState>["metadata"]): string {
  return JSON.stringify(Object.entries(metadata).map(([id, m]) => [id, m.cwd, m.agentKind, m.agentSessionId, m.claudeSessionId]));
}
function defaultDependencies(): AutoPaneNamingDependencies {
  const newPolicy = () => createAutoNamePolicy(Date.now, paneRegistry,
    (tab, meaning) => isPaneNameHeld(tab.id, meaning.binding, meaning.contentKey),
    tab => getTabDisplayLabel(tab, true, usePaneMetadataStore.getState().metadata, usePaneMetadataStore.getState().volatileMetadata));
  const policy = newPolicy();
  let revision = useAutoNameRuntimeStore.getState().revision;
  const workspacePolicy = createAutoWorkspaceNamePolicy();
  return {
    enabled: () => useSettingsStore.getState().autoPaneNamingEnabled,
    workspaceEnabled: () => useSettingsStore.getState().autoWorkspaceNamingEnabled,
    scan: readAutoNameScan,
    peerNames: peerWorkspaceNames,
    bindingMatches: (evidence, tab, pane) => namingBinding(evidence) === liveNamingBinding(tab, pane),
    namedElsewhere: tab => shownTabName(tab) !== undefined,
    identify: scan => {
      const nextRevision = useAutoNameRuntimeStore.getState().revision;
      if (nextRevision !== revision) {
        const runtime = useAutoNameRuntimeStore.getState();
        policy.reset([...runtime.invalidatedTabs].filter(([, at]) => at > revision && at <= nextRevision).map(([id]) => id));
        workspacePolicy.reset([...runtime.invalidatedWorkspaces].filter(([, at]) => at > revision && at <= nextRevision).map(([id]) => id));
        revision = nextRevision;
      }
      return policy.identify(scan);
    },
    nextCheckMs: () => policy.nextCheckMs(),
    afterIdentify: (scan, peers) => {
      const current = useWorkspaceListStore.getState();
      const scanned = new Map(scan.tabs.map(tab => [tab.id, tab]));
      const currentMeanings = (workspaces: Workspace[]) => new Map([...policy.meanings()].filter(([id, meaning]) => {
        const pane = workspaces.flatMap(w => w.panes).find(p => p.tabs.some(t => t.id === id));
        const tab = pane?.tabs.find(t => t.id === id); const input = scanned.get(id);
        return tab && liveNamingBinding(tab, pane) === meaning.binding
          && (!input || !(scan as Partial<AutoNameScan>).naming || namingScanStillCurrent(scan as AutoNameScan, input));
      }));
      const meanings = currentMeanings(current.workspaces);
      const automatic = new Set(current.workspaces.flatMap(w => w.panes.flatMap(p => p.tabs.filter(isAutomaticNameTarget).map(t => t.id))));
      void reportAutoNameFailures(new Map([...meanings].filter(([id]) => automatic.has(id))), Date.now(), (scan as Partial<AutoNameScan>).naming);
      const descriptions = new Map<string, string>();
      const summaries = new Map<string, WorkspaceNameSummary>();
      const patches = [];
      const allocateName = workspaceNameAllocator(current.workspaces, peers);
      const workspaceIds = new Set(current.workspaces.map(w => w.id));
      workspacePolicy.prune(workspaceIds);
      pruneNamingRuntime(workspaceIds, new Set(current.workspaces.flatMap(w => w.panes.flatMap(p => p.tabs.map(t => t.id)))));
      for (const workspace of current.workspaces) {
        const summary = aggregateWorkspaceName(workspace, meanings, liveNamingBinding, isRecordlessTab);
        descriptions.set(workspace.id, summary.description); summaries.set(workspace.id, summary);
        if (!useSettingsStore.getState().autoWorkspaceNamingEnabled || isWorkspaceNameHeld(workspace.id, summary.key)) continue;
        if (workspace.nameSource === "auto" && summary.name) summary.name = allocateName(workspace, summary.name);
        const name = workspacePolicy.candidate(workspace, summary);
        if (name) patches.push({ id: workspace.id, expectedName: workspace.name, expectedSource: "auto" as const, name, nameSource: "auto" as const });
      }
      const applied = current.applyNamePatches({ tabs: [], workspaces: patches }, workspace => {
        const summary = summaries.get(workspace.id), runtime = useAutoNameRuntimeStore.getState();
        return !!summary && useSettingsStore.getState().autoWorkspaceNamingEnabled && workspace.status !== "stopped"
          && (runtime.invalidatedWorkspaces.get(workspace.id) ?? 0) <= revision
          && summary.key === aggregateWorkspaceName(workspace, currentMeanings([workspace]), liveNamingBinding, isRecordlessTab).key
          && !isWorkspaceNameHeld(workspace.id, summary.key);
      });
      for (const id of applied) workspacePolicy.committed(id, summaries.get(id)!);
      const runtime = useAutoNameRuntimeStore.getState();
      if (JSON.stringify([...runtime.descriptions]) !== JSON.stringify([...descriptions])) useAutoNameRuntimeStore.setState({ descriptions });
      useAutoNameRuntimeStore.setState({ meanings });
    },
    workspaces: () => useWorkspaceListStore.getState().workspaces,
    setDisplayName: (w, p, t, name) => useWorkspaceLayoutStore.getState().setTabDisplayName(w, p, t, name),
    subscribe: listener => {
      let signature = materialSignature(useWorkspaceListStore.getState().workspaces);
      let metadataSignature = metadataMaterialSignature(usePaneMetadataStore.getState().metadata);
      let liveSignature = liveNamingMaterialSignature(useLiveBriefStore.getState());
      const unsubscribers = [
        onNamingSwitch(listener),
        useAutoNameRuntimeStore.subscribe((state, previous) => { if (state.revision !== previous.revision) listener(); }),
        useLiveBriefStore.subscribe((state, previous) => {
          if (state.briefsBySession === previous.briefsBySession && state.eventsBySession === previous.eventsBySession && state.listEventsBySession === previous.listEventsBySession) return;
          const next = liveNamingMaterialSignature(state);
          if (next !== liveSignature) { liveSignature = next; listener(); }
        }),
        // Both stores change far more often than the naming material does (focus, output
        // heartbeats); skip the signature work unless the watched slice was replaced.
        useWorkspaceListStore.subscribe((state, previous) => {
          if (state.workspaces === previous.workspaces) return;
          const next = materialSignature(state.workspaces);
          if (next !== signature) { signature = next; listener(); }
        }),
        useSettingsStore.subscribe((state, previous) => { if (state.autoPaneNamingEnabled !== previous.autoPaneNamingEnabled || state.autoWorkspaceNamingEnabled !== previous.autoWorkspaceNamingEnabled) listener(); }),
        useLauncherDirsStore.subscribe((state, previous) => { if (state.view !== previous.view) listener(); }),
        usePaneMetadataStore.subscribe((state, previous) => {
          if (state.metadata === previous.metadata) return;
          const next = metadataMaterialSignature(state.metadata);
          if (next !== metadataSignature) { metadataSignature = next; listener(); }
        }),
      ];
      return () => unsubscribers.forEach(unsubscribe => unsubscribe());
    },
    // The scheduler calls these as `deps.setInterval(...)`. A browser's timer functions throw
    // "Illegal invocation" when `this` is not the window, which took down the whole app at
    // startup in WebView2 (v0.80.1), so each one is bound to the global object here.
    setTimeout: globalThis.setTimeout.bind(globalThis) as typeof setTimeout,
    clearTimeout: globalThis.clearTimeout.bind(globalThis) as typeof clearTimeout,
    setInterval: globalThis.setInterval.bind(globalThis) as typeof setInterval,
    clearInterval: globalThis.clearInterval.bind(globalThis) as typeof clearInterval,
  };
}
export interface AutoPaneNamingScheduler { start: () => void; stop: () => void; runNow: () => Promise<void>; readonly running: boolean }
export function createAutoPaneNamingScheduler(deps: AutoPaneNamingDependencies = defaultDependencies()): AutoPaneNamingScheduler {
  let started = false; let running = false; let epoch = 0; let dirty = false;
  let previousPaneEnabled: boolean | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const active = () => deps.enabled() || (deps.workspaceEnabled?.() ?? false);
  const clearAutomaticNames = () => {
    for (const workspace of deps.workspaces()) for (const pane of workspace.panes) for (const tab of pane.tabs) {
      if (isAutomaticNameTarget(tab) && tab.displayNameSource === "auto" && tab.displayName !== undefined) deps.setDisplayName(workspace.id, pane.id, tab.id, undefined);
    }
  };
  const schedule = () => {
    epoch++; dirty = true;
    if (timer !== undefined) deps.clearTimeout(timer);
    timer = undefined;
    if (!started) return;
    // Switching the setting off takes the automatic names away, so each pane shows its own
    // label again instead of a name that no longer follows its material.
    const paneEnabled = deps.enabled();
    const clearNames = !paneEnabled && previousPaneEnabled !== false;
    previousPaneEnabled = paneEnabled;
    // Clear on startup/transition only. An explicit one-time recovery remains
    // visible while automatic updates are off; layout notifications do not undo it.
    if (clearNames) clearAutomaticNames();
    if (!active()) { dirty = false; return; }
    timer = deps.setTimeout(() => { timer = undefined; void execute(); }, AUTO_PANE_NAMING_DEBOUNCE_MS);
  };
  async function execute() {
    if (!started || !active() || running) return;
    running = true; dirty = false;
    const token = epoch;
    try {
      const peers = deps.workspaceEnabled?.() ? deps.peerNames?.() : undefined;
      const scan = await deps.scan();
      const reserved = peers && await peers;
      if (!started || !active() || token !== epoch) return;
      const identities = deps.identify(scan);
      deps.afterIdentify?.(scan, reserved);
      const scanned = new Map(scan.tabs.map(t => [t.id, t]));
      for (const workspace of deps.workspaces().filter(w => w.status !== "stopped")) for (const pane of workspace.panes) for (const tab of pane.tabs) {
        const evidence = scanned.get(tab.id); const identity = identities.tabs.get(tab.id);
        if (!deps.enabled() || !evidence || !identity || evidence.sessionId !== tab.sessionId || evidence.label !== (tab.label ?? "")
          || evidence.labelSource !== tab.labelSource || !isAutomaticNameTarget(tab)
          || evidence.workspaceId !== workspace.id || evidence.paneId !== pane.id || deps.namedElsewhere?.(tab)) continue;
        // A placeholder given to the shell before such a CLI started would stay for good:
        // the live overlay has no kind for it, so the binding below never matches again.
        const recordless = isRecordlessAgentKind(evidence.agentKind);
        if (recordless && tab.displayNameSource === "auto" && tab.displayName?.startsWith(UNKNOWN_AUTO_NAME)) {
          deps.setDisplayName(workspace.id, pane.id, tab.id, undefined);
          continue;
        }
        if ((deps.bindingMatches && !deps.bindingMatches(evidence, tab, pane))
          || ((scan as Partial<AutoNameScan>).naming && !namingScanStillCurrent(scan as AutoNameScan, evidence))
          || (recordless && identity.displayName?.startsWith(UNKNOWN_AUTO_NAME))) continue;
        // No material means leave the visible name unchanged.
        if (identity.displayName !== null && tab.displayName !== identity.displayName)
          deps.setDisplayName(workspace.id, pane.id, tab.id, identity.displayName);
      }
    } catch (error) { console.warn("[auto-pane-naming] Evidence unavailable", error); }
    finally {
      running = false;
      if (dirty && started && active()) schedule();
      else if (started && active() && timer === undefined) {
        const wait = deps.nextCheckMs?.();
        if (wait !== undefined) timer = deps.setTimeout(() => { timer = undefined; void execute(); }, Math.max(350, wait));
      }
    }
  }
  // The store listeners run inside whatever changed the store. A naming fault is logged here
  // instead of reaching that change and stopping it half-way (v0.80.1-v0.80.2).
  const scheduleFromListener = () => {
    try { schedule(); } catch (error) { console.error("[mycmux] auto pane naming listener threw; the change that woke it still went through", error); }
  };
  function start() {
    if (started) return; started = true; previousPaneEnabled = undefined; unsubscribe = deps.subscribe(scheduleFromListener);
    interval = deps.setInterval(() => { void execute(); }, AUTO_PANE_NAMING_INTERVAL_MS);
    schedule();
  }
  return { start, stop: () => {
    started = false; epoch++; unsubscribe?.(); unsubscribe = undefined;
    if (timer !== undefined) deps.clearTimeout(timer);
    if (interval !== undefined) deps.clearInterval(interval);
    timer = undefined; interval = undefined;
  }, runNow: async () => { start(); await execute(); }, get running() { return running; } };
}
// Each window owns its layout. Only the AI runner needs the shared role.
let scheduler: AutoPaneNamingScheduler | undefined;
export function startAutoPaneNaming() {
  scheduler ??= createAutoPaneNamingScheduler();
  scheduler.start();
}
export function stopAutoPaneNaming() {
  scheduler?.stop();
  scheduler = undefined;
}
