import { useState, useEffect, useLayoutEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { useWorkspaceListStore, useUiStore } from "../../stores/workspaceStore";
import { useCliAccountStore } from "../../stores/cliAccountStore";
import { formatShortcutLabel, IS_MAC, withKey } from "../../lib/keybindings";
import { useKeybindingStore } from "../../stores/keybindingStore";
import SettingsDialog, { type SettingsTabId } from "../settings/SettingsDialog";
import { AgentDesignButton } from "../agentDesign/AgentDesignButton";
import { DashboardButton } from "../dashboard/DashboardButton";
import { AccountsButton } from "./AccountsButton";
import { UpdateButton } from "./UpdateButton";
import { FeedbackButton } from "../feedback/FeedbackButton";
import { onlineStrings } from "../online/onlineStrings";
import { titleBarStrings } from "./titleBarStrings";
import { WindowControls } from "./WindowControls";
import { resolveWorkspaceColor } from "../../lib/workspaceColors";
import { OVERLAY_EXIT_MS, useDeferredUnmount } from "../../hooks/useDeferredUnmount";
import { useAccountsPolling } from "../../hooks/useAccountsPolling";
import { useCliLoginEvents } from "../../hooks/useCliLoginEvents";
import type { AccountManagementSection } from "../../lib/tabAccounts";
import { registerAccountManagementSettings } from "../../lib/mainDashboardRequests";
import { shownName } from "../../lib/autoNameOwnership";

interface TitleBarProps {
  onNewWorkspace?: () => void;
  /** Opens the dialog that picks the layout, folder, agents and models. */
  onOpenWorkspaceSetup?: () => void;
  onAccountsPanelOpenChange?: (open: boolean) => void;
  onSettingsMountChange?: (mounted: boolean) => void;
  onOpenOnlinePanel: () => void;
  onOpenCrsmPalette?: () => void;
}

const SidebarIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
    <line x1="9" y1="3" x2="9" y2="21"></line>
  </svg>
);

const SavepointIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"></path>
  </svg>
);

const PlusIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="12" y1="5" x2="12" y2="19"></line>
    <line x1="5" y1="12" x2="19" y2="12"></line>
  </svg>
);

const CaretDownIcon = () => (
  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="6 9 12 15 18 9"></polyline>
  </svg>
);

const SettingsIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3"></circle>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33 1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82 1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
  </svg>
);

