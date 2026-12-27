import { normalizeSavedClaudeLaunches, type SavedClaudeLaunch } from "../lib/claudeLaunchProfile";
import { create } from "zustand";
import { normalizePresendProvider, type PresendReadingProvider } from "../lib/presendReading";
import { normalizeAgentTabContent, type AgentTabContent } from "./agentTabViewStore";
import { applyAutomaticStoreUpdate, settingsWriterAction, syncedPersist, updateSyncedPersistedField } from "./syncedPersist";
import { warnUnreadableSettings } from "./unreadableSettingsNotice";
import {
  migratePersistedSettings,
  resolveDefaultTerminalRenderer,
  SETTINGS_STORE_VERSION,
  type TerminalRenderer,
} from "./settingsMigration";
import { useAiSettingsStore } from "./aiSettingsStore";
import { initializeAgentServiceVisibility, normalizeAgentServiceVisibility, type AgentServiceDetection } from "../lib/agentServiceVisibility";
import { isMainWindow } from "../lib/windowContext";
import type { DshRunRef } from "../lib/agentAdapterApi";
import { DEFAULT_CONVERSATION_HISTORY_MODE, normalizeConversationHistoryMode, type ConversationHistoryMode } from "../lib/conversationHistory";
import {
  DEFAULT_DORMANCY_PRESSURE_SETTINGS, normalizeDormancyPressureSettings,
  type DormancyPressureMode, type DormancyPressureSettings,
} from "../lib/agentDormancy";

export interface LegacyAiFeatureSettings {
  autoPaneNamingEnabled?: boolean;
  replyDraftSuggestionsEnabled?: boolean;
}

export type PaneFocusMode = "click" | "hover";

export function normalizePaneFocusMode(value: unknown): PaneFocusMode {
  return value === "hover" ? "hover" : "click";
}

export function parseLegacyAiFeatureSettings(raw: string | null): LegacyAiFeatureSettings {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { state?: unknown };
    if (parsed.state === null || typeof parsed.state !== "object" || Array.isArray(parsed.state)) {
      return {};
    }
    const state = parsed.state as Record<string, unknown>;
    if (state.aiFeatureSettingsDataJsonMigrationComplete === true) return {};
    const legacy: LegacyAiFeatureSettings = {};
    if (
      Object.prototype.hasOwnProperty.call(state, "autoPaneNamingEnabled")
      && typeof state.autoPaneNamingEnabled === "boolean"
    ) {
      legacy.autoPaneNamingEnabled = state.autoPaneNamingEnabled;
    }
    if (
      Object.prototype.hasOwnProperty.call(state, "replyDraftSuggestionsEnabled")
      && typeof state.replyDraftSuggestionsEnabled === "boolean"
    ) {
      legacy.replyDraftSuggestionsEnabled = state.replyDraftSuggestionsEnabled;
    }
    return legacy;
  } catch {
    return {};
  }
}

export function readLegacyAiFeatureSettings(): LegacyAiFeatureSettings {
  if (typeof localStorage === "undefined") return {};
  try {
    return parseLegacyAiFeatureSettings(localStorage.getItem("mycmux-settings"));
  } catch {
    return {};
  }
}

