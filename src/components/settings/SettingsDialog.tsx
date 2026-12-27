import { useEffect, useRef, useState } from "react";
import "./SettingsDialog.css";
import { OverlayShell } from "../common/OverlayShell";
import { useUsageStore } from "../../stores/usageStore";
import { AppearanceTab } from "./tabs/AppearanceTab";
import { PetTab } from "./tabs/PetTab";
import { TabsAndInputTab } from "./tabs/TabsAndInputTab";
import { NotificationsTab } from "./tabs/NotificationsTab";
import { KeybindingsTab } from "./tabs/KeybindingsTab";
import { LauncherTab } from "./tabs/LauncherTab";
import { launcherTabStrings } from "./tabs/launcherTabStrings";
import { FeaturesTab } from "./tabs/FeaturesTab";
import { UsageTab } from "./tabs/UsageTab";
import type { AccountManagementSection } from "../../lib/tabAccounts";
import { IntegrationsTab } from "./tabs/IntegrationsTab";
import { SavepointsTab } from "./tabs/SavepointsTab";
import { PocketTab } from "./tabs/PocketTab";
import { AppInfoTab } from "./tabs/AppInfoTab";
import { tabBodyStyle } from "./tabStyles";
import { onlineStrings } from "../online/onlineStrings";
import { petSettingsStrings, settingsStrings } from "./settingsStrings";
import { dockLayout, settingsNavAbove } from "../../lib/settingsDock";
import { focusController } from "../../lib/focusController";
import { useThemeStore } from "../../stores/themeStore";
import { useUiStore } from "../../stores/uiStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { uiTextVars } from "../layout/themeVars";

export type ActiveSettingsTabId =
  | "appearance"
  | "pet"
  | "tabsAndInput"
  | "notifications"
  | "keybindings"
  | "launcher"
  | "usage"
  | "features"
  | "integrations"
  | "savepoints"
  | "pocket"
  | "appInfo";

export type LegacySettingsTabId =
  | "resume"
  | "agentServices"
  | "ai"
  | "automation";

export type SettingsTabId =
  | ActiveSettingsTabId
  | LegacySettingsTabId;

export const SETTINGS_TAB_ID_MAP: Record<SettingsTabId, ActiveSettingsTabId> = {
  appearance: "appearance",
  pet: "pet",
  tabsAndInput: "tabsAndInput",
  notifications: "notifications",
  keybindings: "keybindings",
  launcher: "launcher",
  resume: "launcher",
  agentServices: "usage",
  ai: "features",
  automation: "features",
  features: "features",
  usage: "usage",
  integrations: "integrations",
  savepoints: "savepoints",
  pocket: "pocket",
  appInfo: "appInfo",
};

export function resolveSettingsTabId(tab?: SettingsTabId): ActiveSettingsTabId {
  if (!tab) return "appearance";
  return Object.prototype.hasOwnProperty.call(SETTINGS_TAB_ID_MAP, tab)
    ? SETTINGS_TAB_ID_MAP[tab]
    : "appearance";
}

interface SettingsTabDef {
  id: ActiveSettingsTabId;
  label: string;
}

interface SettingsSectionDef {
  label: string;
  tabs: SettingsTabDef[];
}

// Keep local history, asynchronous handoff, and the phone entry as separate
// destinations. They solve different user jobs and share no state.
export const SETTINGS_SECTIONS: SettingsSectionDef[] = [
  {
    label: settingsStrings.sections.appearance,
    tabs: [
      { id: "appearance", label: settingsStrings.tabs.appearance },
      { id: "pet", label: petSettingsStrings.tabLabel },
    ],
  },
  {
    label: settingsStrings.sections.tabsAndOperation,
    tabs: [
      { id: "tabsAndInput", label: settingsStrings.tabs.tabsAndInput },
      { id: "notifications", label: settingsStrings.tabs.notifications },
      { id: "keybindings", label: settingsStrings.tabs.keybindings },
    ],
  },
  {
    label: settingsStrings.sections.agentsAndAi,
    tabs: [
      { id: "launcher", label: launcherTabStrings.tabLabel },
      { id: "usage", label: settingsStrings.tabs.usage },
      { id: "features", label: settingsStrings.tabs.features },
    ],
  },
  {
    label: settingsStrings.sections.integrationsAndSystem,
    tabs: [
      { id: "integrations", label: settingsStrings.tabs.integrations },
      { id: "savepoints", label: onlineStrings.settingsTabLabel },
      { id: "pocket", label: settingsStrings.pocketTabLabel },
      { id: "appInfo", label: settingsStrings.tabs.appInfo },
    ],
  },
];

