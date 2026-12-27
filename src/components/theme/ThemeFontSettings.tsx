import { TERMINAL_FONT_PRESETS, type TerminalFontPreset } from "../../stores/themeStore";
import { stackBreaksBoxDrawing, stackFallsBackEntirely } from "../../lib/fontAvailability";
import { appearanceStrings } from "../../lib/appearanceStrings";
import "./appearance.css";

interface FontListProps {
  fontFamily: string;
  setFontFamily: (fontFamily: string) => void;
  setLineHeight: (lineHeight: number) => void;
}

const FONT_PRESET_GROUPS = [
  {
    title: "コード・標準",
    presetIds: ["jetbrains-ja", "hackgen-console", "udev-gothic", "udev-gothic-35", "cascadia-biz", "consolas-meiryo"],
  },
  { title: "日本語・表の読みやすさ", presetIds: ["biz-readable", "ms-gothic"] },
  { title: "印象を変える", presetIds: ["ud-kyokasho", "biz-udmincho"] },
];

// Each part of a preset's name needs a matching face. Later fallback fonts
// keep the terminal readable but cannot stand in for a missing part here.
const PRESET_FACES: Record<string, string[]> = {
  "udev-gothic": ["UDEV Gothic NF, UDEV Gothic"],
  "udev-gothic-35": ["UDEV Gothic 35NF, UDEV Gothic 35"],
  "cascadia-biz": ["Cascadia Code, Cascadia Mono", "BIZ UDGothic"],
  "consolas-meiryo": ["Consolas", "Meiryo UI, Meiryo"],
  "ud-kyokasho": ["UD Digi Kyokasho N-R, UD Digi Kyokasho N"],
  "biz-udmincho": ["BIZ UDMincho, BIZ UDPMincho"],
};

/** The name shown for the saved stack. */
export function fontName(fontFamily: string): string {
  return TERMINAL_FONT_PRESETS.find((preset) => preset.value === fontFamily)?.label ?? appearanceStrings.fontCustom;
}

function FontOption({ name, value, faces, hint, active, onSelect }: {
  name: string;
  faces?: string[];
  value: string;
  hint?: string;
  active: boolean;
  onSelect: () => void;
}) {
  const missing = (faces ?? [value]).some(stackFallsBackEntirely);
  const note = missing ? appearanceStrings.fontMissing
    : stackBreaksBoxDrawing(value) ? appearanceStrings.fontBreaksRules : null;
  return (
    <button type="button" className="cmux-pick is-face" style={{ fontFamily: value }} aria-pressed={active} title={hint} onClick={onSelect}>
      <span>
        {name}
        {note ? <small>{note}</small> : null}
      </span>
      <div className="cmux-pick-sample" aria-hidden="true">
        {appearanceStrings.fontSample}
      </div>
    </button>
  );
}

export function FontList({ fontFamily, setFontFamily, setLineHeight }: FontListProps) {
  const select = (preset: TerminalFontPreset) => {
    setFontFamily(preset.value);
    if (preset.recommendedLineHeight !== undefined) setLineHeight(preset.recommendedLineHeight);
  };
  return (
    <>
      {!TERMINAL_FONT_PRESETS.some((preset) => preset.value === fontFamily) && (
        <div className="cmux-pick-grid is-wide">
          <FontOption name={appearanceStrings.fontCustom} value={fontFamily} active
            onSelect={() => setFontFamily(fontFamily)} />
        </div>
      )}
      {FONT_PRESET_GROUPS.map((group) => (
        <div key={group.title}>
          <div className="cmux-pick-group">{group.title}</div>
          <div className="cmux-pick-grid is-wide">
            {group.presetIds.map((id) => {
              const preset = TERMINAL_FONT_PRESETS.find((candidate) => candidate.id === id);
              return preset ? (
                <FontOption key={id} name={preset.label} value={preset.value} hint={preset.description}
                  faces={PRESET_FACES[id] ?? [preset.value.split(",")[0]]}
                  active={preset.value === fontFamily} onSelect={() => select(preset)} />
              ) : null;
            })}
          </div>
        </div>
      ))}
    </>
  );
}
