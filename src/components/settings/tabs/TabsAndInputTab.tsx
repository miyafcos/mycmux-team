import { supportsNativePaneTearout, isMacTearoutPlatform } from "../../../lib/tearout/feature";
import { useSettingsStore } from "../../../stores/settingsStore";
import { agentTabStrings } from "../../terminal/agentTabStrings";
import { notificationSettingsStrings, settingsStrings } from "../settingsStrings";
import { SettingCard, SettingCheck, SettingHeading, SettingRow, SettingScreenName, SettingSegmented, SettingSwitch } from "../SettingControls";
import "./lookScreens.css";

export function TabsAndInputTab() {
  const paneFocusMode = useSettingsStore((s) => s.paneFocusMode);
  const setPaneFocusMode = useSettingsStore((s) => s.setPaneFocusMode);
  const showSplitRightButton = useSettingsStore((s) => s.showSplitRightButton);
  const setShowSplitRightButton = useSettingsStore((s) => s.setShowSplitRightButton);
  const showSplitDownButton = useSettingsStore((s) => s.showSplitDownButton);
  const setShowSplitDownButton = useSettingsStore((s) => s.setShowSplitDownButton);
  const groupingApplyAnimationEnabled = useSettingsStore((s) => s.groupingApplyAnimationEnabled);
  const setGroupingApplyAnimationEnabled = useSettingsStore((s) => s.setGroupingApplyAnimationEnabled);
  const sidebarLiveTailEnabled = useSettingsStore((s) => s.sidebarLiveTailEnabled);
  const setSidebarLiveTailEnabled = useSettingsStore((s) => s.setSidebarLiveTailEnabled);
  const nativePaneTearoutEnabled = useSettingsStore((s) => s.nativePaneTearoutEnabled);
  const setNativePaneTearoutEnabled = useSettingsStore((s) => s.setNativePaneTearoutEnabled);

  const agentTabContent = useSettingsStore((s) => s.agentTabContent);
  const setAgentTabContent = useSettingsStore((s) => s.setAgentTabContent);
  const conversationHistoryMode = useSettingsStore((s) => s.conversationHistoryMode);
  const setConversationHistoryMode = useSettingsStore((s) => s.setConversationHistoryMode);
  const showTerminalHistoryButton = useSettingsStore((s) => s.showTerminalHistoryButton);
  const setShowTerminalHistoryButton = useSettingsStore((s) => s.setShowTerminalHistoryButton);
  const paneComposerEnabled = useSettingsStore((s) => s.paneComposerEnabled);
  const setPaneComposerEnabled = useSettingsStore((s) => s.setPaneComposerEnabled);
  const text = notificationSettingsStrings;

  return (
    <div className="cmux-set-narrow">
      <SettingScreenName>{settingsStrings.tabs.tabsAndInput}</SettingScreenName>

      <SettingCard>
        <SettingHeading>{text.paneTitle}</SettingHeading>
        <SettingRow name={text.paneFocusLegend} note={text.paneFocusHint}>
          <SettingSegmented label={text.paneFocusLegend} value={paneFocusMode} onChange={setPaneFocusMode}
            options={[{ value: "click", label: text.paneFocusClickLabel }, { value: "hover", label: text.paneFocusHoverLabel }]} />
        </SettingRow>
        <SettingRow name={text.splitButtonsLabel} note={text.splitButtonsNote}>
          <SettingCheck label={text.splitRightLabel} checked={showSplitRightButton} onChange={setShowSplitRightButton} />
          <SettingCheck label={text.splitDownLabel} checked={showSplitDownButton} onChange={setShowSplitDownButton} />
        </SettingRow>
        <SettingRow name={text.sidebarLiveTailLabel} note={text.sidebarLiveTailHint}>
          <SettingSwitch label={text.sidebarLiveTailLabel} checked={sidebarLiveTailEnabled} onChange={setSidebarLiveTailEnabled} />
        </SettingRow>
        <SettingRow name={text.groupingApplyAnimationLabel} note={text.groupingApplyAnimationHint}>
          <SettingSwitch label={text.groupingApplyAnimationLabel} checked={groupingApplyAnimationEnabled} onChange={setGroupingApplyAnimationEnabled} />
        </SettingRow>
        {supportsNativePaneTearout() && (
          <SettingRow name={text.nativePaneTearoutLabel} note={isMacTearoutPlatform() ? text.macNativePaneTearoutNote : text.nativePaneTearoutNote}>
            <SettingSwitch label={text.nativePaneTearoutLabel} checked={nativePaneTearoutEnabled} onChange={setNativePaneTearoutEnabled} />
          </SettingRow>
        )}
      </SettingCard>

      <SettingCard>
        <SettingHeading>{text.conversationTitle}</SettingHeading>
        <SettingRow name={agentTabStrings.settingLabel} note={agentTabStrings.settingHint}>
          <SettingSegmented label={agentTabStrings.settingLabel} value={agentTabContent} onChange={setAgentTabContent}
            options={[{ value: "terminal", label: agentTabStrings.settingTerminal }, { value: "conversation", label: agentTabStrings.settingConversation }]} />
        </SettingRow>
        <SettingRow name={text.conversationHistoryModeLabel} note={text.conversationHistoryModeHint}>
          <SettingSegmented label={text.conversationHistoryModeLabel} value={conversationHistoryMode} onChange={setConversationHistoryMode}
            options={[
              { value: "agent-wheel", label: text.conversationHistoryOptions.agentWheel },
              { value: "boundary", label: text.conversationHistoryOptions.boundary },
              { value: "manual", label: text.conversationHistoryOptions.manual },
              { value: "legacy", label: text.conversationHistoryOptions.legacy },
            ]} />
        </SettingRow>
        <SettingRow name={text.terminalHistoryLabel}>
          <SettingSwitch label={text.terminalHistoryLabel} checked={showTerminalHistoryButton} onChange={setShowTerminalHistoryButton} />
        </SettingRow>
      </SettingCard>

      <SettingCard>
        <SettingHeading>{text.composerTitle}</SettingHeading>
        <SettingRow name={text.paneComposerLabel} note={text.paneComposerHint}>
          <SettingSwitch label={text.paneComposerLabel} checked={paneComposerEnabled} onChange={setPaneComposerEnabled} />
        </SettingRow>
      </SettingCard>
    </div>
  );
}
