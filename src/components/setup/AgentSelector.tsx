import { useAgentServiceVisibility } from "../../hooks/useAgentServiceVisibility";
import { useId } from "react";
import type { CSSProperties } from "react";
import { setupStrings } from "./setupStrings";
import {
  LAUNCHABLE_AGENTS,
  LAUNCHER_MENU_TARGET,
  SHELL_TARGET,
  getCatalogEntry,
  getLaunchEfforts,
  isValidLaunchSpecValue,
  type PaneLaunchSpec,
} from "../../lib/agentCatalog";
import { useLaunchModels } from "../../lib/claudeCodexModels";
import { LaunchAccountRow, useLaunchAccounts } from "../workspace/LaunchAccountRow";
import type { LaunchAccountListListener } from "../../lib/tabAccounts";

interface AgentSelectorProps {
  visible?: boolean;
  slotIndex: number;
  value: PaneLaunchSpec;
  onChange: (spec: PaneLaunchSpec) => void;
  onAccountRead?: LaunchAccountListListener;
  onOpenAccountManagement?: () => void;
}

const controlStyle: CSSProperties = {
  backgroundColor: "transparent",
  color: "var(--cmux-text)",
  colorScheme: "inherit",
  border: "1px solid var(--cmux-border)",
  borderRadius: 4,
  padding: "4px 8px",
  fontSize: "var(--cmux-text-12)",
  fontFamily: "var(--cmux-font-mono)",
  outline: "none",
  boxSizing: "border-box",
};

const optionStyle: CSSProperties = {
  backgroundColor: "var(--cmux-surface)",
  color: "var(--cmux-text)",
};

/**
 * One pane's launch choice: which agent, and optionally which model and effort.
 *
 * The agent list mirrors the launcher's own menu (src/lib/agentCatalog.ts), so
 * picking one here is the same thing as picking it from the launcher — the
 * choice travels as MYCMUX_LAUNCH_TARGET and the launcher does the spawning.
 */
export default function AgentSelector({ visible, slotIndex, value, onChange, onAccountRead, onOpenAccountManagement }: AgentSelectorProps) {
  const serviceVisible = useAgentServiceVisibility();
  const modelListId = useId();
  const entry = getCatalogEntry(value.target);
  const launchAccounts = useLaunchAccounts(value.target, visible, undefined, onAccountRead, slotIndex);
  const models = useLaunchModels(entry);
  const model = value.model ?? "";
  const efforts = getLaunchEfforts(entry, model, models);
  const savedEffort = entry?.cli === "codex" && value.effort && !efforts.includes(value.effort)
    ? value.effort
    : undefined;
  // Empty is the default (no flag). A non-empty value that could be read as a
  // flag is dropped at launch, so say so here rather than silently ignoring it.
  // Trimmed the same way the launch path trims it, or a trailing space would
  // light up a value that will actually be accepted.
  const modelRejected = model.trim().length > 0 && !isValidLaunchSpecValue(model.trim());

  return (
    <div
      onFocus={event => { if (!event.currentTarget.contains(event.relatedTarget)) launchAccounts.refresh(); }}
      style={{ display: "flex", gap: 8, padding: "4px 0" }}
    >
      <span
        style={{
          fontSize: "var(--cmux-text-11)",
          color: "var(--cmux-text-tertiary)",
          fontFamily: "var(--cmux-font-mono)",
          width: 20,
          textAlign: "right",
          paddingTop: 6,
        }}
      >
        {slotIndex + 1}
      </span>
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
        <select
          value={value.target ?? LAUNCHER_MENU_TARGET}
          // Model and effort belong to the CLI that was picked, so switching the
          // agent clears them: a codex tier left behind would only be rejected
          // by claude.
          onChange={(event) => onChange({ target: event.target.value })}
          style={{ ...controlStyle, cursor: "pointer" }}
        >
          <option value={LAUNCHER_MENU_TARGET} style={optionStyle}>{setupStrings.launchMenu}</option>
          <option value={SHELL_TARGET} style={optionStyle}>{setupStrings.shell}</option>
          {LAUNCHABLE_AGENTS.filter((agent) => serviceVisible(agent.target) || agent.target === value.target).map((agent) => (
            <option key={agent.target} value={agent.target} style={optionStyle}>
              {agent.label}
            </option>
          ))}
        </select>

        <LaunchAccountRow accounts={launchAccounts} value={value.account ?? ""}
          onChange={account => onChange({ ...value, account })} onOpenManagement={onOpenAccountManagement} />

        {entry && (
          <div style={{ display: "flex", gap: 4 }}>
            <input
              list={modelListId}
              value={model}
              onChange={(event) => {
                const nextModel = event.target.value;
                const nextEfforts = getLaunchEfforts(entry, nextModel, models);
                onChange({
                  ...value,
                  model: nextModel,
                  effort: value.effort && !nextEfforts.includes(value.effort) ? "" : value.effort,
                });
              }}
              placeholder={setupStrings.modelPlaceholder}
              spellCheck={false}
              aria-label={setupStrings.paneModelLabel(slotIndex + 1)}
              style={{
                ...controlStyle,
                flex: 2,
                minWidth: 0,
                borderColor: modelRejected ? "var(--cmux-red)" : "var(--cmux-border)",
              }}
            />
            <datalist id={modelListId}>
              {models.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </datalist>
            {(efforts.length > 0 || savedEffort) && (
              <select
                value={value.effort ?? ""}
                onChange={(event) => onChange({ ...value, effort: event.target.value })}
                aria-label={setupStrings.paneEffortLabel(slotIndex + 1)}
                style={{ ...controlStyle, flex: 1, minWidth: 0, cursor: "pointer" }}
              >
                <option value="" style={optionStyle}>{setupStrings.effortDefault}</option>
                {savedEffort && <option value={savedEffort} style={optionStyle}>{savedEffort}</option>}
                {efforts.map((effort) => (
                  <option key={effort} value={effort} style={optionStyle}>
                    {effort}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
