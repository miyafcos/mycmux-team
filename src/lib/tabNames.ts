// Puts the names of tabs on this window's tabs: the AI name kept for the
// conversation, or the name an agent gave when it passes the rules. Every window
// runs this; only the window with the role asks the AI (autoNameAiRunner.ts).
import { emit, listen } from "@tauri-apps/api/event";
import { useAiSettingsStore, type PersistedAiSettings } from "../stores/aiSettingsStore";
import { usePaneMetadataStore, type PaneMetadata, type PaneVolatileMetadata } from "../stores/paneMetadataStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useWorkspaceLayoutStore } from "../stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { PaneTab } from "../types";
import { normalizeDisplayAgentKind, resolveDisplayAgentKind } from "./agentDisplayKind";
import { nameProblems, tidyName } from "./autoNameAi";
import { canShowName } from "./autoNameAiSchedule";
import { isAutomaticNameTarget } from "./autoNameOwnership";
import { loadTabNames, saveTabNames, type StoredTabName, type TabNameChange } from "./ipc";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { resolveTabMark } from "./tabMark";
import { namingKey, tabNameIdentity, type KeyTab } from "./tabNameIdentity";
import { storedLabel, useTabNameStore, type NamePress } from "./tabNameStore";
export { namingKey, namingObservation, tabNameIdentity } from "./tabNameIdentity";

export const PRESS_EVENT = "mycmux://tab-name-press";
export const PRESS_RESULT_EVENT = "mycmux://tab-name-press-result";
export const REDO_EVENT = "mycmux://tab-name-redo";
export const UNDO_REDO_EVENT = "mycmux://tab-name-redo-undo";
export const COMMAND_NAME_EVENT = "mycmux://tab-name-command";
const APPLY_WAIT_MS = 100, HELD_WAIT_MS = 500;

const namingEnabled = (ai: PersistedAiSettings) => ai.aiEnabled && ai.tabNamingAiEnabled !== false;

export function aiTabNamingOn(): boolean {
  return namingEnabled(useAiSettingsStore.getState());
}

/** Menus and project suffixes must also follow changes while already on screen. */
export function useAiNamingOn(): boolean {
  const ai = useAiSettingsStore(namingEnabled);
  const auto = useSettingsStore(state => state.autoPaneNamingEnabled);
  return ai && auto;
}

/** The same, and the switch for automatic names over them. */
export function aiNamingOn(): boolean {
  return useSettingsStore.getState().autoPaneNamingEnabled && aiTabNamingOn();
}

export function onNamingSwitch(listener: () => void) {
  return useAiSettingsStore.subscribe((state, previous) => {
    if (state.aiEnabled !== previous.aiEnabled || state.tabNamingAiEnabled !== previous.tabNamingAiEnabled) listener();
  });
}

export function tabNameKey(tab: KeyTab, metadata?: PaneMetadata): string {
  const store = usePaneMetadataStore.getState();
  return namingKey(tabNameIdentity(tab, metadata ?? store.metadata[tab.sessionId ?? ""], store.volatileMetadata[tab.sessionId ?? ""]));
}

/** A name an agent gave (`rename`, `--title`) that passes the rules, used as written. */
export function commandName(tab: { label?: string; labelSource?: PaneTab["labelSource"] }): string | undefined {
  const label = tab.labelSource === "ai" || tab.labelSource === "launch" ? tab.label?.trim() : undefined;
  if (!label) return undefined;
  const name = tidyName(label);
  return nameProblems(name, "", `${label}\n${name}`).length ? undefined : name;
}

const NAMED_KINDS = new Set(["claude", "claude-codex", "codex", "grok", "agy"]);

/** The CLI whose conversations get AI names, or undefined. */
export function namingKind(agentKind: string | null | undefined, commandArgv?: readonly string[],
  launchEnv?: Record<string, string> | null): string | undefined {
  const found = resolveDisplayAgentKind(agentKind, commandArgv, launchEnv?.MYCMUX_LAUNCH_TARGET)
    ?? normalizeDisplayAgentKind(resolveTabMark({
      type: "terminal", launchEnv: launchEnv ?? undefined, agentKind: agentKind as PaneTab["agentKind"],
    })?.kind);
  const kind = found === "antigravity" ? "agy" : found;
  return kind && NAMED_KINDS.has(kind) ? kind : undefined;
}

/** A terminal tab that holds a conversation, running or asleep. */
export function isConversationTab(tab: PaneTab, metadata?: Pick<PaneMetadata, "agentKind">,
  volatile?: PaneVolatileMetadata): boolean {
  return (!tab.type || tab.type === "terminal") && !tab.lifecycle
    && !!namingKind(tabNameIdentity(tab, metadata, volatile).kind);
}

