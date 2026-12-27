import { useMemo, useState, useEffect } from "react";
import type { CSSProperties, JSX } from "react";
import { OverlayShell } from "../common/OverlayShell";
import {
  SettingCard, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingScreenName,
} from "../settings/SettingControls";
import { dialogButtonStyle } from "../settings/tabStyles";
import { keybindingStrings } from "./keybindingStrings";
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_CATEGORY_LABEL,
  KEYBINDING_DEFINITIONS,
  effectiveShortcut,
  formatShortcutLabel,
  getActionDefinition,
  shortcutFromKeyboardEvent,
  type KeybindingActionId,
  type KeybindingCategory,
  type KeybindingDefinition,
} from "../../lib/keybindings";
import { useKeybindingStore } from "../../stores/keybindingStore";

interface KeybindingsModalProps {
  closing?: boolean;
  onClose: () => void;
}

interface KeybindingsPanelProps {
  embedded?: boolean;
  hosted?: boolean;
  closing?: boolean;
  onClose?: () => void;
}

const MODIFIER_KEYS = ["Control", "Shift", "Alt", "AltGraph", "Meta"];
const isJump = (def: KeybindingDefinition) => def.action.startsWith("workspace.jump.");

const buttonStyle: CSSProperties = {
  ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", fontFamily: "inherit", whiteSpace: "nowrap",
};
const keyStyle: CSSProperties = { ...buttonStyle, minWidth: 104, fontFamily: "var(--cmux-font-mono)" };
const clashStyle: CSSProperties = { color: "var(--cmux-red)" };

