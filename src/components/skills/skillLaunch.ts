import { buildLaunchSpecEnv } from "../../lib/agentCatalog";
import { agentIdForSessionKind } from "../../lib/agentSessionConfig";
import { useWorkspaceLayoutStore } from "../../stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { useUiStore } from "../../stores/uiStore";
import { skillsStrings as s } from "./skillsStrings";
import type { SkillRow } from "../../lib/skillsApi";

export type SkillAgent = "claude" | "codex" | "claude-codex" | "grok";

// The launchers accept the same characters for the call they pass on.
const LAUNCHER_SKILL_CALL = /^\/[\p{L}\p{M}\p{N}_:.-]{1,127}$/u;

/** claude-codex runs Claude Code, so it takes Claude's call as it is. */
export function skillCall(row: SkillRow, kind: SkillAgent): string | undefined {
  return row.calls[kind === "claude-codex" ? "claude" : kind];
}

export function startSkill(row: SkillRow, kind: SkillAgent, repair = false): void {
  const workspace = useWorkspaceListStore.getState().getActiveWorkspace();
  const session = useUiStore.getState().activePaneId;
  const pane = workspace?.panes.find(p => p.tabs.some(t => t.sessionId === session)) ?? workspace?.panes[0];
  if (!workspace || !pane) throw new Error(s.noWorkspace);
  if (repair && !row.docPath) throw new Error(s.noDocument);
  const prompt = repair ? s.repairPrompt(row.docPath!) : skillCall(row, kind);
  if (!prompt) throw new Error(s.agentUnavailable);
  // These two start through the launcher, which records the conversation id
  // that restores the tab; it takes the call from the environment.
  const viaLauncher = kind === "claude-codex" || kind === "grok";
  if (viaLauncher && !LAUNCHER_SKILL_CALL.test(prompt)) throw new Error(s.callUnsupported);
  useWorkspaceLayoutStore.getState().addTabToPaneWithOptions(workspace.id, pane.id, {
    agentId: agentIdForSessionKind(kind) ?? undefined, agentKind: kind, label: row.label,
    cwd: pane.tabs.find(t => t.sessionId === session)?.cwd ?? pane.cwd,
    ...(viaLauncher
      ? { launchEnv: { ...buildLaunchSpecEnv({ target: kind }), MYCMUX_LAUNCH_SKILL: prompt } }
      : { initialPrompt: prompt }),
    activate: true,
  });
}