/** Whether 「名前を付け直す」 can put a new name on this tab. A person's name stays theirs. */
export function canRenameByAi(tab: PaneTab, enabled = aiNamingOn()): boolean {
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  return enabled && isAutomaticNameTarget(tab)
    && isConversationTab(tab, metadata[tab.sessionId], volatileMetadata[tab.sessionId]);
}

/** What resting the mouse on a tab adds: the name before this one and the name it was started with. */
export function tabNameHint(tab: PaneTab, shown: string): string[] {
  const key = tabNameKey(tab, usePaneMetadataStore.getState().metadata[tab.sessionId]);
  const previous = isAutomaticNameTarget(tab) ? useTabNameStore.getState().names[key]?.previous : "";
  const launched = (tab.launchLabel ?? (tab.labelSource === "launch" ? tab.label : undefined))?.trim();
  return [
    ...(previous && previous !== shown ? [`前の名前: ${previous}`] : []),
    ...(launched && launched !== shown ? [`起動時の名前: ${launched}`] : []),
  ];
}

let loading: Promise<void> | undefined;
let loaded = false;

/** The name that replaces the rule-made one on this tab, if there is one. */
export function shownTabName(tab: PaneTab): string | undefined {
  if (!useSettingsStore.getState().autoPaneNamingEnabled) return undefined;
  if (aiTabNamingOn()) {
    const kept = storedLabel(useTabNameStore.getState().names[tabNameKey(tab)]);
    if (kept) return kept;
    // The rule-based scan can finish before the saved conversation names arrive.
    if (loading && !loaded && tab.displayNameSource === "auto" && tab.displayName
      && (tab.agentSessionId || tab.claudeSessionId)) return tab.displayName;
  }
  return commandName(tab);
}

function mergeTabNames(entries: Record<string, StoredTabName>) {
  useTabNameStore.setState(state => {
    const newer = Object.entries(entries).filter(([id, row]) => !state.names[id]
      || (row.revision ?? 0) >= (state.names[id].revision ?? 0));
    return newer.length ? { names: { ...state.names, ...Object.fromEntries(newer) } } : state;
  });
}

/** Publish only what the locked store actually committed, including edits from peers. */
export async function keepTabNames(changes: Record<string, TabNameChange>): Promise<void> {
  if (Object.keys(changes).length) mergeTabNames(await saveTabNames(changes));
}

/** An agent's rename replaces the AI name as well, when it can be used as written. */
export function keepCommandName(tab: PaneTab): void {
  const name = commandName(tab);
  if (!name) return;
  const key = tabNameKey(tab, usePaneMetadataStore.getState().metadata[tab.sessionId]);
  void emit(COMMAND_NAME_EVENT, { key }).catch(() => undefined);
  void keepTabNames({ [key]: { name, number: 0, namedAt: Date.now(), reviewAt: 0 } })
    .catch(() => console.warn("[mycmux] could not keep a tab name"));
}

