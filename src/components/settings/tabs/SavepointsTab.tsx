import { useEffect, useState, type CSSProperties } from "react";
import {
  getSavepointStorageSettings,
  type SavepointStorageSettings,
} from "../../../lib/ipc";
import { onlineStrings } from "../../online/onlineStrings";
import { SettingCard, SettingRow, SettingScreenName } from "../SettingControls";
import { dialogButtonStyle } from "../tabStyles";

const openStyle: CSSProperties = { ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", whiteSpace: "nowrap" };
const pathStyle: CSSProperties = {
  fontFamily: "var(--cmux-font-mono)", fontSize: "var(--cmux-text-12)", color: "var(--cmux-text-secondary)",
  textAlign: "right", overflowWrap: "anywhere", minWidth: 0,
};

interface SavepointsTabProps {
  onOpen: () => void;
}

export function SavepointsTab({ onOpen }: SavepointsTabProps) {
  const [storageSettings, setStorageSettings] = useState<SavepointStorageSettings | null>(null);
  const [storageLoading, setStorageLoading] = useState(true);
  const [storageLoadError, setStorageLoadError] = useState(false);

  useEffect(() => {
    let mounted = true;
    getSavepointStorageSettings()
      .then((settings) => {
        if (!mounted) return;
        setStorageSettings(settings);
      })
      .catch((error) => {
        console.error("Failed to load savepoint storage settings", error);
        if (!mounted) return;
        setStorageLoadError(true);
      })
      .finally(() => {
        if (mounted) setStorageLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const currentDirectory = storageSettings?.directory;
  // A folder that is there needs no word of its own.
  const currentStatus = storageLoading
    ? onlineStrings.settingsStorageLoading
    : storageLoadError
      ? onlineStrings.settingsStorageUnknown
      : storageSettings?.directory_exists
        ? null
        : onlineStrings.settingsStorageReadyOnFirstSave;

  return (
    <div className="cmux-savepoints" style={{ minWidth: 0 }}>
      <SettingScreenName>{onlineStrings.settingsHeading}</SettingScreenName>
      <SettingCard>
        <SettingRow name={onlineStrings.settingsHeading} note={onlineStrings.settingsDescription}>
          <button type="button" aria-label={onlineStrings.openPanelLabel} onClick={onOpen} style={openStyle}>
            {onlineStrings.settingsOpen}
          </button>
        </SettingRow>
        <SettingRow name={onlineStrings.settingsStorageCurrentLabel} note={onlineStrings.settingsStorageScopeNote}>
          {currentStatus && <span style={{ ...pathStyle, fontFamily: "inherit", ...(storageLoadError ? { color: "var(--cmux-red)" } : null) }}>{currentStatus}</span>}
          {currentDirectory && <code title={currentDirectory} style={pathStyle}>{currentDirectory}</code>}
        </SettingRow>
        {storageSettings?.legacy_directory && (
          <SettingRow name={onlineStrings.settingsLegacyStorageLabel} note={onlineStrings.settingsLegacyStorageNote}>
            <code title={storageSettings.legacy_directory} style={pathStyle}>{storageSettings.legacy_directory}</code>
          </SettingRow>
        )}
      </SettingCard>
    </div>
  );
}
