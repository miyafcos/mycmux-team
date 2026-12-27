import { useSettingsStore } from "../../../stores/settingsStore";
import { useUiStore } from "../../../stores/uiStore";
import { notificationSettingsStrings } from "../settingsStrings";
import { SettingCard, SettingHeading, SettingRow, SettingScreenName, SettingSwitch } from "../SettingControls";
import "./lookScreens.css";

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

  const text = notificationSettingsStrings;
  const off = !notificationsEnabled;

  return (
    <div className="cmux-set-narrow">
      <SettingScreenName>{text.title}</SettingScreenName>

      <SettingCard>
        <SettingRow name={text.enabledLabel} note={text.enabledHint}>
          <SettingSwitch label={text.enabledLabel} checked={notificationsEnabled} onChange={setNotificationsEnabled} />
        </SettingRow>
        {/* A sound only ever comes with a notice, so it follows the switch above. */}
        <SettingRow name={text.soundLabel} off={off}>
          <SettingSwitch label={text.soundLabel} checked={notificationSoundEnabled} disabled={off} onChange={setNotificationSoundEnabled} />
        </SettingRow>
      </SettingCard>

      <SettingCard off={off}>
        <SettingHeading>{text.toastCategoryTitle}</SettingHeading>
        <SettingRow name={text.toastAiActivityLabel}>
          <SettingSwitch label={text.toastAiActivityLabel} checked={toastAiActivityEnabled} disabled={off} onChange={setToastAiActivityEnabled} />
        </SettingRow>
        <SettingRow name={text.toastUserActionLabel}>
          <SettingSwitch label={text.toastUserActionLabel} checked={toastUserActionEnabled} disabled={off} onChange={setToastUserActionEnabled} />
        </SettingRow>
        <SettingRow name={text.toastSystemLabel}>
          <SettingSwitch label={text.toastSystemLabel} checked={toastSystemEnabled} disabled={off} onChange={setToastSystemEnabled} />
        </SettingRow>
        <SettingRow name={text.delegationNotifyLinkTitle} note={text.delegationNotifyLinkHint}>
          <button type="button" className="cmux-set-opener" onClick={openAutomation}>{notificationSettingsStrings.delegationNotifyLinkAction}</button>
        </SettingRow>
      </SettingCard>
    </div>
  );
}
