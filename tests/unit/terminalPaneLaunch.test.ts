import { describe, expect, it, vi } from "vitest";
import type { AgentDefinition, Pane, PaneTab } from "../../src/types";
import { getAgent } from "../../src/lib/agents";
import { buildTerminalPaneLaunch } from "../../src/lib/terminalPaneLaunch";

function agent(id: string, command: string, args: string[] = []): AgentDefinition {
  return { id, name: id, description: id, command, args, icon: ">", color: "#fff" };
}
const launcher = agent("shell-starter", "powershell.exe", ["-NoLogo", "-Command", "launcher"]);
const catalog = [
  launcher, agent("shell", "cmd.exe", ["/k"]),
  agent("claude-code", "claude", ["--model", "opus", "--effort=high", "old-prompt"]),
  agent("codex", "codex", ["--no-alt-screen"]),
  getAgent("grok")!,
  agent("claude-codex", "claude-codex"),
];
const agents = {
  getAgent: (id: string) => catalog.find((entry) => entry.id === id),
  getDefaultAgent: () => launcher,
};
const pane: Pick<Pane, "cwd" | "launchEnv"> = { cwd: "C:/pane", launchEnv: { KEEP: "inherited" } };
const tab = (overrides: Partial<PaneTab> = {}): PaneTab => ({
  id: "tab-id", sessionId: "pty-id", agentId: "shell", type: "terminal", ...overrides,
});

