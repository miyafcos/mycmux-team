import { AgentIntegrationsSection } from "./AgentIntegrationsSection";
import { ClaudeSkillsSection } from "./ClaudeSkillsSection";

export function IntegrationsTab() {
  return (
    <div style={{ display: "grid", gap: "var(--cmux-space-6)", minWidth: 0 }}>
      <AgentIntegrationsSection />
      <ClaudeSkillsSection />
    </div>
  );
}
