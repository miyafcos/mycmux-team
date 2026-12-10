import { useId } from "react";
import { recoverNamesFromContent, undoRecoveredNames, type NameRecoveryFeedback } from "../../../lib/nameRecoveryAction";
import { supportsNativePaneTearout, isMacTearoutPlatform } from "../../../lib/tearout/feature";
import { useAiSettingsStore } from "../../../stores/aiSettingsStore";
import { useAutoNameRuntimeStore } from "../../../stores/autoNameRuntimeStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { useToastStore } from "../../../stores/toastStore";
import { useUiStore } from "../../../stores/uiStore";
import { agentTabStrings } from "../../terminal/agentTabStrings";
import { aiSettingsStrings, notificationSettingsStrings } from "../settingsStrings";
import { checkboxLabelStyle, dialogButtonStyle, dividerStyle, sectionHeadingStyle } from "../tabStyles";
import { TrialConversationSetting } from "./TrialConversationSetting";

const badgeStyle = {
  display: "inline-flex",
  alignItems: "center",
  padding: "2px 6px",
  borderRadius: 999,
  background: "var(--cmux-surface-raised)",
  color: "var(--cmux-text-dim)",
  fontSize: 10,
  fontWeight: 700,
  lineHeight: 1.2,
  whiteSpace: "nowrap",
} as const;

const hintStyle = { marginTop: 4, fontSize: 12, lineHeight: 1.6, color: "var(--cmux-text-dim)" } as const;

const nameRecoveryFeedback: NameRecoveryFeedback = (result, undo) => {
  const messages = notificationSettingsStrings.autoNamingRecoveryMessages;
  useToastStore.getState().pushToast(
    messages[result],
    result === "failed" ? "error" : "info",
    undo ? { label: messages.undoAction, run: undo } : undefined,
  );
};

function NamingToggleRow({
  label,
  badge,
  disclosure,
  checked,
  onChange,
}: {
  label: string;
  badge?: string;
  disclosure: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span>{label}</span>
          {badge ? <span style={badgeStyle}>{badge}</span> : null}
        </span>
      </label>
      <div style={hintStyle}>{disclosure}</div>
    </div>
  );
}