describe("shared terminal pane launch builder", () => {
  it("keeps a configured Codex store tied to its own saved conversation", () => {
    const id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
    const source = "/custom/sessions/rollout-" + id + ".jsonl.zst";
    const launchEnv = { MYCMUX_CODEX_LIST_SOURCE: source };
    const saved = tab({ agentId: "shell-starter", agentKind: "codex", agentSessionId: id, launchEnv });
    const launch = (current: PaneTab) => buildTerminalPaneLaunch({ ...pane, launchEnv }, current, agents).launchEnv;
    expect(launch(saved)).toMatchObject({
      MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: id, MYCMUX_CODEX_LIST_SOURCE: source,
    });
    expect(launch(saved)?.CODEX_HOME).toBeUndefined();
    for (const other of [
      tab(), { ...saved, launchEnv: undefined }, { ...saved, agentAccountId: "other" },
      { ...saved, agentSessionId: "019bc371-82cf-7d82-ad0b-96d026aaca74" },
      { ...saved, agentSessionId: undefined }, { ...saved, agentKind: "claude" as const },
      { ...saved, launchEnv: { ...launchEnv, MYCMUX_HANDOFF: "codex" } },
    ]) {
      expect(launch(other)?.MYCMUX_CODEX_LIST_SOURCE).toBeUndefined();
    }
    expect(launchEnv.MYCMUX_CODEX_LIST_SOURCE).toBe(source);
  });

  it("U2 requests the integrated shell agent only for terminal mode", () => {
    const integrated = agent("shell-starter", "powershell.exe", ["-NoProfile", "-NoExit", "integrated-launcher"]);
    const defaults = vi.fn((shellOnly?: boolean) => shellOnly ? integrated : launcher);
    const shell = buildTerminalPaneLaunch(pane, tab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } }), { ...agents, getDefaultAgent: defaults });
    expect(defaults).toHaveBeenCalledWith(true);
    expect(shell.launchCommand).toBe(integrated.command);
    expect(shell.launchArgs).toEqual(integrated.args);
    defaults.mockClear();
    buildTerminalPaneLaunch(pane, tab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "claude" } }), { ...agents, getDefaultAgent: defaults });
    expect(defaults).toHaveBeenCalledWith(false);
  });

  it.each([false, true])("keeps the PowerShell launcher command for a saved Claude preset (resume=%s)", (resume) => {
    const args = ["-NoProfile", "-Command", "if ($true) { . $launcher } else { Write-Warning 'missing' }"];
    const shell = agent("shell-starter", "powershell.exe", args);
    const choice = tab({ agentId: "claude-code", agentAccountId: "", launchEnv: {
      MYCMUX_LAUNCH_TARGET: "claude", MYCMUX_LAUNCH_COLLAB: "agy",
    }, ...(resume ? { agentKind: "claude" as const, agentSessionId: "saved-id" } : {}) });
    const launch = buildTerminalPaneLaunch(pane, choice, { ...agents, getDefaultAgent: () => shell });
    expect(launch.launchArgs).toEqual(args);
    expect(launch.launchCommand).toBe(shell.command);
    expect(launch.launchEnv?.MYCMUX_RESUME).toBe(resume ? "claude" : undefined);
  });

  describe.each([
    agent("shell-starter", "powershell.exe", ["-NoExit", "-Command", ". $env:MYCMUX_RUNTIME_DIR/bin/launcher.ps1"]),
    agent("shell-starter", "C:/Program Files/Git/bin/bash.exe", ["-i", "-c", 'source "$MYCMUX_RUNTIME_DIR/bin/launcher.sh"']),
  ])("$command saved launcher tabs", (shell) => {
    describe.each(["claude", "codex", "grok"] as const)("%s", (kind) => {
      it.each([false, true])("preserves the launcher script and passes the conversation through env (restored=%s)", (restored) => {
        const saved = tab({
          agentId: kind === "claude" ? "claude-code" : kind, agentAccountId: "",
          launchEnv: { MYCMUX_LAUNCH_TARGET: kind }, initialPrompt: "initial task",
          ...(restored ? { agentKind: kind, agentSessionId: "chosen-conversation" } : {}),
        });
        const result = buildTerminalPaneLaunch(pane, saved, { ...agents, getDefaultAgent: () => shell });
        expect([result.launchCommand, ...result.launchArgs]).toEqual([shell.command, ...shell.args]);
        expect(result.launchEnv).toMatchObject({ __CMUX_LAUNCHER_DONE: "1", MYCMUX_LAUNCH_TARGET: kind });
        expect(result.launchEnv?.MYCMUX_RESUME).toBe(restored ? kind : undefined);
        expect(result.launchEnv?.MYCMUX_SESSION_ID).toBe(restored ? "chosen-conversation" : undefined);
      });
    });
  });

  it("keeps a verified list resume separate from saved-tab recovery", () => {
    const saved = { agentId: "shell-starter", agentKind: "codex" as const, agentSessionId: "selected", cwd: "/original" };
    const launchEnv = { MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: "selected" };
    const fromList = buildTerminalPaneLaunch(pane, tab({ ...saved, launchEnv }), agents);
    expect(fromList.paneCwd).toBe(saved.cwd);
    expect(fromList.launchArgs).toEqual(launcher.args);
    expect(fromList.launchEnv).toMatchObject({ ...launchEnv, MYCMUX_AGENT_KIND: "codex" });
    for (const key of ["MYCMUX_HANDOFF", "MYCMUX_LAUNCH_TARGET", "MYCMUX_LAUNCH_ACCOUNT"]) {
      expect(fromList.launchEnv).not.toHaveProperty(key);
    }
    const restored = buildTerminalPaneLaunch(pane, tab(saved), agents);
    expect(restored.launchEnv).not.toHaveProperty("MYCMUX_LAUNCH_KIND");
    expect(restored.launchEnv?.MYCMUX_SESSION_ID).toBe(saved.agentSessionId);
  });

  it("keeps the absent-tab UI result", () => {
    expect(buildTerminalPaneLaunch(pane, undefined, agents)).toEqual({
      paneCwd: "C:/pane", resolvedAgentId: undefined, agent: null,
      savedAgentSession: null, launchCommand: "", launchArgs: [], launchEnv: undefined,
    });
  });

  it("keeps the tab account when asking the launcher for the latest Grok conversation", () => {
    const launch = buildTerminalPaneLaunch(pane, tab({
      agentId: "grok", agentKind: "grok", agentAccountId: "grok-fixture",
      launchEnv: { MYCMUX_LAUNCH_TARGET: "grok-resume", MYCMUX_LAUNCH_ACCOUNT: "stale" },
    }), agents);
    expect(launch.launchEnv).toMatchObject({
      MYCMUX_LAUNCH_TARGET: "grok-resume", MYCMUX_LAUNCH_ACCOUNT: "grok-fixture",
    });
    expect(launch.launchEnv?.MYCMUX_SESSION_ID).toBeUndefined();
  });

  it("starts a fresh Grok tab in auto mode and keeps its initial prompt", () => {
    const launch = buildTerminalPaneLaunch(pane, tab({ agentId: "grok", initialPrompt: "task" }), agents);
    expect(launch.launchCommand).toBe("grok");
    expect(launch.launchArgs).toEqual(["--no-alt-screen", "--permission-mode", "auto", "task"]);
    expect(launch.launchEnv?.MYCMUX_TAB_ID).toBe("tab-id");
  });

  it("keeps a fresh Claude launch's tab identity and initial prompt", () => {
    const launch = buildTerminalPaneLaunch(pane, tab({ agentId: "claude-code", initialPrompt: "task" }), agents);
    expect(launch.launchCommand).toBe("claude");
    expect(launch.launchArgs).toEqual([
      "--model", "opus", "--effort=high", "old-prompt",
      "--allow-dangerously-skip-permissions", "--permission-mode", "auto",
      "--session-id", "tab-id", "task",
    ]);
    expect(launch.launchEnv).toEqual({
      KEEP: "inherited", MYCMUX_PANE_SESSION_ID: "pty-id", MYCMUX_TAB_ID: "tab-id",
      MYCMUX_AGENT_KIND: "claude",
    });
  });

  it.each([
    ["claude", "claude-code", ["--model", "opus", "--effort=high",
      "--allow-dangerously-skip-permissions", "--permission-mode", "auto", "--resume", "conversation"]],
    ["codex", "codex", ["resume", "--no-alt-screen", "-C", "C:/tab", "conversation"]],
    ["grok", "grok", ["--no-alt-screen", "--permission-mode", "auto", "--resume", "conversation"]],
    ["claude-codex", "claude-codex", ["--resume", "conversation"]],
  ] as const)("resumes saved %s with the UI command, args, env and cwd", (kind, agentId, args) => {
    const launch = buildTerminalPaneLaunch(pane, tab({
      agentId, agentKind: kind, agentSessionId: "conversation", cwd: "C:/tab", initialPrompt: "do-not-rerun",
    }), agents);
    expect(launch.launchCommand).toBe(agents.getAgent(agentId)!.command);
    expect(launch.launchArgs).toEqual(args);
    expect(launch.paneCwd).toBe("C:/tab");
    expect(launch.launchEnv).toEqual({
      KEEP: "inherited", MYCMUX_PANE_SESSION_ID: "pty-id", MYCMUX_TAB_ID: "tab-id",
      MYCMUX_AGENT_KIND: kind, MYCMUX_SESSION_ID: "conversation", MYCMUX_RESUME: kind,
    });
  });

  it("uses legacy Claude identities and prefers a complete modern identity", () => {
    const legacy = buildTerminalPaneLaunch(pane, tab({ agentId: "claude-code", claudeSessionId: "legacy" }), agents);
    expect(legacy.savedAgentSession).toEqual({ kind: "claude", sessionId: "legacy" });
    expect(legacy.launchArgs.slice(-2)).toEqual(["--resume", "legacy"]);
    const modern = buildTerminalPaneLaunch(pane, tab({
      agentId: "codex", agentKind: "codex", agentSessionId: "modern", claudeSessionId: "legacy",
    }), agents);
    expect(modern.savedAgentSession).toEqual({ kind: "codex", sessionId: "modern" });
  });

  it("reapplies the tab's collaboration choice on Claude resume without inheriting another tab's choice", () => {
    const flag = { MYCMUX_LAUNCH_CODEX_COLLAB: "1" };
    const saved = tab({ agentId: "claude-code", agentKind: "claude", agentSessionId: "saved-claude" });
    const enabled = buildTerminalPaneLaunch(pane, { ...saved, launchEnv: flag }, agents);
    expect(enabled.launchEnv).toMatchObject({ ...flag, MYCMUX_RESUME: "claude", MYCMUX_SESSION_ID: "saved-claude" });
    expect(enabled.launchArgs).toContain("--resume");
    const legacy = buildTerminalPaneLaunch({ ...pane, launchEnv: flag }, saved, agents);
    expect(legacy.launchEnv).not.toHaveProperty("MYCMUX_LAUNCH_CODEX_COLLAB");
    expect(legacy.launchArgs).toContain("--resume");
  });

  it.each(["MYCMUX_LAUNCH_TARGET", "MYCMUX_HANDOFF", "MYCMUX_RESUME"])(
    "keeps launcher dispatch for %s and suppresses resume env during a handoff", (key) => {
      const launch = buildTerminalPaneLaunch(pane, tab({
        agentId: "codex", agentKind: "codex", agentSessionId: "own-conversation",
        launchEnv: { [key]: "codex", MYCMUX_HANDOFF_PROMPT_FILE: "task.md" },
      }), agents);
      expect(launch.agent).toBe(launcher);
      expect(launch.launchCommand).toBe(launcher.command);
      expect(launch.launchArgs).toEqual(launcher.args);
      expect(launch.launchEnv?.__CMUX_LAUNCHER_DONE).toBe("1");
      if (key === "MYCMUX_HANDOFF") {
        expect(launch.launchEnv).not.toHaveProperty("MYCMUX_RESUME");
        expect(launch.launchEnv).not.toHaveProperty("MYCMUX_SESSION_ID");
      } else {
        expect(launch.launchEnv).toMatchObject({ MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: "own-conversation" });
      }
    },
  );

  it("keeps explicit command argv and empty-tab-env precedence without mutating inputs", () => {
    const source = tab({ commandArgv: ["custom.exe", "--option", "two words"], launchEnv: {}, cwd: "C:/tab" });
    const snapshot = structuredClone({ pane, source, catalog });
    const launch = buildTerminalPaneLaunch(pane, source, agents);
    expect(launch.launchCommand).toBe("custom.exe");
    expect(launch.launchArgs).toEqual(["--option", "two words"]);
    expect(launch.launchEnv).toEqual({ MYCMUX_PANE_SESSION_ID: "pty-id", MYCMUX_TAB_ID: "tab-id" });
    expect({ pane, source, catalog }).toEqual(snapshot);
  });

  it("keeps the default-agent fallback and shell-starter marker", () => {
    for (const agentId of ["missing-agent", "shell-starter"]) {
      const launch = buildTerminalPaneLaunch(pane, tab({ agentId }), agents);
      expect(launch.agent).toBe(launcher);
      expect(launch.launchCommand).toBe(launcher.command);
      expect(launch.launchArgs).toEqual(launcher.args);
      expect(launch.launchEnv?.__CMUX_LAUNCHER_DONE).toBe(agentId === "shell-starter" ? "1" : undefined);
    }
  });
});