// Content-only panel: shared by the standalone modal below and by the host
// SettingsDialog, which embeds this without a backdrop/Escape-close of its
// own. Rebind capture (and its capture-phase Escape cancel) always lives
// here regardless of embedding, since that capture-phase stopPropagation is
// what keeps a host's own Escape-close from firing mid-capture.
export function KeybindingsPanel({ embedded = false, hosted = false, closing = false, onClose }: KeybindingsPanelProps): JSX.Element {
  const keybindings = useKeybindingStore((s) => s.keybindings);
  const setOverride = useKeybindingStore((s) => s.setOverride);
  const clearOverride = useKeybindingStore((s) => s.clearOverride);
  const resetAll = useKeybindingStore((s) => s.resetAll);
  const getConflicts = useKeybindingStore((s) => s.getConflicts);

  const [capturing, setCapturing] = useState<KeybindingActionId | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);

  // For each action, the other actions that answer to the same key.
  const partners = useMemo(() => new Map(getConflicts().flatMap((group) =>
    group.actions.map((action) => [action, group.actions.filter((other) => other !== action)] as const))),
  [keybindings, getConflicts]);

  useEffect(() => {
    if (closing) {
      setCapturing(null);
      return;
    }
    if (!capturing) return;

    const onKeyDown = (e: KeyboardEvent) => {
      // This capture listener can predate the confirmation above the editor.
      if (document.querySelector("[data-cmux-app-confirmation]")) return;
      if (e.isComposing || e.key === "Process") return;
      e.preventDefault();
      e.stopPropagation();

      // Ctrl on the way to Ctrl+K is not the shortcut yet.
      if (MODIFIER_KEYS.includes(e.key)) return;
      if (e.key === "Escape") {
        setCapturing(null);
        return;
      }
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      const unused = bare && (e.key === "Backspace" || e.key === "Delete");
      const shortcut = unused ? "" : shortcutFromKeyboardEvent(e);
      if (!unused && !shortcut) return;
      setOverride(capturing, shortcut);
      setCapturing(null);
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [capturing, closing, setOverride]);

  const contentOnly = embedded || hosted;
  const keyText = (action: KeybindingActionId) => formatShortcutLabel(keybindings[action]) || keybindingStrings.none;
  const clashNote = (actions: KeybindingActionId[]) => actions.length
    ? <span role="status" style={clashStyle}>{keybindingStrings.clash(actions.map((action) => getActionDefinition(action).title))}</span>
    : null;

  const button = (label: string, onClick: () => void, name: string) => (
    <button type="button" style={buttonStyle} aria-label={`${name}: ${label}`} onClick={onClick}>{label}</button>
  );

  const row = (def: KeybindingDefinition) => {
    const recording = capturing === def.action;
    return (
      <div key={def.action} data-action={def.action}>
        <SettingRow name={def.title} note={clashNote(partners.get(def.action) ?? [])}>
          {recording ? <>
            {button(keybindingStrings.none, () => { setOverride(def.action, ""); setCapturing(null); }, def.title)}
            {button(keybindingStrings.cancel, () => setCapturing(null), def.title)}
          </> : effectiveShortcut(keybindings[def.action]) !== effectiveShortcut(DEFAULT_KEYBINDINGS[def.action])
            && button(keybindingStrings.reset, () => clearOverride(def.action), def.title)}
          <button type="button" data-key={def.action} aria-pressed={recording}
            aria-label={`${def.title}: ${recording ? keybindingStrings.pressKeys : keyText(def.action)}`}
            style={recording ? { ...keyStyle, border: "1px solid var(--cmux-text)" } : keyStyle}
            onClick={() => setCapturing(recording ? null : def.action)}>
            {recording ? keybindingStrings.pressKeys : keyText(def.action)}
          </button>
        </SettingRow>
      </div>
    );
  };

  const jumpRow = (jumps: KeybindingDefinition[]) => {
    const shortcuts = jumps.map(({ action }) => effectiveShortcut(keybindings[action]));
    const prefix = shortcuts[0].slice(0, shortcuts[0].lastIndexOf("+") + 1);
    const consecutive = shortcuts.length === 9 && shortcuts.every((value, index) => value === prefix + (index + 1));
    // Closed, the row still has to say which other shortcut its nine collide with.
    const others = [...new Set(jumps.flatMap((def) => partners.get(def.action) ?? []))];
    return (
      <>
        <SettingRow name={keybindingStrings.jump} note={jumpOpen ? null : clashNote(others)}>
          <SettingOpener open={jumpOpen} controls="cmux-keys-jump" onToggle={() => { setJumpOpen(!jumpOpen); setCapturing(null); }}>
            {consecutive ? `${keyText("workspace.jump.1")} – 9` : `${shortcuts.filter(Boolean).length} 個`}
          </SettingOpener>
        </SettingRow>
        {jumpOpen && <SettingDetail id="cmux-keys-jump">{jumps.map(row)}</SettingDetail>}
      </>
    );
  };

  const groups = (Object.keys(KEYBINDING_CATEGORY_LABEL) as KeybindingCategory[]).map((category) => {
    const mine = KEYBINDING_DEFINITIONS.filter((def) => def.category === category);
    const jumps = mine.filter(isJump);
    return (
      <SettingCard key={category}>
        <SettingHeading>{KEYBINDING_CATEGORY_LABEL[category]}</SettingHeading>
        <div>
          {mine.filter((def) => !isJump(def)).map(row)}
          {jumps.length > 0 && jumpRow(jumps)}
        </div>
      </SettingCard>
    );
  });

  return (
    <div
      className={contentOnly ? undefined : `cmux-overlay-panel${closing ? " is-closing" : ""}`}
      onClick={(e) => e.stopPropagation()}
      style={{
        // Embedded (settings tab): fill the host's content column and let the
        // host own chrome + scrolling. Standalone: the original modal panel.
        width: contentOnly ? "100%" : "min(920px, 94vw)",
        maxHeight: contentOnly ? undefined : "88vh",
        flex: hosted ? 1 : undefined,
        minHeight: hosted ? 0 : undefined,
        minWidth: 0,
        overflow: embedded ? undefined : "hidden",
        display: "flex",
        flexDirection: "column",
        background: contentOnly ? "transparent" : "var(--cmux-surface)",
        border: contentOnly ? "none" : "1px solid var(--cmux-border)",
        borderRadius: contentOnly ? 0 : 8,
        fontFamily: "var(--cmux-font-ui)",
        color: "var(--cmux-text)",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: 8, padding: embedded ? 0 : "14px 16px 0" }}>
        <SettingScreenName>{keybindingStrings.title}</SettingScreenName>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" style={buttonStyle} onClick={() => { setCapturing(null); resetAll(); }}>
            {keybindingStrings.restoreDefaults}
          </button>
          {!embedded && (
            <button type="button" style={buttonStyle} onClick={onClose}>{keybindingStrings.done}</button>
          )}
        </div>
      </div>

      <div style={embedded ? undefined : { overflow: "auto", minHeight: 0, padding: "0 16px" }}>{groups}</div>
    </div>
  );
}

export default function KeybindingsModal({ closing = false, onClose }: KeybindingsModalProps) {
  return (
    <OverlayShell
      open={!closing}
      closing={closing}
      onClose={onClose}
      size="full"
      layer="top"
      ariaLabel="キーボードショートカット"
    >
      <KeybindingsPanel hosted closing={closing} onClose={onClose} />
    </OverlayShell>
  );
}
