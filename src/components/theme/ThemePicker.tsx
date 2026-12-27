import { moveButtonChoice } from "./backgroundChoices";
import type { ThemeDefinition } from "../../types";
import { RECOMMENDED_THEMES, THEMES, THEME_GROUPS } from "./themeDefinitions";
import { appearanceStrings } from "../../lib/appearanceStrings";
import { useThemeStore } from "../../stores/themeStore";
import { useToastStore } from "../../stores/toastStore";
import "./appearance.css";

/** A small sample of a theme: its ground with the text and accent colours on it. */
export function ThemeTone({ theme }: { theme: ThemeDefinition }) {
  return (
    <span className="cmux-tone" aria-hidden="true" style={{ background: theme.chrome.background }}>
      <i style={{ background: theme.terminal.foreground }} />
      <i style={{ background: theme.chrome.accent }} />
    </span>
  );
}

// The recommended three always sit on one line.
const RECOMMENDED_GRID_STYLE: React.CSSProperties = {
  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
};

export function ThemePicker() {
  const themeId = useThemeStore((s) => s.themeId);
  const themeTweaks = useThemeStore((s) => s.themeTweaks);
  const setTheme = useThemeStore((s) => s.setTheme);
  const restoreThemeSnapshot = useThemeStore((s) => s.restoreThemeSnapshot);
  const pushToast = useToastStore((s) => s.pushToast);

  const handleSelect = (theme: ThemeDefinition) => {
    if (theme.id === themeId) {
      return;
    }
    const discardedTweaks = Object.keys(themeTweaks.colors).length > 0;
    setTheme(theme.id);
    if (discardedTweaks) {
      pushToast(appearanceStrings.themeChanged(theme.name), "info", {
        label: appearanceStrings.undo,
        run: restoreThemeSnapshot,
      });
    }
  };

  const card = (theme: ThemeDefinition, hint: string) => (
    <button key={theme.id} type="button" className="cmux-pick" aria-pressed={theme.id === themeId}
      tabIndex={theme.id === themeId ? 0 : -1} title={hint} onClick={() => handleSelect(theme)}>
      <ThemeTone theme={theme} />
      <span>{theme.name}</span>
    </button>
  );

  return (
    <div role="group" aria-label={appearanceStrings.theme} onKeyDown={moveButtonChoice}>
      <div className="cmux-pick-group">{appearanceStrings.themeRecommended}</div>
      <div className="cmux-pick-grid" style={RECOMMENDED_GRID_STYLE}>
        {RECOMMENDED_THEMES.map(({ id, reason }) => {
          const theme = THEMES.find(item => item.id === id);
          return theme && card(theme, reason);
        })}
      </div>
      {THEME_GROUPS.map(group => (
        <div key={group.id}>
          <div className="cmux-pick-group" title={group.hint}>{group.label}</div>
          <div className="cmux-pick-grid">
            {THEMES.filter(theme => theme.group === group.id && !RECOMMENDED_THEMES.some(item => item.id === theme.id))
              .map(theme => card(theme, theme.description))}
          </div>
        </div>
      ))}
    </div>
  );
}
