import type { CSSProperties, MouseEvent } from "react";
import {
  CLAUDE_COLLAB_TOOLS, CLAUDE_SUBAGENT_MODELS, selectedClaudeCollabTools, collabEfforts, collabModelChoices,
  type ClaudeLaunchProfile,
} from "../../lib/claudeLaunchProfile";
import { launcherStrings as S } from "./launcherStrings";
import type { ModelChoice } from "../../lib/agentCatalog";
import type { SpecRow } from "./launcherModel";

interface Props {
  profile: ClaudeLaunchProfile;
  localCodexModels: readonly ModelChoice[];
  activeRow: SpecRow | null;
  showCursor: boolean;
  cursors: Record<string, string>;
  missing: (id: string) => boolean;
  detectionMessage?: string;
  onSelect: (row: SpecRow, value: string) => void;
  keepFocus: (event: MouseEvent<HTMLButtonElement>) => void;
  labelStyle: CSSProperties;
  chipStyle: CSSProperties;
  pressedStyle: CSSProperties;
}

const chips: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 4 };
const defaultChoice = { value: "", label: S.specDefault };

export function ClaudeLaunchRows({
  profile, localCodexModels, activeRow, showCursor, cursors, missing, detectionMessage, onSelect, keepFocus, labelStyle, chipStyle, pressedStyle,
}: Props) {
  const label = (row: SpecRow, title: string, tip?: string) => (
    <div title={tip} style={{ ...labelStyle, color: activeRow === row ? "var(--cmux-accent-text)" : labelStyle.color }}>
      {title}
    </div>
  );
  const pick = (row: SpecRow, name: string, values: string[], choices: readonly { value: string; label: string }[]) => (
    <div role="group" aria-label={name} data-profile-row={row} style={chips}>
      {[defaultChoice, ...choices].map((choice) => {
        const pressed = choice.value ? values.includes(choice.value) : !values.length;
        const current = row.endsWith(":effort") ? pressed : (cursors[row] ?? "") === choice.value;
        return (
          <button key={choice.value} type="button" title={choice.value || undefined}
            aria-pressed={pressed} data-profile-current={current}
            onMouseDown={keepFocus} onClick={() => onSelect(row, choice.value)}
            style={{ ...chipStyle, ...(pressed ? pressedStyle : null),
              outline: showCursor && activeRow === row && current ? "1px solid var(--cmux-accent)" : undefined }}>
            {choice.label}
          </button>
        );
      })}
    </div>
  );
  const selected = selectedClaudeCollabTools(profile);
  return (
    <>
      {label("subagent", S.subagentLabel, S.subagentTooltip)}
      {pick("subagent", S.subagentLabel, profile.subagent_models ?? [], CLAUDE_SUBAGENT_MODELS)}
      {label("collab", S.collabLabel)}
      <div role="group" aria-label={S.collabLabel} data-profile-row="collab" style={chips}>
        {[{ id: "", label: S.collabNone }, ...CLAUDE_COLLAB_TOOLS].map(({ id, label }) => {
          const on = id ? selected.some((tool) => tool.id === id) : selected.length === 0;
          const disabled = id !== "" && missing(id);
          return (
            <button key={id} type="button" aria-pressed={on} aria-disabled={disabled} disabled={disabled}
              title={disabled ? detectionMessage ?? S.collabMissing(label) : undefined} data-profile-current={(cursors.collab ?? "") === id}
              onMouseDown={keepFocus} onClick={() => onSelect("collab", id)}
              style={{ ...chipStyle, ...(on ? pressedStyle : null), opacity: disabled ? 0.55 : 1,
                outline: showCursor && activeRow === "collab" && (cursors.collab ?? "") === id ? "1px solid var(--cmux-accent)" : undefined }}>
              {label}
            </button>
          );
        })}
      </div>
      {selected.map((tool) => {
        const choice = profile.collab?.[tool.id];
        const modelRow = ("collab:" + tool.id + ":model") as SpecRow;
        const effortRow = ("collab:" + tool.id + ":effort") as SpecRow;
        const efforts = collabEfforts(tool.cli, choice?.models, localCodexModels);
        return (
          <div key={tool.id} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <div style={{ flex: "2 1 14em", minWidth: 0 }}>
              {label(modelRow, tool.label + " " + S.modelLabel)}
              {pick(modelRow, tool.label + " " + S.modelLabel, choice?.models ?? [], collabModelChoices(tool, localCodexModels))}
            </div>
            {efforts.length > 0 && (
              <div style={{ flex: "1 1 9em", minWidth: 0 }}>
                {label(effortRow, tool.label + " " + S.effortLabel)}
                {pick(effortRow, tool.label + " " + S.effortLabel, choice?.effort ? [choice.effort] : [], efforts.map((value) => ({ value, label: value })))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
