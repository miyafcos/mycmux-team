import { useSettingsStore } from "../../../stores/settingsStore";
import { useUiStore } from "../../../stores/uiStore";
import { notificationSettingsStrings } from "../settingsStrings";
import { checkboxLabelStyle, checkboxLabelStyleFor, dialogButtonStyle, dividerStyle, sectionHeadingStyle } from "../tabStyles";

interface NotificationsTabProps {
  onNavigate?: (tab: "automation") => void;
}

export function NotificationsTab({ onNavigate }: NotificationsTabProps = {}) {
  const notificationsEnabled = useSettingsStore((s) => s.notificationsEnabled);
  const setNotificationsEnabled = useSettingsStore((s) => s.setNotificationsEnabled);
  const notificationSoundEnabled = useSettingsStore((s) => s.notificationSoundEnabled);
  const setNotificationSoundEnabled = useSettingsStore((s) => s.setNotificationSoundEnabled);
  const toastAiActivityEnabled = useSettingsStore((s) => s.toastAiActivityEnabled);
  const setToastAiActivityEnabled = useSettingsStore((s) => s.setToastAiActivityEnabled);
  const toastUserActionEnabled = useSettingsStore((s) => s.toastUserActionEnabled);
  const setToastUserActionEnabled = useSettingsStore((s) => s.setToastUserActionEnabled);
  const toastSystemEnabled = useSettingsStore((s) => s.toastSystemEnabled);
  const setToastSystemEnabled = useSettingsStore((s) => s.setToastSystemEnabled);

  const openAutomation = () => {
    if (onNavigate) onNavigate("automation");
    else useUiStore.getState().requestSettingsTab("automation");
  };

  return (
    <div>
      <div style={sectionHeadingStyle}>{notificationSettingsStrings.title}</div>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          checked={notificationsEnabled}
          onChange={(e) => setNotificationsEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.enabledLabel}</span>
      </label>
      <div style={{ color: "var(--cmux-text-dim)", fontSize: 12, marginTop: 4, marginBottom: 8 }}>
        {notificationSettingsStrings.enabledHint}
      </div>
      <label style={checkboxLabelStyleFor(notificationsEnabled)}>
        <input
          type="checkbox"
          checked={notificationSoundEnabled}
          disabled={!notificationsEnabled}
          onChange={(e) => setNotificationSoundEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.soundLabel}</span>
      </label>

      <div style={{ ...sectionHeadingStyle, marginTop: 20 }}>
        {notificationSettingsStrings.toastCategoryTitle}
      </div>
      <label style={checkboxLabelStyleFor(notificationsEnabled)}>
        <input
          type="checkbox"
          checked={toastAiActivityEnabled}
          disabled={!notificationsEnabled}
          onChange={(e) => setToastAiActivityEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.toastAiActivityLabel}</span>
      </label>
      <label style={checkboxLabelStyleFor(notificationsEnabled)}>
        <input
          type="checkbox"
          checked={toastUserActionEnabled}
          disabled={!notificationsEnabled}
          onChange={(e) => setToastUserActionEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.toastUserActionLabel}</span>
      </label>
      <label style={checkboxLabelStyleFor(notificationsEnabled)}>
        <input
          type="checkbox"
          checked={toastSystemEnabled}
          disabled={!notificationsEnabled}
          onChange={(e) => setToastSystemEnabled(e.target.checked)}
        />
        <span>{notificationSettingsStrings.toastSystemLabel}</span>
      </label>
      <div style={{ color: "var(--cmux-text-dim)", fontSize: 12, marginTop: 4 }}>
        {notificationSettingsStrings.toastFailureAlwaysShownHint}
      </div>

      <div style={dividerStyle} />
      <div style={sectionHeadingStyle}>{notificationSettingsStrings.delegationNotifyLinkTitle}</div>
      <div style={{ color: "var(--cmux-text-dim)", fontSize: 12, lineHeight: 1.6, marginBottom: 10 }}>
        {notificationSettingsStrings.delegationNotifyLinkHint}
      </div>
      <button type="button" style={dialogButtonStyle} onClick={openAutomation}>
        {notificationSettingsStrings.delegationNotifyLinkAction}
      </button>
    </div>
  );
}
