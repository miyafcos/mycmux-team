import { create } from "zustand";
import type { SettingsTabId } from "../components/settings/SettingsDialog";
import type { CliProvider } from "../lib/ipc";
import { clampSidebarWidth, SIDEBAR_DEFAULT_WIDTH } from "../lib/constants";
import { isolateSubscribers } from "../lib/isolatedStoreListeners";

/**
 * UI Store - Manages UI-only state (sidebar, keybindings, zoom)
 * Isolated from workspace/pane data to prevent unnecessary re-renders
 */
interface UiState {
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  isKeybindingsOpen: boolean;
  activePaneId: string | null;
  lastActivePaneId: string | null;
  focusRevision: number;
  zoomedPaneId: string | null;
  requestedSettingsTab: SettingsTabId | null;
  requestedSettingsTabSeq: number;
  requestedJevApiKey: boolean;
  requestedAccountProvider: CliProvider | null;
  requestedAccountProfileId: string | null;
  requestedAccountManagementId: string | null;
  requestSettingsTab: (tab: SettingsTabId, provider?: CliProvider, profileId?: string, managementRequestId?: string) => void;
  clearRequestedSettingsTab: () => void;
  workspaceSetupVisible: boolean;
  /** When it last came up (`Date.now()`). */
  workspaceSetupOpenedAt: number;
  setWorkspaceSetupVisible: (visible: boolean) => void;

  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setIsKeybindingsOpen: (open: boolean) => void;
  setActivePaneId: (id: string | null) => void;
  bumpFocusRevision: () => void;
  setZoomedPaneId: (id: string | null) => void;
}

export const useUiStore = create<UiState>((set) => ({
  sidebarCollapsed: false,
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  isKeybindingsOpen: false,
  activePaneId: null,
  lastActivePaneId: null,
  focusRevision: 0,
  zoomedPaneId: null,
  requestedSettingsTab: null,
  requestedSettingsTabSeq: 0,
  requestedJevApiKey: false,
  requestedAccountProvider: null,
  requestedAccountProfileId: null,
  requestedAccountManagementId: null,
  requestSettingsTab: (tab, provider, profileId, managementRequestId) => set((state) => ({
    requestedSettingsTab: tab,
    requestedJevApiKey: false,
    requestedSettingsTabSeq: state.requestedSettingsTabSeq + 1,
    requestedAccountProvider: provider ?? null,
    requestedAccountProfileId: profileId ?? null,
    requestedAccountManagementId: managementRequestId ?? null,
  })),
  clearRequestedSettingsTab: () => set({
    requestedSettingsTab: null, requestedAccountProvider: null, requestedAccountProfileId: null,
    requestedAccountManagementId: null,
  }),
  workspaceSetupVisible: false,
  workspaceSetupOpenedAt: 0,
  setWorkspaceSetupVisible: (visible) => set((state) => ({
    workspaceSetupVisible: visible,
    ...(visible && !state.workspaceSetupVisible ? { workspaceSetupOpenedAt: Date.now() } : {}),
  })),

  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  setSidebarWidth: (width) => set({ sidebarWidth: clampSidebarWidth(width) }),
  setIsKeybindingsOpen: (open) => set({ isKeybindingsOpen: open }),
  setActivePaneId: (id) =>
    set((state) => {
      const nextLastActivePaneId = id ?? state.lastActivePaneId;
      if (state.activePaneId === id && state.lastActivePaneId === nextLastActivePaneId) {
        return state;
      }
      return {
        activePaneId: id,
        lastActivePaneId: nextLastActivePaneId,
        focusRevision: state.focusRevision + (state.activePaneId === id ? 0 : 1),
      };
    }),
  bumpFocusRevision: () => set((state) => ({ focusRevision: state.focusRevision + 1 })),
  setZoomedPaneId: (id) => set({ zoomedPaneId: id }),
}));
// A throwing background listener must not stop the focus or zoom change that notified it half-way.
isolateSubscribers(useUiStore, "ui");
