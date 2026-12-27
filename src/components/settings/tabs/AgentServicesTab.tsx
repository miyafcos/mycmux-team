import { useEffect, useState, type CSSProperties } from "react";
import { LAUNCHABLE_AGENTS } from "../../../lib/agentCatalog";
import { agentServiceVisibilityStrings as T } from "../../../lib/agentServiceVisibilityStrings";
import { SEAT_SECTION_TITLES } from "../../../lib/seatPresentation";
import { useAgentServiceVisibility } from "../../../hooks/useAgentServiceVisibility";
import { useAgentServiceDetectionStore } from "../../../stores/agentServiceDetectionStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { AgentKindIcon } from "../../icons/AgentIcons";
import { launchItems } from "../../workspace/launcherModel";
import { SettingCard, SettingOpener, SettingSwitch } from "../SettingControls";
import { AgentIntegrationsSection } from "./AgentIntegrationsSection";

const icons = new Map(launchItems().map((item) => [item.target, item.iconKind]));
const mainTargets = ["claude", "codex", "claude-codex", "agy", "grok"];
const services = [
  ...mainTargets.flatMap(target => LAUNCHABLE_AGENTS.filter(agent => agent.target === target)),
  ...LAUNCHABLE_AGENTS.filter(agent => !mainTargets.includes(agent.target)),
];
const cell: CSSProperties = { padding: "6px 8px", borderTop: "1px solid var(--cmux-border-hairline)", textAlign: "center" };

export function AgentServicesTab() {
  const [more, setMore] = useState(false);
  const visible = useAgentServiceVisibility();
  const setVisible = useSettingsStore((state) => state.setAgentServiceVisible);
  const { detection, pathSearch, refresh } = useAgentServiceDetectionStore();
  useEffect(() => { void refresh({ path: "check" }); }, [refresh]);
  return (
    <SettingCard>
      <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <legend style={{ position: "absolute", clipPath: "inset(50%)", width: 1, height: 1, overflow: "hidden" }}>{T.heading}</legend>
        <AgentIntegrationsSection footer={(
          <SettingOpener open={more} onToggle={() => setMore(!more)}>
            <span style={{ whiteSpace: "normal" }}>{more ? "Hermes・Oh My Pi・Cursor を隠す" : "Hermes・Oh My Pi・Cursor も出す"}</span>
          </SettingOpener>
        )}>{control => (
          <table style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th scope="col" style={{ width: "min(11em, 38%)", textAlign: "left", padding: "8px 12px" }}>{T.tabLabel}</th>
                <th scope="col" style={{ width: "52px" }}>使う</th>
                <th scope="col" style={{ width: "50%", textAlign: "left", padding: "8px" }}>
                  タブに状態を出す
                  <div className="cmux-set-note" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    <span>{SEAT_SECTION_TITLES.running}</span>
                    <span>{SEAT_SECTION_TITLES.needsAnswer}</span>
                    <span>{SEAT_SECTION_TITLES.ended}</span>
                  </div>
                </th>
              </tr>
            </thead>
            <tbody>
              {services.filter(agent => more || mainTargets.includes(agent.target)).map(({ target, label }) => {
                const name = target === "agy" ? "Gemini" : label;
                return (
                  <tr key={target}>
                    <th scope="row" style={{ ...cell, textAlign: "left", fontWeight: 400 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <AgentKindIcon kind={target === "agy" ? "gemini" : icons.get(target) ?? ""} size={16} />
                        <span>{name}</span>
                      </div>
                      <div role="status" className="cmux-set-note">
                        {pathSearch !== "idle" ? T.detecting
                          : detection.status === "success" ? detection.installed[target] ? T.detected : T.notDetected
                          : detection.status === "failed" ? T.detectFailed : detection.status === "waiting-for-path" ? T.notChecked : T.detecting}
                      </div>
                    </th>
                    <td style={cell}>
                      <SettingSwitch label={`${name} を使う`} checked={visible(target)} onChange={next => setVisible(target, next)} />
                    </td>
                    <td style={{ ...cell, textAlign: "left", fontSize: "var(--cmux-text-12)" }}>{control(target)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}</AgentIntegrationsSection>
      </fieldset>
    </SettingCard>
  );
}