interface SettingsState {
  notificationsEnabled: boolean;
  notificationSoundEnabled: boolean;
  toastAiActivityEnabled: boolean;
  toastUserActionEnabled: boolean;
  toastSystemEnabled: boolean;
  terminalRenderer: TerminalRenderer;
  colorAdaptCommands: string[];
  // CRSM Palette per-kind visibility (Ctrl+P session list).
  // When false the corresponding kind disappears from both the palette
  // list and the filter chips. Defaults true so existing users see no
  // change after upgrade.
  crsmShowClaude: boolean;
  crsmShowCodex: boolean;
  crsmShowClaudeCodex: boolean;
  hideSessionsWithoutUserMessages: boolean;
  // Pane tab bar "Split down" (add a row) button. Defaults false —
  // column splits are the common flow and the row-split button was
  // mostly a misclick target.
  showSplitDownButton: boolean;
  // Pane tab bar "Split right" (add a column) button. Defaults true —
  // column splits are the primary flow, but the button is toggleable
  // for symmetry with the split-down button.
  showSplitRightButton: boolean;
  /** Windows pane tear-out experiment; opt-in and effective without restart. */
  nativePaneTearoutEnabled: boolean;
  /** macOS stays on the legacy route until explicitly enabled on a test Mac. */
  macNativePaneTearoutEnabled: boolean;
  /**
   * Launcher rows the operator has switched off. Values are catalog targets
   * ("claude", "web-gemini") and the section keys "dev" / "anken" / "resume".
   * Hiding only, never removing: a built-in comes back by unchecking it, and
   * an id that no longer exists is ignored rather than breaking the list.
   */
  launcherHiddenIds: string[];
  savedClaudeLaunches: SavedClaudeLaunch[];
  addSavedClaudeLaunch: (entry: SavedClaudeLaunch) => Promise<boolean>;
  removeSavedClaudeLaunch: (name: string) => Promise<boolean>;
  agentServiceVisibility: Record<string, boolean>;
  /** Diagram-flight animation shown before a grouping layout commit. */
  groupingApplyAnimationEnabled: boolean;
  /** Tabs side by side and rows in 「種類ごと」, by monitor width and scale. */
  groupingCapacityByDisplay: Record<string, { count: number; rows: 1 | 2 }>;
  setGroupingCapacity: (display: string, choice: { count: number; rows: 1 | 2 }) => void;
  /**
   * The sidebar's last-lines peek under each workspace ("Live Tail"). Off by
   * default (owner's decision 2026-12-09): it reads every visible tab's screen
   * on a timer. While off the sidebar does not read any screen.
   */
  sidebarLiveTailEnabled: boolean;
  /** Opt-in compatibility path: close sweep suggestions without human review. */
  autoSweepCloseWithoutConfirmation: boolean;
  dormancyPressureSettings: DormancyPressureSettings;
  dormancyPressureMode: DormancyPressureMode | null;
  dormancyAllowUnreadCompletion: boolean;
  dispatchWatchdogEnabled: boolean;
  dispatchWatchdogIntervalMinutes: number;
  dispatchStallMinutes: number;
  dispatchWatchdogNotify: boolean;
  paneComposerEnabled: boolean;
  presendReadingEnabled: boolean;
  presendReadingProvider: PresendReadingProvider;
  paneFocusMode: PaneFocusMode;
  /** Persisted magnifier routing preference; retain the original storage key. */
  showTerminalHistoryButton: boolean;
  conversationHistoryMode: ConversationHistoryMode;
  agentTabContent: AgentTabContent;
  /** Content-free terminal progress logging; no polling or writes by default. */
  terminalProgressDiagnosticsEnabled: boolean;
  /** Deliberately off until an operator explicitly enables declared-tab launch. */
  declaredLaunchEnabled: boolean;
  /** Independent Codex stdio trial; never changes the ordinary launcher. */
  codexAppServerExperimentEnabled: boolean;
  /** Independent ACP trial: paths and conversation references only. */
  dshAcpExperimentEnabled: boolean;
  dshAcpExecutablePath: string;
  dshAcpHomePath: string;
  dshAcpSavedRun: DshRunRef | null;
  /** AI-generated next-action drafts are opt-in; machine suggestions stay available. */
  replyDraftSuggestionsEnabled: boolean;
  /** Rules update only automatically owned display names; user names remain protected. */
  autoPaneNamingEnabled: boolean;
  autoWorkspaceNamingEnabled: boolean;
  /** Provenance marker: compatibility booleans below are no longer legacy input. */
  aiFeatureSettingsDataJsonMigrationComplete: boolean;
  appearanceAdvancedOpen: boolean;
  hydrateAiFeatureSettings: (state: Pick<SettingsState, "autoPaneNamingEnabled" | "replyDraftSuggestionsEnabled">
    & Partial<Pick<SettingsState, "aiFeatureSettingsDataJsonMigrationComplete" | "autoWorkspaceNamingEnabled">>) => void;
  setNotificationsEnabled: (v: boolean) => void;
  setNotificationSoundEnabled: (v: boolean) => void;
  setToastAiActivityEnabled: (v: boolean) => void;
  setToastUserActionEnabled: (v: boolean) => void;
  setToastSystemEnabled: (v: boolean) => void;
  setTerminalRenderer: (v: TerminalRenderer) => void;
  setColorAdaptCommands: (v: string[]) => void;
  setCrsmShowClaude: (v: boolean) => void;
  setCrsmShowCodex: (v: boolean) => void;
  setCrsmShowClaudeCodex: (v: boolean) => void;
  setHideSessionsWithoutUserMessages: (v: boolean) => void;
  setShowSplitDownButton: (v: boolean) => void;
  setShowSplitRightButton: (v: boolean) => void;
  setNativePaneTearoutEnabled: (v: boolean) => void;
  setLauncherHiddenIds: (v: string[]) => void;
  setLauncherItemHidden: (id: string, hidden: boolean) => void;
  setAgentServiceVisible: (target: string, visible: boolean) => void;
  initializeDetectedAgentServices: (detection: AgentServiceDetection) => void;
  setGroupingApplyAnimationEnabled: (v: boolean) => void;
  setSidebarLiveTailEnabled: (v: boolean) => void;
  setAutoSweepCloseWithoutConfirmation: (v: boolean) => void;
  setDormancyPressureSettings: (v: Partial<DormancyPressureSettings>) => void;
  setDormancyPressureMode: (mode: DormancyPressureMode) => void;
  setDormancyAllowUnreadCompletion: (v: boolean) => void;
  setDispatchWatchdogEnabled: (v: boolean) => void;
  setDispatchWatchdogIntervalMinutes: (v: number) => void;
  setDispatchStallMinutes: (v: number) => void;
  setDispatchWatchdogNotify: (v: boolean) => void;
  setDispatchWatchdogNotifyEnabled: (v: boolean) => void;
  setPaneComposerEnabled: (v: boolean) => void;
  setPresendReadingEnabled: (v: boolean) => void;
  setPresendReadingProvider: (v: PresendReadingProvider) => void;
  setPaneFocusMode: (v: PaneFocusMode) => void;
  setShowTerminalHistoryButton: (v: boolean) => void;
  setConversationHistoryMode: (v: ConversationHistoryMode) => void;
  setAgentTabContent: (v: AgentTabContent) => void;
  setTerminalProgressDiagnosticsEnabled: (v: boolean) => void;
  setDeclaredLaunchEnabled: (v: boolean) => void;
  setCodexAppServerExperimentEnabled: (v: boolean) => void;
  setDshAcpExperimentEnabled: (v: boolean) => void;
  setDshAcpExecutablePath: (v: string) => void;
  setDshAcpHomePath: (v: string) => void;
  setDshAcpSavedRun: (v: DshRunRef | null) => void;
  setReplyDraftSuggestionsEnabled: (v: boolean) => void;
  setAutoPaneNamingEnabled: (v: boolean) => void;
  setAutoWorkspaceNamingEnabled: (v: boolean) => void;
  setAppearanceAdvancedOpen: (v: boolean) => void;
}