/** Reads the kept names once and follows every later change. */
export function loadKeptTabNames(): Promise<void> {
  loading ??= (async () => {
    await listen<Record<string, StoredTabName>>("tab-names-changed", ({ payload }) => mergeTabNames(payload));
    mergeTabNames(await loadTabNames());
    loaded = true;
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/** 「名前を付け直す」 on a tab of any window. */
export async function requestTabRename(tabId: string): Promise<void> {
  useTabNameStore.setState(state => ({ presses: { ...state.presses, [tabId]: { state: "waiting", reason: "" } } }));
  const tab = useWorkspaceListStore.getState().workspaces.flatMap(w => w.panes.flatMap(p => p.tabs)).find(t => t.id === tabId);
  const shown = tab && getTabDisplayLabel(tab);
  try {
    await emit(PRESS_EVENT, { tabId, shown });
  } catch {
    useTabNameStore.setState(state => ({
      presses: { ...state.presses, [tabId]: { state: "failed", reason: "もう一度押してください" } },
    }));
  }
}

/** The settings button: every tab, or these, except those a person named. */
export async function requestRedoNames(tabIds?: string[], requestId?: string): Promise<void> {
  await emit(REDO_EVENT, { tabIds, requestId });
}

export async function undoRedoNames(requestId: string): Promise<void> {
  await emit(UNDO_REDO_EVENT, { requestId });
}

// Names on screen do not change under the user's hands.
let composing = false, keyAt = -Infinity, listMouseAt = -Infinity;
const renaming = () => document.activeElement instanceof HTMLInputElement && !!document.activeElement
  .closest("[data-dnd-workspace-sidebar], [data-pane-tab-strip], [aria-label='タブの名前を変更']");
export const namesHeld = (now = Date.now()): boolean =>
  !canShowName({ composing, sinceKey: (now - keyAt) / 1000, renaming: renaming(), sinceListMouse: (now - listMouseAt) / 1000 });

function watchHands(): () => void {
  const options = { capture: true, passive: true } as const;
  const key = () => { keyAt = Date.now(); };
  const start = () => { composing = true; };
  const end = () => { composing = false; keyAt = Date.now(); };
  const mouse = (event: Event) => {
    if (event.target instanceof Element && event.target.closest("[data-dnd-workspace-sidebar]")) listMouseAt = Date.now();
  };
  const heard = [["keydown", key], ["compositionstart", start], ["compositionend", end], ["mousemove", mouse]] as const;
  for (const [name, listener] of heard) window.addEventListener(name, listener, options);
  return () => {
    for (const [name, listener] of heard) window.removeEventListener(name, listener, options);
    composing = false; keyAt = listMouseAt = -Infinity;
  };
}

// Each window remembers which rule name its own tab actually lost to an overlay.
const applied = new Map<string, { key: string; label: string; rule?: string }>();

export function applyTabNames(): void {
  const open = new Set<string>();
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) {
        if (!isAutomaticNameTarget(tab)) continue;
        open.add(tab.id);
        const key = tabNameKey(tab);
        const name = shownTabName(tab);
        const previous = applied.get(tab.id);
        const ours = previous && tab.displayNameSource === "auto" && tab.displayName === previous.label;
        if (name) {
          if (!ours && tab.displayName === name) {
            applied.delete(tab.id);
            continue;
          }
          const rule = ours ? (previous.key === key ? previous.rule : undefined) : tab.displayName;
          applied.set(tab.id, { key, label: name, rule });
        } else {
          applied.delete(tab.id);
          if (!ours) continue;
        }
        const next = name ?? (previous?.key === key && useSettingsStore.getState().autoPaneNamingEnabled ? previous.rule : undefined);
        if (next !== tab.displayName) {
          useWorkspaceLayoutStore.getState().setTabDisplayName(workspace.id, pane.id, tab.id, next);
        }
      }
    }
  }
  for (const id of applied.keys()) if (!open.has(id)) applied.delete(id);
}

/** Runs once in every window. Returns how to stop it. */
export function startTabNames(): () => void {
  let timer: number | undefined;
  let stopped = false;
  const later = (wait = APPLY_WAIT_MS) => {
    if (stopped) return;
    timer ??= window.setTimeout(() => {
      timer = undefined;
      if (namesHeld()) later(HELD_WAIT_MS);
      else applyTabNames();
    }, wait);
  };
  const unwatch = watchHands();
  const stops = [
    useTabNameStore.subscribe((state, previous) => { if (state.names !== previous.names) later(); }),
    useWorkspaceListStore.subscribe((state, previous) => { if (state.workspaces !== previous.workspaces) later(); }),
    usePaneMetadataStore.subscribe((state, previous) => { if (state.metadata !== previous.metadata || state.volatileMetadata !== previous.volatileMetadata) later(); }),
    useSettingsStore.subscribe((state, previous) => { if (state.autoPaneNamingEnabled !== previous.autoPaneNamingEnabled) later(); }),
    onNamingSwitch(() => later()),
  ];
  const listening = listen<{ tabId: string; press: NamePress | null }>(PRESS_RESULT_EVENT, ({ payload }) => {
    useTabNameStore.setState(state => {
      const presses = { ...state.presses };
      if (payload.press) presses[payload.tabId] = payload.press;
      else delete presses[payload.tabId];
      return { presses };
    });
  }).catch(() => undefined);
  // Only a label already in the restored layout can be an overlay from the last run.
  const restored = useWorkspaceListStore.getState().workspaces;
  void loadKeptTabNames().then(() => {
    if (stopped) return;
    const { names } = useTabNameStore.getState();
    for (const workspace of restored) for (const pane of workspace.panes) for (const tab of pane.tabs) {
      if (!tab.displayName || tab.displayNameSource !== "auto" || !isAutomaticNameTarget(tab) || applied.has(tab.id)) continue;
      const key = tabNameKey(tab);
      if (storedLabel(names[key]) === tab.displayName) applied.set(tab.id, { key, label: tab.displayName });
    }
    later();
  }, error => console.warn("[mycmux] could not read the tab names:", error));
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    unwatch();
    for (const stop of stops) stop();
    void listening.then(stop => stop?.());
  };
}