interface NavItemProps {
  label: string;
  isActive: boolean;
  badge: number | null;
  onSelect: () => void;
}

function NavItem({ label, isActive, badge, onSelect }: NavItemProps) {
  return (
    <button
      type="button"
      className="cmux-settings-nav-item"
      aria-current={isActive ? "page" : undefined}
      data-active-settings-tab={isActive ? "true" : undefined}
      onClick={onSelect}
      style={{
        width: "100%",
        padding: "8px 12px",
        border: "none",
        cursor: "pointer",
        fontSize: "var(--cmux-text-13)",
        textAlign: "left",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "0 8px",
      }}
    >
      <span style={{ lineHeight: 1.4 }}>
        {label}
      </span>
      {badge !== null && (
        <span
          style={{
            color: "var(--cmux-usage-warn)",
            fontSize: "var(--cmux-text-12)",
            fontWeight: 700,
            flexShrink: 0,
          }}
        >
          {settingsStrings.reauthBadge(badge)}
        </span>
      )}
    </button>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      className="cmux-settings-close-button"
      onClick={onClose}
      aria-label={settingsStrings.closeAriaLabel}
      style={{
        width: 28,
        height: 28,
        borderRadius: 6,
        background: "transparent",
        cursor: "pointer",
        fontSize: "var(--cmux-text-13)",
        lineHeight: 1,
      }}
    >
      ✕
    </button>
  );
}

interface SettingsDialogProps {
  closing?: boolean;
  onClose: () => void;
  onOpenCrsmPalette?: () => void;
  onOpenOnlinePanel: () => void;
  /** Lets a caller land straight on a tab, including legacy tab IDs. */
  initialTab?: SettingsTabId;
  /** Incremented when a new external tab request arrives so repeated same-ID requests still apply. */
  tabRequestRevision?: number;
  accountSection?: AccountManagementSection;
}