export const useSettingsStore = create<SettingsState>()(
  syncedPersist(
    (set, _get, api) => ({
      notificationsEnabled: true,
      notificationSoundEnabled: true,
      // Off by default: the auto-naming and auto-sweep runs announce results
      // that are already visible on screen, and the owner asked for the quiet
      // default (2026-08-28). The setting stays, so it can be turned back on.
      toastAiActivityEnabled: false,
      toastUserActionEnabled: true,
      toastSystemEnabled: true,
      terminalRenderer: resolveDefaultTerminalRenderer(),
      colorAdaptCommands: ["agy"],
      crsmShowClaude: true,
      crsmShowCodex: true,
      crsmShowClaudeCodex: true,
      hideSessionsWithoutUserMessages: true,
      showSplitDownButton: false,
      showSplitRightButton: true,
      // On by default since 0.81.0 (owner's decision 2026-10-02). Windows only;
      // the settings switch stays as the way back to the previous drag.
      nativePaneTearoutEnabled: true,
      // The Mac's own switch: on by default since 0.83.0 (owner's decision
      // 2026-10-04). Mac installs saved before settings version 7 are switched
      // on once by the migration (settingsMigration.ts).
      macNativePaneTearoutEnabled: true,
      launcherHiddenIds: [],
      savedClaudeLaunches: [],
      addSavedClaudeLaunch: settingsWriterAction(api, "addSavedClaudeLaunch", (entry: SavedClaudeLaunch, confirmed) => {
        let added = false;
        updateSyncedPersistedField(api, "savedClaudeLaunches", (stored) => {
          const entries = normalizeSavedClaudeLaunches(stored ?? _get().savedClaudeLaunches);
          if (entries.some(({ name }) => name === entry.name)) return null;
          added = true;
          return [...entries, entry];
        }, { item: entry.name, confirmed });
        return added;
      }),
      removeSavedClaudeLaunch: settingsWriterAction(api, "removeSavedClaudeLaunch", (name: string, confirmed) => {
        updateSyncedPersistedField(api, "savedClaudeLaunches",
          (stored) => normalizeSavedClaudeLaunches(stored ?? _get().savedClaudeLaunches).filter((entry) => entry.name !== name),
          { item: name, confirmed });
        return true;
      }),
      agentServiceVisibility: {},
      groupingApplyAnimationEnabled: true,
      groupingCapacityByDisplay: {},
      sidebarLiveTailEnabled: false,
      autoSweepCloseWithoutConfirmation: false,
      dormancyPressureSettings: { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS },
      dormancyPressureMode: null,
      dormancyAllowUnreadCompletion: true,
      dispatchWatchdogEnabled: true,
      dispatchWatchdogIntervalMinutes: 10,
      dispatchStallMinutes: 45,
      dispatchWatchdogNotify: true,
      paneComposerEnabled: true,
      presendReadingEnabled: false,
      presendReadingProvider: "claude",
      paneFocusMode: "click",
      showTerminalHistoryButton: true,
      conversationHistoryMode: DEFAULT_CONVERSATION_HISTORY_MODE,
      agentTabContent: "terminal",
      terminalProgressDiagnosticsEnabled: false,
      declaredLaunchEnabled: false,
      codexAppServerExperimentEnabled: false,
      dshAcpExperimentEnabled: false,
      dshAcpExecutablePath: "",
      dshAcpHomePath: "",
      dshAcpSavedRun: null,
      replyDraftSuggestionsEnabled: false,
      autoPaneNamingEnabled: true,
      autoWorkspaceNamingEnabled: true,
      aiFeatureSettingsDataJsonMigrationComplete: false,
      appearanceAdvancedOpen: false,
      hydrateAiFeatureSettings: (state) => applyAutomaticStoreUpdate(api, state),
      setNotificationsEnabled: (v) => set({ notificationsEnabled: v }),
      setNotificationSoundEnabled: (v) => set({ notificationSoundEnabled: v }),
      setToastAiActivityEnabled: (v) => set({ toastAiActivityEnabled: v }),
      setToastUserActionEnabled: (v) => set({ toastUserActionEnabled: v }),
      setToastSystemEnabled: (v) => set({ toastSystemEnabled: v }),
      setTerminalRenderer: (v) => set({ terminalRenderer: v }),
      setColorAdaptCommands: (v) => set({ colorAdaptCommands: v }),
      setCrsmShowClaude: (v) => set({ crsmShowClaude: v }),
      setCrsmShowCodex: (v) => set({ crsmShowCodex: v }),
      setCrsmShowClaudeCodex: (v) => set({ crsmShowClaudeCodex: v }),
      setHideSessionsWithoutUserMessages: (v) => set({ hideSessionsWithoutUserMessages: v }),
      setShowSplitDownButton: (v) => set({ showSplitDownButton: v }),
      setShowSplitRightButton: (v) => set({ showSplitRightButton: v }),
      setNativePaneTearoutEnabled: (v) => set({ nativePaneTearoutEnabled: v,
        ...(typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform) ? { macNativePaneTearoutEnabled: v } : {}) }),
      setLauncherHiddenIds: (v) => {
        const prev = new Set(_get().launcherHiddenIds);
        const next = new Set(v);
        const added = v.filter((id) => !prev.has(id));
        const removed = new Set([...prev].filter((id) => !next.has(id)));
        updateSyncedPersistedField(api, "launcherHiddenIds", (stored) => {
          if (!Array.isArray(stored)) {
            return added.length === 0 && removed.size === 0 && v.length === 0 ? null : [...v];
          }
          if (added.length === 0 && removed.size === 0) return null;
          const current = stored.filter((entry): entry is string => typeof entry === "string");
          const kept = current.filter((id) => !removed.has(id));
          const existing = new Set(kept);
          for (const id of added) {
            if (!existing.has(id)) {
              kept.push(id);
              existing.add(id);
            }
          }
          return kept;
        });
      },
      setLauncherItemHidden: (id, hidden) => {
        updateSyncedPersistedField(api, "launcherHiddenIds", (stored) => {
          const base = Array.isArray(stored)
            ? stored.filter((entry): entry is string => typeof entry === "string")
            : _get().launcherHiddenIds;
          const next = new Set(base);
          if (hidden) next.add(id);
          else next.delete(id);
          return [...next];
        });
      },
      setAgentServiceVisible: (target, visible) => updateSyncedPersistedField(api, "agentServiceVisibility",
        (stored) => ({ ...normalizeAgentServiceVisibility(stored), [target]: visible })),
      initializeDetectedAgentServices: (detection) => {
        if (!isMainWindow() || detection.status !== "success") return;
        updateSyncedPersistedField(api, "agentServiceVisibility",
          (stored) => initializeAgentServiceVisibility(normalizeAgentServiceVisibility(stored), detection, true));
      },
      setGroupingApplyAnimationEnabled: (v) => set({ groupingApplyAnimationEnabled: v }),
      // The latest 20 monitors are kept.
      setGroupingCapacity: (display, choice) => updateSyncedPersistedField(api, "groupingCapacityByDisplay",
        (stored) => Object.fromEntries([
          ...Object.entries((stored ?? {}) as SettingsState["groupingCapacityByDisplay"]).filter(([key]) => key !== display),
          [display, choice],
        ].slice(-20)), { item: display }),
      setSidebarLiveTailEnabled: (v) => set({ sidebarLiveTailEnabled: v === true }),
      setAutoSweepCloseWithoutConfirmation: (v) => set({ autoSweepCloseWithoutConfirmation: v }),
      setDormancyPressureSettings: (v) => set((state) => ({
        dormancyPressureSettings: normalizeDormancyPressureSettings({ ...state.dormancyPressureSettings, ...v }),
        ...(v.enabled !== undefined && v.enabled !== state.dormancyPressureSettings.enabled ? { dormancyPressureMode: null } : {}),
      })),
      // Keep the old switch in sync for builds that only know about notifications.
      setDormancyPressureMode: (mode) => set((state) => ({
        dormancyPressureMode: mode,
        dormancyPressureSettings: { ...state.dormancyPressureSettings, enabled: mode !== "off" },
      })),
      setDormancyAllowUnreadCompletion: (v) => set({ dormancyAllowUnreadCompletion: v }),
      setDispatchWatchdogEnabled: (v) => set({ dispatchWatchdogEnabled: v }),
      setDispatchWatchdogIntervalMinutes: (v) => set({ dispatchWatchdogIntervalMinutes: v }),
      setDispatchStallMinutes: (v) => set({ dispatchStallMinutes: v }),
      setDispatchWatchdogNotify: (v) => set({ dispatchWatchdogNotify: v }),
      // Subscribers start a scan immediately, so publish the three switches together.
      setDispatchWatchdogNotifyEnabled: (v) => set({
        dispatchWatchdogEnabled: v,
        dispatchWatchdogNotify: v,
        ...(v ? { notificationsEnabled: true } : {}),
      }),
      setPaneComposerEnabled: (v) => set({ paneComposerEnabled: v }),
      setPresendReadingEnabled: (v) => set({ presendReadingEnabled: v === true }),
      setPresendReadingProvider: (v) => set({ presendReadingProvider: normalizePresendProvider(v) }),
      setPaneFocusMode: (v) => set({ paneFocusMode: normalizePaneFocusMode(v) }),
      setShowTerminalHistoryButton: (v) => set({ showTerminalHistoryButton: v }),
      setConversationHistoryMode: (v) => set({ conversationHistoryMode: normalizeConversationHistoryMode(v) }),
      setAgentTabContent: (v) => set({ agentTabContent: normalizeAgentTabContent(v) }),
      setTerminalProgressDiagnosticsEnabled: (v) => set({ terminalProgressDiagnosticsEnabled: v }),
      setDeclaredLaunchEnabled: (v) => set({ declaredLaunchEnabled: v }),
      setCodexAppServerExperimentEnabled: (v) => set({ codexAppServerExperimentEnabled: v }),
      setDshAcpExperimentEnabled: (v) => set({ dshAcpExperimentEnabled: v }),
      setDshAcpExecutablePath: (v) => set({ dshAcpExecutablePath: v }),
      setDshAcpHomePath: (v) => set({ dshAcpHomePath: v }),
      setDshAcpSavedRun: (v) => set({ dshAcpSavedRun: v ? {
        runId: v.runId, generation: v.generation, convId: v.convId, cwd: v.cwd,
      } : null }),
      setReplyDraftSuggestionsEnabled: (v) => {
        useAiSettingsStore.getState().setPersistedReplyDraftSuggestionsEnabled(v);
        set({ replyDraftSuggestionsEnabled: v });
      },
      setAutoWorkspaceNamingEnabled: (v) => {
        useAiSettingsStore.getState().setPersistedAutoWorkspaceNamingEnabled(v);
        set({ autoWorkspaceNamingEnabled: v });
      },
      setAutoPaneNamingEnabled: (v) => {
        useAiSettingsStore.getState().setPersistedAutoPaneNamingEnabled(v);
        set({ autoPaneNamingEnabled: v });
      },
      setAppearanceAdvancedOpen: (v) => set({ appearanceAdvancedOpen: v }),
    }),
    {
      name: "mycmux-settings",
      onUnreadableSaved: warnUnreadableSettings,
      version: SETTINGS_STORE_VERSION,
      merge: (persisted, current) => {
        const merged = { ...current, ...(persisted as Partial<SettingsState> | undefined) };
        merged.conversationHistoryMode = normalizeConversationHistoryMode((persisted as Partial<SettingsState> | undefined)?.conversationHistoryMode);
        const savedAgentTabContent = (persisted as Partial<SettingsState> | undefined)?.agentTabContent;
        merged.agentTabContent = savedAgentTabContent === undefined ? "terminal" : normalizeAgentTabContent(savedAgentTabContent);
        merged.presendReadingEnabled = merged.presendReadingEnabled === true;
        // Opt-in: anything but an explicit true (unset, damaged) reads as off.
        merged.sidebarLiveTailEnabled = merged.sidebarLiveTailEnabled === true;
        merged.presendReadingProvider = normalizePresendProvider(merged.presendReadingProvider);
        merged.savedClaudeLaunches = normalizeSavedClaudeLaunches(merged.savedClaudeLaunches);
        merged.agentServiceVisibility = normalizeAgentServiceVisibility(merged.agentServiceVisibility);
        merged.paneFocusMode = normalizePaneFocusMode((persisted as Partial<SettingsState> | undefined)?.paneFocusMode);
        const mode = (persisted as Partial<SettingsState> | undefined)?.dormancyPressureMode;
        merged.dormancyPressureMode = mode === "off" || mode === "notify" || mode === "auto" ? mode : null;
        merged.dormancyPressureSettings = normalizeDormancyPressureSettings(merged.dormancyPressureSettings ?? {});
        if (merged.dormancyPressureMode !== null) merged.dormancyPressureSettings.enabled = merged.dormancyPressureMode !== "off";
        // Older Mac installs carry the Windows-default true field. It is not
        // consent to the Mac experiment; only the new explicit marker is.
        if (typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform)) {
          merged.nativePaneTearoutEnabled = merged.macNativePaneTearoutEnabled === true;
        }
        return merged;
      },
      migrate: (persistedState, persistedVersion) => (
        migratePersistedSettings(persistedState, persistedVersion) as SettingsState
      ),
    },
  ),
);

export function markAiFeatureSettingsDataJsonMigrationComplete(): void {
  applyAutomaticStoreUpdate(useSettingsStore, { aiFeatureSettingsDataJsonMigrationComplete: true });
}
