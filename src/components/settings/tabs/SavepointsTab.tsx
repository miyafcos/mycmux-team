import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import {
  getSavepointStorageSettings,
  type SavepointStorageSettings,
} from "../../../lib/ipc";
import { onlineStrings } from "../../online/onlineStrings";
import { dialogButtonStyle, sectionHeadingStyle } from "../tabStyles";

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
  const currentStatus = storageLoading
    ? onlineStrings.settingsStorageLoading
    : storageLoadError
      ? onlineStrings.settingsStorageUnknown
      : storageSettings?.directory_exists
        ? onlineStrings.settingsStorageConfigured
        : onlineStrings.settingsStorageReadyOnFirstSave;
  const currentStatusColor =
    storageLoadError ? "var(--cmux-red)" : "var(--cmux-accent)";
  const currentStatusTextColor =
    storageLoadError ? "var(--cmux-red)" : "var(--cmux-accent-text)";

  return (
    <div>
      <div style={sectionHeadingStyle}>{onlineStrings.settingsHeading}</div>
      <p
        style={{
          maxWidth: "min(900px, 100%)",
          margin: "0 0 18px",
          color: "var(--cmux-text-secondary)",
          fontSize: 12,
          lineHeight: 1.75,
        }}
      >
        {onlineStrings.settingsDescription}
      </p>

      <section
        aria-labelledby="savepoint-storage-heading"
        style={{
          marginBottom: 18,
          paddingBottom: 18,
          borderBottom: "1px solid var(--cmux-border)",
        }}
      >
        <div
          id="savepoint-storage-heading"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginBottom: 8,
            fontSize: 12,
            fontWeight: 700,
          }}
        >
          <FolderOpen size={15} strokeWidth={1.7} aria-hidden="true" />
          {onlineStrings.settingsStorageHeading}
        </div>
        <p
          style={{
            margin: "0 0 12px",
            color: "var(--cmux-text-secondary)",
            fontSize: 11,
            lineHeight: 1.7,
          }}
        >
          {onlineStrings.settingsStorageDescription}
        </p>

        <div style={{ marginBottom: 7, color: "var(--cmux-text-dim)", fontSize: 11 }}>
          {onlineStrings.settingsStorageCurrentLabel}
        </div>
        <div
          style={{
            marginBottom: 12,
            padding: "10px 11px",
            border: "1px solid var(--cmux-border)",
            borderRadius: 6,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              marginBottom: currentDirectory ? 7 : 0,
              color: currentStatusTextColor,
              fontSize: 11,
              fontWeight: 700,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 6,
                height: 6,
                flex: "0 0 auto",
                borderRadius: "50%",
                background: currentStatusColor,
              }}
            />
            {currentStatus}
          </div>
          {currentDirectory && (
            <code
              title={currentDirectory}
              style={{
                display: "block",
                color: "var(--cmux-text)",
                fontFamily: "var(--cmux-font-mono)",
                fontSize: 11,
                lineHeight: 1.6,
                overflowWrap: "anywhere",
              }}
            >
              {currentDirectory}
            </code>
          )}
        </div>

        {storageSettings?.legacy_directory && (
          <div
            style={{
              marginTop: 14,
              padding: "2px 0 2px 12px",
              borderLeft: "2px solid var(--cmux-border)",
            }}
          >
            <div
              style={{
                marginBottom: 6,
                color: "var(--cmux-text-secondary)",
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {onlineStrings.settingsLegacyStorageLabel}
            </div>
            <code
              title={storageSettings.legacy_directory}
              style={{
                display: "block",
                marginBottom: 7,
                color: "var(--cmux-text)",
                fontFamily: "var(--cmux-font-mono)",
                fontSize: 11,
                lineHeight: 1.6,
                overflowWrap: "anywhere",
              }}
            >
              {storageSettings.legacy_directory}
            </code>
            <div
              style={{
                color: "var(--cmux-text-dim)",
                fontSize: 11,
                lineHeight: 1.7,
              }}
            >
              {onlineStrings.settingsLegacyStorageNote}
            </div>
          </div>
        )}

        <div
          style={{
            marginTop: 12,
            color: "var(--cmux-text-dim)",
            fontSize: 11,
            lineHeight: 1.7,
          }}
        >
          {onlineStrings.settingsStorageScopeNote}
        </div>
      </section>

      <button
        type="button"
        onClick={onOpen}
        style={{
          ...dialogButtonStyle,
          borderColor: "var(--cmux-accent)",
          color: "var(--cmux-accent-text)",
          fontWeight: 700,
          padding: "8px 12px",
          maxWidth: "100%",
          whiteSpace: "normal",
          lineHeight: 1.5,
        }}
      >
        {onlineStrings.openPanelLabel}
      </button>
    </div>
  );
}