export default function SettingsDialog({
  closing = false,
  onClose,
  onOpenCrsmPalette,
  onOpenOnlinePanel,
  initialTab,
  tabRequestRevision,
  accountSection,
}: SettingsDialogProps) {
  const [activeTab, setActiveTab] = useState<ActiveSettingsTabId>(
    accountSection ? "usage" : resolveSettingsTabId(initialTab),
  );
  const pendingFocusIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (accountSection) setActiveTab("usage");
    else if (initialTab) setActiveTab(resolveSettingsTabId(initialTab));
  }, [initialTab, tabRequestRevision, accountSection]);

  useEffect(() => {
    const targetId = pendingFocusIdRef.current;
    if (!targetId) return;
    pendingFocusIdRef.current = null;
    const target = document.getElementById(targetId);
    if (target) {
      target.scrollIntoView?.({ block: "nearest" });
      target.focus();
    }
  }, [activeTab]);

  // The older IDs still name the part of a screen to land on.
  const navigateFromBody = (tab: SettingsTabId) => {
    pendingFocusIdRef.current = tab === "automation" ? "cmux-delegation-watch-notify-heading" : null;
    setActiveTab(resolveSettingsTabId(tab));
  };

  // The committed values: the preview of a text size being dragged stays off this dialog,
  // so the slider does not move under the pointer.
  const uiFontScale = useThemeStore((s) => s.uiFontScale);
  const uiDensity = useThemeStore((s) => s.uiDensity);
  const dashboardOpen = useDashboardViewStore((s) => s.open);
  const sidebarWidth = useUiStore((s) => (s.sidebarCollapsed || (s.zoomedPaneId && !dashboardOpen) ? 0 : s.sidebarWidth));
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === "undefined" ? 0 : window.innerWidth));
  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  // The appearance screen changes how the app looks, so the app stands beside it.
  // Rendered without a window (markup only), there is nothing to stand beside.
  const dock = activeTab === "appearance" && typeof window !== "undefined"
    ? dockLayout({ viewportWidth, uiFontScale, sidebarWidth, pixelRatio: window.devicePixelRatio })
    : undefined;
  const navWidth = Math.round(196 * Math.max(1, uiFontScale));
  const navAbove = settingsNavAbove(dock, viewportWidth, navWidth);

  // Closing returns the keyboard to where it was; after a switch beside the
  // dialog that place is hidden, so hand it to the tab now shown.
  const [openedOnSession] = useState(() => useUiStore.getState().activePaneId);
  useEffect(() => {
    const active = useUiStore.getState().activePaneId;
    if (closing && active && active !== openedOnSession) focusController.focusSessionSoon(active);
  }, [closing, openedOnSession]);

  const usageAccounts = useUsageStore((s) => s.accounts);
  const usageReauthCount = usageAccounts.filter((a) => a.state === "needs_relogin").length;

  return (
    <OverlayShell
      open={!closing}
      closing={closing}
      onClose={onClose}
      size="full"
      ariaLabel={settingsStrings.dialogTitle}
      dock={dock}
    >
      <div style={{ display: "contents", ...uiTextVars(uiDensity, uiFontScale) }}>
        <div
          style={{
            padding: "16px 18px",
            borderBottom: "1px solid var(--cmux-border)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 16,
            flexShrink: 0,
          }}
        >
          <div style={{ fontSize: "var(--cmux-text-16)", fontWeight: 700 }}>{settingsStrings.dialogTitle}</div>
          <CloseButton onClose={onClose} />
        </div>

        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: navAbove ? "column" : undefined }}>
          <nav
            aria-label={settingsStrings.navAriaLabel}
            style={{
              width: navAbove ? "100%" : dock ? navWidth : `clamp(${navWidth}px, 16vw, 280px)`,
              maxHeight: navAbove ? "30%" : undefined,
              flexShrink: 0,
              borderRight: navAbove ? undefined : "1px solid var(--cmux-border)",
              borderBottom: navAbove ? "1px solid var(--cmux-border)" : undefined,
              overflowY: "auto",
              padding: "2px 0 10px",
            }}
          >
            {SETTINGS_SECTIONS.map((section, sectionIndex) => (
              <div key={section.label}>
                <div
                  style={{
                    padding: sectionIndex === 0 ? "10px 16px 4px" : "18px 16px 4px",
                    fontSize: "var(--cmux-text-12)",
                    fontWeight: 700,
                    letterSpacing: "0.08em",
                    color: "var(--cmux-text-dim, rgba(255,255,255,0.5))",
                  }}
                >
                  {section.label}
                </div>
                {section.tabs.map((tab) => (
                  <NavItem
                    key={tab.id}
                    label={tab.label}
                    isActive={tab.id === activeTab}
                    badge={tab.id === "usage" && usageReauthCount > 0 ? usageReauthCount : null}
                    onSelect={() => setActiveTab(tab.id)}
                  />
                ))}
              </div>
            ))}
          </nav>

          <div
            data-settings-tab-body={activeTab}
            style={activeTab === "appearance" ? { flex: 1, minWidth: 0, minHeight: 0 } : tabBodyStyle}
          >
            {activeTab === "appearance" && <AppearanceTab />}
            {activeTab === "pet" && <PetTab />}
            {activeTab === "tabsAndInput" && <TabsAndInputTab />}
            {activeTab === "notifications" && <NotificationsTab onNavigate={navigateFromBody} />}
            {activeTab === "keybindings" && <KeybindingsTab />}
            {activeTab === "launcher" && <LauncherTab onOpenCrsmPalette={onOpenCrsmPalette} onClose={onClose} />}
            {activeTab === "features" && <FeaturesTab />}
            {activeTab === "usage" && <UsageTab accountSection={accountSection} onLoginOpened={onClose} />}
            {activeTab === "integrations" && <IntegrationsTab />}
            {activeTab === "savepoints" && (
              <SavepointsTab
                onOpen={() => {
                  onOpenOnlinePanel();
                  onClose();
                }}
              />
            )}
            {activeTab === "pocket" && <PocketTab />}
            {activeTab === "appInfo" && <AppInfoTab />}
          </div>
        </div>
      </div>
    </OverlayShell>
  );
}
