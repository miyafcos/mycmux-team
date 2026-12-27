import { useSettingsStore } from "../../../stores/settingsStore";
import { formatShortcutLabel } from "../../../lib/keybindings";
import { useKeybindingStore } from "../../../stores/keybindingStore";
import { AgentKindIcon } from "../../icons/AgentIcons";
import { SettingCard, SettingCheck, SettingHeading, SettingRow, SettingSwitch } from "../SettingControls";
import { dialogButtonStyle } from "../tabStyles";
import { launcherTabStrings as T } from "./launcherTabStrings";
import { PreviousLayouts } from "./PreviousLayouts";

interface ResumeTabProps {
  onOpenCrsmPalette?: () => void;
  onClose?: () => void;
}

export function ResumeTab({ onOpenCrsmPalette, onClose }: ResumeTabProps = {}) {
  const showClaude = useSettingsStore((s) => s.crsmShowClaude);
  const showCodex = useSettingsStore((s) => s.crsmShowCodex);
  const showClaudeCodex = useSettingsStore((s) => s.crsmShowClaudeCodex);
  // The existing launcher target keeps resume independent of starting a new Grok tab.
  const showGrok = useSettingsStore((s) => !s.launcherHiddenIds.includes("grok-resume"));
  const setHidden = useSettingsStore((s) => s.setLauncherItemHidden);
  const hideSessionsWithoutUserMessages = useSettingsStore((s) => s.hideSessionsWithoutUserMessages);
  const setShowClaude = useSettingsStore((s) => s.setCrsmShowClaude);
  const setShowCodex = useSettingsStore((s) => s.setCrsmShowCodex);
  const setShowClaudeCodex = useSettingsStore((s) => s.setCrsmShowClaudeCodex);
  const setHideSessionsWithoutUserMessages = useSettingsStore(
    (s) => s.setHideSessionsWithoutUserMessages,
  );
  const crsmPaletteShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["crsm.palette"]));

  const kinds = [
    { kind: "claude", label: T.resumeFilterClaude, checked: showClaude, onChange: setShowClaude },
    { kind: "codex", label: T.resumeFilterCodex, checked: showCodex, onChange: setShowCodex },
    { kind: "claude-codex", label: T.resumeFilterClaudeCodex, checked: showClaudeCodex, onChange: setShowClaudeCodex },
    { kind: "grok", label: T.resumeFilterGrok, checked: showGrok, onChange: (show: boolean) => setHidden("grok-resume", !show) },
  ] as const;

  return (
    <SettingCard>
      <SettingHeading>{T.resumeSectionHeading}</SettingHeading>
      {onOpenCrsmPalette && (
        <SettingRow name={T.resumeName} note={crsmPaletteShortcut ? T.resumeShortcutNote(crsmPaletteShortcut) : undefined}>
          <button
            type="button"
            style={{ ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", fontFamily: "inherit", whiteSpace: "nowrap" }}
            onClick={() => {
              onOpenCrsmPalette();
              onClose?.();
            }}
          >
            {T.openResumePalette}
          </button>
        </SettingRow>
      )}
      <SettingRow name={T.resumeFilterHeading}>
        <div role="group" aria-label={T.resumeFilterHeading} style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "4px 14px" }}>
          {kinds.map((entry) => (
            <SettingCheck key={entry.kind} checked={entry.checked} onChange={entry.onChange}
              label={<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <AgentKindIcon kind={entry.kind} size={14} />
                {entry.label}
              </span>} />
          ))}
        </div>
      </SettingRow>
      <SettingRow name={T.hideEmptySessions}>
        <SettingSwitch label={T.hideEmptySessions} checked={hideSessionsWithoutUserMessages}
          onChange={setHideSessionsWithoutUserMessages} />
      </SettingRow>
      <PreviousLayouts />
    </SettingCard>
  );
}
