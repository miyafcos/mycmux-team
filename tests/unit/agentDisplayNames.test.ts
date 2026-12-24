import { describe, expect, it } from "vitest";
import { TARGET_LABEL } from "../../src/components/composer/composerLook";
import { launchItems } from "../../src/components/workspace/launcherModel";
import { AGENT_CATALOG } from "../../src/lib/agentCatalog";
import { ailogServiceNames } from "../../src/lib/agentServiceVisibility";
import { getAgent } from "../../src/lib/agents";
import { kindLabel } from "../../src/lib/ailog";
import { PROVIDER_TITLE } from "../../src/lib/cliAccounts";
import { resolveActiveAgentLabel } from "../../src/components/workspace/PaneTabBar";
import { AGENT_DISPLAY_NAMES, normalizeDisplayAgentKind, type DisplayAgentKind } from "../../src/lib/agentDisplayKind";
import { savepointTargetLabel } from "../../src/lib/savepointHandoff";
import { resolveTabMark } from "../../src/lib/tabMark";

describe("CLI names come from one table", () => {
  it("names the five CLIs", () => {
    expect([AGENT_DISPLAY_NAMES.claude, AGENT_DISPLAY_NAMES.codex, AGENT_DISPLAY_NAMES["claude-codex"],
      AGENT_DISPLAY_NAMES.antigravity, AGENT_DISPLAY_NAMES.grok])
      .toEqual(["Claude Code", "Codex", "claude-codex", "agy", "Grok"]);
  });
  it.each(["claude", "codex", "claude-codex", "grok", "antigravity"] as DisplayAgentKind[])(
    "uses the same %s name on the tab badge and the pane header", kind => {
      const name = AGENT_DISPLAY_NAMES[kind];
      expect(resolveTabMark({ type: "terminal", agentKind: kind })?.label).toBe(name);
      expect(resolveActiveAgentLabel(undefined, kind)).toBe(name);
    });
  it.each(["claude", "codex", "claude-codex", "grok"] as const)("uses the same %s name in the composer and handoff", kind => {
    expect(TARGET_LABEL[kind]).toBe(AGENT_DISPLAY_NAMES[kind]);
    expect(savepointTargetLabel(kind)).toBe(AGENT_DISPLAY_NAMES[kind]);
  });
  it("uses the table in the launch catalog and its chips", () => {
    const agents = AGENT_CATALOG.filter(entry => entry.kind === "agent");
    const names = agents.map(entry => AGENT_DISPLAY_NAMES[normalizeDisplayAgentKind(entry.target)!]);
    expect(agents.map(entry => entry.label)).toEqual(names);
    expect(launchItems().filter(item => item.kind === "agent").map(item => item.short)).toEqual(names);
  });
  it("uses the table for accounts, the AI log and the built-in agents", () => {
    for (const kind of ["claude", "codex", "grok"] as const) {
      expect(PROVIDER_TITLE[kind]).toBe(AGENT_DISPLAY_NAMES[kind]);
      expect(kindLabel(kind)).toBe(AGENT_DISPLAY_NAMES[kind]);
      expect(getAgent(kind === "claude" ? "claude-code" : kind)?.name).toBe(AGENT_DISPLAY_NAMES[kind]);
    }
    expect(ailogServiceNames(() => true))
      .toEqual([AGENT_DISPLAY_NAMES.claude, AGENT_DISPLAY_NAMES["claude-codex"], AGENT_DISPLAY_NAMES.codex, AGENT_DISPLAY_NAMES.grok]);
  });
});