export default function TitleBar({
  onNewWorkspace,
  onOpenWorkspaceSetup,
  onAccountsPanelOpenChange,
  onSettingsMountChange,
  onOpenOnlinePanel,
  onOpenCrsmPalette,
}: TitleBarProps) {
  const [testProfile, setTestProfile] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    void invoke<string | null>("get_test_profile").then(setTestProfile).catch(() => {});
  }, []);
  useAccountsPolling(testProfile === null);
  useCliLoginEvents();
  const activeWorkspace = useWorkspaceListStore((s) => s.getActiveWorkspace());
  const activeWorkspaceColor = resolveWorkspaceColor(activeWorkspace?.color);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const sidebarShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["sidebar.toggle"]));
  const newWorkspaceShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["workspace.new"]));
  const advancedWorkspaceShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["workspace.new.advanced"]));
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("appearance");
  const [settingsTabRevision, setSettingsTabRevision] = useState(0);
  const [accountSection, setAccountSection] = useState<AccountManagementSection>();
  const requestedSettingsTab = useUiStore((state) => state.requestedSettingsTab);
  const requestedSettingsTabSeq = useUiStore((state) => state.requestedSettingsTabSeq);
  const requestedAccountProvider = useUiStore(state => state.requestedAccountProvider);
  const requestedProfileId = useUiStore(state => state.requestedAccountProfileId);
  const managementRequestId = useUiStore(state => state.requestedAccountManagementId);
  const clearRequestedSettingsTab = useUiStore((state) => state.clearRequestedSettingsTab);
  useEffect(() => {
    if (!requestedSettingsTab) return;
    setSettingsTab(requestedSettingsTab);
    setSettingsTabRevision((n) => n + 1);
    setAccountSection(requestedAccountProvider
      ? {
        provider: requestedAccountProvider,
        profileId: requestedProfileId ?? undefined,
        recentProfileIdAtOpen: requestedProfileId && requestedAccountProvider !== "gemini"
          ? useCliAccountStore.getState().recentlyAdded?.[requestedAccountProvider]
          : undefined,
      }
      : undefined);
    setIsSettingsOpen(true);
    clearRequestedSettingsTab();
  }, [requestedSettingsTab, requestedSettingsTabSeq, requestedAccountProvider, requestedProfileId, managementRequestId, clearRequestedSettingsTab]);
  const { mounted: settingsMounted, closing: settingsClosing } = useDeferredUnmount(
    isSettingsOpen,
    OVERLAY_EXIT_MS,
  );
  useLayoutEffect(registerAccountManagementSettings, []);
  useLayoutEffect(() => {
    onSettingsMountChange?.(settingsMounted);
  }, [onSettingsMountChange, settingsMounted]);
  // Manual double-click detection for drag region compatibility
  const lastClickRef = useRef(0);
  const handleTitleBarClick = () => {
    const now = Date.now();
    if (now - lastClickRef.current < 300) {
      getCurrentWindow().toggleMaximize().catch(console.error);
      lastClickRef.current = 0;
    } else {
      lastClickRef.current = now;
    }
  };

  const groupMinWidth = 100;

  return (
    <div
      data-cmux-title-bar="true"
      data-tauri-drag-region
      style={{
        height: 36,
        display: "flex",
        alignItems: "center",
        background: "var(--cmux-title-bg)",
        borderBottom: "1px solid var(--cmux-border-hairline)",
        flexShrink: 0,
        userSelect: "none",
        position: "relative",
      }}
    >
      {testProfile && (
        <div
          style={{
            marginLeft: 10,
            padding: "3px 7px",
            borderRadius: 4,
            background: "var(--cmux-red)",
            color: "white",
            fontSize: "var(--cmux-text-11)",
            fontWeight: 800,
            letterSpacing: 0.3,
          }}
        >
          TEST ({testProfile})
        </div>
      )}
      {/* Left group: Sidebar, Plus */}
      {/* macOS (titleBarStyle: Overlay): native traffic lights float over the
          top-left corner, so inset the button group past them */}
      <div
        style={{
          paddingLeft: IS_MAC ? 78 : 10,
          display: "flex",
          alignItems: "center",
          gap: 2,
          minWidth: groupMinWidth,
        }}
      >
        <button
          onClick={toggleSidebar}
          title={withKey("サイドバーを開閉", sidebarShortcut)}
          className="cmux-title-btn"
          style={{
            background: "none",
            border: "none",
            color: "var(--cmux-text-secondary)",
            cursor: "pointer",
            padding: "3px 4px",
            display: "flex",
            alignItems: "center",
          }}
        >
          <SidebarIcon />
        </button>

        {onOpenOnlinePanel && (
          <button
            onClick={onOpenOnlinePanel}
            title={onlineStrings.openPanelLabel}
            aria-label={onlineStrings.openPanelLabel}
            className="cmux-title-btn"
            style={{
              background: "none",
              border: "none",
              color: "var(--cmux-text-secondary)",
              cursor: "pointer",
              padding: "3px 6px",
              display: "flex",
              alignItems: "center",
            }}
          >
            <SavepointIcon />
          </button>
        )}

        {/* Split button: the plus creates a workspace outright, the caret opens
            the dialog for the times a layout, folder or model actually matters.
            No context menu — a native WebView2 menu froze the app once. */}
        <button
          onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
          onClick={onNewWorkspace}
          title={withKey("新しいワークスペース", newWorkspaceShortcut)}
          className="cmux-title-btn"
          style={{
            background: "none",
            border: "none",
            color: "var(--cmux-text-secondary)",
            cursor: "pointer",
            padding: "3px 6px",
            display: "flex",
            alignItems: "center",
          }}
        >
          <PlusIcon />
        </button>

        {onOpenWorkspaceSetup && (
          <button
            onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
            onClick={onOpenWorkspaceSetup}
            title={titleBarStrings.newWorkspaceAdvancedAt(advancedWorkspaceShortcut)}
            aria-label={titleBarStrings.newWorkspaceAdvanced}
            className="cmux-title-btn"
            style={{
              background: "none",
              border: "none",
              color: "var(--cmux-text-tertiary)",
              cursor: "pointer",
              padding: "3px 2px",
              marginLeft: -4,
              display: "flex",
              alignItems: "center",
            }}
          >
            <CaretDownIcon />
          </button>
        )}
      </div>

      {/* Center: the active workspace (drag region + click-based maximize) */}
      <div
        data-tauri-drag-region
        onClick={handleTitleBarClick}
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          overflow: "hidden",
        }}
      >
        {activeWorkspace && (
          <>
            {activeWorkspaceColor && (
              <span
                data-tauri-drag-region
                className="workspace-color-dot"
                title={activeWorkspaceColor.label}
                aria-hidden="true"
                style={{ "--workspace-swatch-color": activeWorkspaceColor.value } as CSSProperties}
              />
            )}
            <span
              data-tauri-drag-region
              style={{
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                // The whole title now. A fixed word reading TERMINAL used to sit
                // in front of it, saying nothing a person needed: the window is
                // already a terminal, and which workspace it is showing is the
                // only thing here that changes.
                fontSize: "var(--cmux-text-13)",
                fontWeight: 500,
                color: "var(--cmux-text)",
                fontFamily: "var(--cmux-font-ui)",
              }}
            >
              {shownName(activeWorkspace.name)}
            </span>
          </>
        )}
      </div>

      {/* Right group: Minimize, Close */}
      <div style={{ display: "flex", alignItems: "center", gap: 2, paddingRight: 8, minWidth: groupMinWidth, justifyContent: "flex-end" }}>
        <AccountsButton
          onOpenChange={onAccountsPanelOpenChange}
          onOpenUsageSettings={() => {
            setAccountSection(undefined);
            setSettingsTab("usage");
            setSettingsTabRevision((n) => n + 1);
            setIsSettingsOpen(true);
          }}
        />
        <AgentDesignButton />
        <DashboardButton />
        <FeedbackButton />
        {/* The inbox entry stays hidden until a sender is wired up; inbox.post toasts still open reports. */}
        <div style={{ position: "relative" }}>
          <button
            onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
            onClick={() => {
              setAccountSection(undefined);
              setSettingsTab("appearance");
              setSettingsTabRevision((n) => n + 1);
              setIsSettingsOpen((v) => !v);
            }}
            title={titleBarStrings.settings}
            className="cmux-title-btn"
            style={{
              background: "none",
              border: "none",
              color: "var(--cmux-text-secondary)",
              cursor: "pointer",
              padding: "3px 6px",
              display: "flex",
              alignItems: "center",
            }}
          >
            <SettingsIcon />
          </button>
          {settingsMounted && (
            <SettingsDialog
              closing={settingsClosing}
              onClose={() => setIsSettingsOpen(false)}
              initialTab={settingsTab}
              tabRequestRevision={settingsTabRevision}
              accountSection={accountSection}
              onOpenCrsmPalette={onOpenCrsmPalette}
              onOpenOnlinePanel={onOpenOnlinePanel}
            />
          )}
        </div>
        <UpdateButton testProfile={testProfile} />
        {/* macOS provides native window controls (traffic lights) via the
            Overlay title bar, so the custom ones are Windows/Linux only */}
        {!IS_MAC && <WindowControls />}
      </div>
    </div>
  );
}
