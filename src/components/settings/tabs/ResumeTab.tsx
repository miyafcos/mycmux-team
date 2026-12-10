import { useSettingsStore } from "../../../stores/settingsStore";
import { formatShortcutLabel } from "../../../lib/keybindings";
import { useKeybindingStore } from "../../../stores/keybindingStore";
import { checkboxLabelStyle, dialogButtonStyle, sectionHeadingStyle } from "../tabStyles";
import { launcherTabStrings as T } from "./launcherTabStrings";

interface ResumeTabProps {
  onOpenCrsmPalette?: () => void;
  onClose?: () => void;
}

export function ResumeTab({ onOpenCrsmPalette, onClose }: ResumeTabProps = {}) {
  const showClaude = useSettingsStore((s) => s.crsmShowClaude);
  const showCodex = useSettingsStore((s) => s.crsmShowCodex);
  const showClaudeCodex = useSettingsStore((s) => s.crsmShowClaudeCodex);
  const hideSessionsWithoutUserMessages = useSettingsStore((s) => s.hideSessionsWithoutUserMessages);
  const setShowClaude = useSettingsStore((s) => s.setCrsmShowClaude);
  const setShowCodex = useSettingsStore((s) => s.setCrsmShowCodex);
  const setShowClaudeCodex = useSettingsStore((s) => s.setCrsmShowClaudeCodex);
  const setHideSessionsWithoutUserMessages = useSettingsStore(
    (s) => s.setHideSessionsWithoutUserMessages,
  );
  const crsmPaletteShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["crsm.palette"]));

  const rows: Array<{ label: string; checked: boolean; onChange: (v: boolean) => void }> = [
    { label: T.resumeFilterClaude, checked: showClaude, onChange: setShowClaude },
    { label: T.resumeFilterCodex, checked: showCodex, onChange: setShowCodex },
    { label: T.resumeFilterClaudeCodex, checked: showClaudeCodex, onChange: setShowClaudeCodex },
    {
      label: T.hideEmptySessions,
      checked: hideSessionsWithoutUserMessages,
      onChange: setHideSessionsWithoutUserMessages,
    },
  ];

  return (
    <div>
      <div style={sectionHeadingStyle}>{T.resumeSectionHeading}</div>
      {onOpenCrsmPalette && (
        <button
          type="button"
          onClick={() => {
            onOpenCrsmPalette();
            onClose?.();
          }}
          style={{
            ...dialogButtonStyle,
            width: "100%",
            marginBottom: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{T.openResumePalette}</span>
          <span style={{ color: "var(--cmux-text-dim, rgba(255,255,255,0.55))", fontSize: 11 }}>{crsmPaletteShortcut}</span>
        </button>
      )}

      <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <legend style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{T.resumeFilterHeading}</legend>
        {rows.map((row) => (
          <label key={row.label} style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={row.checked}
              onChange={(e) => row.onChange(e.target.checked)}
            />
            <span>{row.label}</span>
          </label>
        ))}
      </fieldset>
    </div>
  );
}