export function TabsAndInputTab({ onNavigate }: { onNavigate?: (tab: "ai") => void } = {}) {
  const paneFocusDescriptionId = useId();
  const codexDescriptionId = useId();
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

  const autoPaneNamingEnabled = useSettingsStore((s) => s.autoPaneNamingEnabled);
  const setAutoPaneNamingEnabled = useSettingsStore((s) => s.setAutoPaneNamingEnabled);
  const autoWorkspaceNamingEnabled = useSettingsStore((s) => s.autoWorkspaceNamingEnabled);
  const setAutoWorkspaceNamingEnabled = useSettingsStore((s) => s.setAutoWorkspaceNamingEnabled);
  const recovery = useAutoNameRuntimeStore((s) => s.recovery);

  const agentTabContent = useSettingsStore((s) => s.agentTabContent);
  const setAgentTabContent = useSettingsStore((s) => s.setAgentTabContent);
  const conversationHistoryMode = useSettingsStore((s) => s.conversationHistoryMode);
  const setConversationHistoryMode = useSettingsStore((s) => s.setConversationHistoryMode);
  const showTerminalHistoryButton = useSettingsStore((s) => s.showTerminalHistoryButton);
  const setShowTerminalHistoryButton = useSettingsStore((s) => s.setShowTerminalHistoryButton);
  const paneComposerEnabled = useSettingsStore((s) => s.paneComposerEnabled);
  const setPaneComposerEnabled = useSettingsStore((s) => s.setPaneComposerEnabled);
  const aiEnabled = useAiSettingsStore((state) => state.aiEnabled);
  const presendReadingEnabled = useSettingsStore((s) => s.presendReadingEnabled);
  const setPresendReadingEnabled = useSettingsStore((s) => s.setPresendReadingEnabled);
  const presendReadingProvider = useSettingsStore((s) => s.presendReadingProvider);
  const setPresendReadingProvider = useSettingsStore((s) => s.setPresendReadingProvider);

  return (
    <div>
      <div style={sectionHeadingStyle}>{notificationSettingsStrings.layoutTitle}</div>
      {supportsNativePaneTearout() && (
        <label style={checkboxLabelStyle}>
          <input
            type="checkbox"
            checked={nativePaneTearoutEnabled}
            onChange={(e) => setNativePaneTearoutEnabled(e.target.checked)}
          />
          <span>
            {isMacTearoutPlatform()
              ? notificationSettingsStrings.macNativePaneTearoutLabel
              : notificationSettingsStrings.nativePaneTearoutLabel}
          </span>
        </label>
      )}
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={showSplitRightButton}
          onChange={(e) => setShowSplitRightButton(e.target.checked)}
        />
        <span>{notificationSettingsStrings.splitRightLabel}</span>
      </label>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={showSplitDownButton}
          onChange={(e) => setShowSplitDownButton(e.target.checked)}
        />
        <span>{notificationSettingsStrings.splitDownLabel}</span>
      </label>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={groupingApplyAnimationEnabled}
          onChange={(e) => setGroupingApplyAnimationEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.groupingApplyAnimationLabel}</span>
      </label>
      <div style={hintStyle}>{notificationSettingsStrings.groupingApplyAnimationHint}</div>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={sidebarLiveTailEnabled}
          onChange={(e) => setSidebarLiveTailEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.sidebarLiveTailLabel}</span>
      </label>
      <div style={hintStyle}>{notificationSettingsStrings.sidebarLiveTailHint}</div>

      <div style={dividerStyle} />
      <div style={sectionHeadingStyle}>{notificationSettingsStrings.paneTitle}</div>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} aria-describedby={paneFocusDescriptionId}>
        <legend style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{notificationSettingsStrings.paneFocusLegend}</legend>
        <label style={checkboxLabelStyle}>
          <input
            type="radio"
            name={`pane-focus-${paneFocusDescriptionId}`}
            value="click"
            checked={paneFocusMode === "click"}
            onChange={() => setPaneFocusMode("click")}
            aria-describedby={paneFocusDescriptionId}
          />
          <span>{notificationSettingsStrings.paneFocusClickLabel}</span>
        </label>
        <label style={checkboxLabelStyle}>
          <input
            type="radio"
            name={`pane-focus-${paneFocusDescriptionId}`}
            value="hover"
            checked={paneFocusMode === "hover"}
            onChange={() => setPaneFocusMode("hover")}
            aria-describedby={paneFocusDescriptionId}
          />
          <span>{notificationSettingsStrings.paneFocusHoverLabel}</span>
        </label>
        <div id={paneFocusDescriptionId} style={hintStyle}>
          {notificationSettingsStrings.paneFocusHint}
        </div>
      </fieldset>

      <div style={dividerStyle} />
      <div style={sectionHeadingStyle}>{notificationSettingsStrings.autoNamingSectionTitle}</div>
      <div style={{ display: "grid", gap: 12 }}>
        <NamingToggleRow
          label={aiSettingsStrings.features.autoPaneNaming.label}
          badge={aiSettingsStrings.automaticBadge}
          disclosure={aiSettingsStrings.features.autoPaneNaming.disclosure}
          checked={autoPaneNamingEnabled}
          onChange={setAutoPaneNamingEnabled}
        />
        <NamingToggleRow
          label={aiSettingsStrings.features.autoWorkspaceNaming.label}
          disclosure={aiSettingsStrings.features.autoWorkspaceNaming.disclosure}
          checked={autoWorkspaceNamingEnabled}
          onChange={setAutoWorkspaceNamingEnabled}
        />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            style={dialogButtonStyle}
            onClick={() => void recoverNamesFromContent(undefined, nameRecoveryFeedback)}
          >
            {notificationSettingsStrings.autoNamingRecoverButton}
          </button>
          {recovery && (
            <button
              type="button"
              style={dialogButtonStyle}
              onClick={() => undoRecoveredNames(nameRecoveryFeedback)}
            >
              {notificationSettingsStrings.autoNamingUndoButton}
            </button>
          )}
        </div>
      </div>

      <div style={dividerStyle} />
      <div style={sectionHeadingStyle}>{notificationSettingsStrings.terminalInputTitle}</div>
      <label style={checkboxLabelStyle}>
        <span>{agentTabStrings.settingLabel}</span>
        <select
          value={agentTabContent}
          onChange={(e) => setAgentTabContent(e.target.value as typeof agentTabContent)}
        >
          <option value="terminal">{agentTabStrings.settingTerminal}</option>
          <option value="conversation">{agentTabStrings.settingConversation}</option>
        </select>
      </label>
      <div style={hintStyle}>{agentTabStrings.settingHint}</div>
      <TrialConversationSetting />

      <label style={checkboxLabelStyle}>
        <span>{notificationSettingsStrings.conversationHistoryModeLabel}</span>
        <select
          value={conversationHistoryMode}
          onChange={(e) => setConversationHistoryMode(e.target.value as typeof conversationHistoryMode)}
        >
          <option value="agent-wheel">{notificationSettingsStrings.conversationHistoryOptions.agentWheel}</option>
          <option value="boundary">{notificationSettingsStrings.conversationHistoryOptions.boundary}</option>
          <option value="manual">{notificationSettingsStrings.conversationHistoryOptions.manual}</option>
          <option value="legacy">{notificationSettingsStrings.conversationHistoryOptions.legacy}</option>
        </select>
      </label>
      <div style={hintStyle}>{notificationSettingsStrings.conversationHistoryModeHint}</div>

      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={showTerminalHistoryButton}
          onChange={(e) => setShowTerminalHistoryButton(e.target.checked)}
        />
        <span>{notificationSettingsStrings.terminalHistoryLabel}</span>
      </label>
      <div style={hintStyle}>{notificationSettingsStrings.terminalHistoryHint}</div>

      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={paneComposerEnabled}
          onChange={(e) => setPaneComposerEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.paneComposerLabel}</span>
      </label>
      <div style={hintStyle}>{notificationSettingsStrings.paneComposerHint}</div>

      <h3 id="cmux-presend-reading-heading" tabIndex={-1} style={{ ...sectionHeadingStyle, margin: "16px 0 6px" }}>
        {aiSettingsStrings.presendReadingLinkTitle}
      </h3>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={presendReadingEnabled}
          disabled={!aiEnabled}
          onChange={(event) => setPresendReadingEnabled(event.target.checked)}
        />
        <span>{notificationSettingsStrings.presendReadingLabel}</span>
      </label>
      <div style={{ color: "var(--cmux-text-dim)", fontSize: "var(--cmux-font-size-xs)", marginTop: 4 }}>
        {notificationSettingsStrings.presendReadingHint}
      </div>
      {!aiEnabled && (
        <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ color: "var(--cmux-text-dim)", fontSize: "var(--cmux-font-size-xs)" }}>
            {notificationSettingsStrings.presendReadingAiDisabled}
          </span>
          <button
            type="button"
            style={dialogButtonStyle}
            onClick={() => {
              if (onNavigate) onNavigate("ai");
              else useUiStore.getState().requestSettingsTab("ai");
            }}
          >
            {notificationSettingsStrings.presendReadingOpenAiAction}
          </button>
        </div>
      )}
      {presendReadingEnabled && (
        <>
          <label style={checkboxLabelStyle}>
            <span>{notificationSettingsStrings.presendReadingProviderLabel}</span>
            <select
              value={presendReadingProvider}
              disabled={!aiEnabled}
              aria-describedby={codexDescriptionId}
              onChange={(event) => setPresendReadingProvider(event.target.value as typeof presendReadingProvider)}
            >
              <option value="claude">{notificationSettingsStrings.presendReadingClaude}</option>
              <option value="codex">{notificationSettingsStrings.presendReadingCodex}</option>
            </select>
          </label>
          <div id={codexDescriptionId} style={{ color: "var(--cmux-text-dim)", fontSize: "var(--cmux-font-size-xs)", marginTop: 4 }}>
            {notificationSettingsStrings.presendReadingCodexHint}
          </div>
        </>
      )}
    </div>
  );
}
