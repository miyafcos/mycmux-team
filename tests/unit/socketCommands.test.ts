import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pane, PaneTab, Workspace } from "../../src/types";
import {
  clampPaneReadLines,
  findPaneBySessionId,
  handleSocketCommand,
  resolveSpawnPlan,
  resolveSpawnPanePlan,
  resolveSpawnTabPlan,
  serializePaneForSocket,
} from "../../src/components/layout/socketCommands";
import { liveTerms } from "../../src/components/terminal/terminalCache";
import { updateBrowserTabTitle } from "../../src/lib/browserTabTitles";
import * as ipc from "../../src/lib/ipc";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { getClosedPaneCount, popClosedPane } from "../../src/stores/closedPaneStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";

describe("resolveSpawnPlan", () => {
  it("starts Cursor with a model and a fresh prompt file without a tracked session", () => {
    const plan = resolveSpawnPlan({ target: "cursor", promptFile: "C:/prompts/task.md", model: "composer-2.5" });
    expect(plan.mode).toBe("prompt");
    expect(plan.launchEnv).toEqual({
      MYCMUX_LAUNCH_TARGET: "cursor", MYCMUX_HANDOFF: "cursor",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:/prompts/task.md", MYCMUX_HANDOFF_LAUNCH_KIND: "new",
      MYCMUX_HANDOFF_FROM_SESSION: "external",
      MYCMUX_LAUNCH_MODEL: "composer-2.5",
    });
    expect(plan.paneOptions.agentKind).toBeUndefined();
    expect(plan.paneOptions.agentSessionId).toBeUndefined();
    for (const promptFile of ["C:/a&b.md", "C:/%PATH%.md", 'C:/a"b.md', "C:/a\nb.md"]) {
      expect(() => resolveSpawnPlan({ target: "cursor", promptFile })).toThrow(/unsupported shell characters/);
    }
    expect(resolveSpawnPlan({ target: "cursor" }).launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "cursor" });
    expect(() => resolveSpawnPlan({ target: "cursor", resumeSessionId: "old" })).toThrow(/tracks sessions/);
    expect(() => resolveSpawnPlan({ target: "cursor", handoffFromSessionId: "old" }, "handoff.md")).toThrow(/tracks sessions/);
  });

  it.each([
    { source: {}, expected: "external" },
    { source: { fromSessionId: "" }, expected: "external" },
    { source: { from_session_id: "   " }, expected: "external" },
    { source: { fromSessionId: "caller-session" }, expected: "caller-session" },
    { source: { from_session_id: "caller-session" }, expected: "caller-session" },
  ])("satisfies the Cursor prompt sanitizer source condition: $source", ({ source, expected }) => {
    const plan = resolveSpawnPlan({
      target: "cursor",
      promptFile: "C:/prompts/task.md",
      ...source,
    });

    expect(plan.launchEnv?.MYCMUX_HANDOFF_FROM_SESSION).toBe(expected);
    expect(plan.launchEnv?.MYCMUX_HANDOFF_FROM_SESSION?.trim()).toBeTruthy();
    expect(plan.paneOptions.launchEnv).toEqual(plan.launchEnv);
  });

  it("builds a generated handoff launch environment", () => {
    const plan = resolveSpawnPlan({
      target: "codex",
      handoffFromSessionId: "source-session",
      handoffFromKind: "claude",
      cwd: "C:\\repo",
      label: "Handoff",
    }, "C:\\handoffs\\task.md");

    expect(plan.mode).toBe("handoff");
    expect(plan.launchEnv).toEqual({
      MYCMUX_AGENT_KIND: "codex",
      MYCMUX_HANDOFF: "codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:\\handoffs\\task.md",
      MYCMUX_HANDOFF_FROM_SESSION: "source-session",
      MYCMUX_HANDOFF_LAUNCH_KIND: "handoff",
      MYCMUX_HANDOFF_FROM: "claude",
    });
    expect(plan.paneOptions).toEqual({
      agentId: "codex",
      agentKind: "codex",
      cwd: "C:\\repo",
      label: "Handoff",
      launchEnv: plan.launchEnv,
    });
  });

  it("omits an empty handoff source kind", () => {
    const plan = resolveSpawnPlan({
      target: "claude",
      handoffFromSessionId: "source-session",
    }, "C:\\handoffs\\task.md");

    expect(plan.launchEnv).not.toHaveProperty("MYCMUX_HANDOFF_FROM");
  });

  it("builds a prompt-file handoff environment", () => {
    const plan = resolveSpawnPlan({
      target: "claude-codex",
      promptFile: "C:\\prompts\\task.md",
      fromSessionId: "external-pane",
      fromKind: "codex",
    });

    expect(plan.mode).toBe("prompt");
    expect(plan.launchEnv).toEqual({
      MYCMUX_AGENT_KIND: "claude-codex",
      MYCMUX_HANDOFF: "claude-codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:\\prompts\\task.md",
      MYCMUX_HANDOFF_FROM_SESSION: "external-pane",
      MYCMUX_HANDOFF_LAUNCH_KIND: "new",
      MYCMUX_HANDOFF_FROM: "codex",
    });
  });

  it("defaults prompt-file source session to external", () => {
    const plan = resolveSpawnPlan({ target: "codex", promptFile: "task.md" });
    expect(plan.launchEnv?.MYCMUX_HANDOFF_FROM_SESSION).toBe("external");
  });

  it("builds a resume environment and pane metadata", () => {
    const plan = resolveSpawnPlan({ target: "claude", resumeSessionId: "resume-id" });

    expect(plan.mode).toBe("resume");
    expect(plan.launchEnv).toEqual({
      MYCMUX_AGENT_KIND: "claude",
      MYCMUX_RESUME: "claude",
      MYCMUX_SESSION_ID: "resume-id",
    });
    expect(plan.paneOptions.agentKind).toBe("claude");
    expect(plan.paneOptions.agentId).toBe("claude-code");
    expect(plan.paneOptions.agentSessionId).toBe("resume-id");
  });

  it("builds a fresh agent launch environment", () => {
    const plan = resolveSpawnPlan({ target: "codex" });
    expect(plan.mode).toBe("launch");
    expect(plan.launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "codex" });
    expect(plan.paneOptions).toMatchObject({ agentId: "codex", agentKind: "codex" });
  });

  it("builds a shell pane without a launch environment", () => {
    const plan = resolveSpawnPlan({ target: "shell" });
    expect(plan.mode).toBe("shell");
    expect(plan.launchEnv).toBeUndefined();
    // Not "shell-starter": that agent runs launcher.sh, which only skips its
    // own menu when launchEnv names a target, and a shell spawn names none.
    expect(plan.paneOptions).toEqual({ agentId: "shell" });
  });

  it("uses handoff before prompt and resume", () => {
    const plan = resolveSpawnPlan({
      target: "codex",
      handoffFromSessionId: "handoff-id",
      promptFile: "prompt.md",
      resumeSessionId: "resume-id",
    }, "generated.md");
    expect(plan.mode).toBe("handoff");
    expect(plan.launchEnv?.MYCMUX_HANDOFF_FROM_SESSION).toBe("handoff-id");
  });

  it("uses prompt before resume", () => {
    const plan = resolveSpawnPlan({
      target: "codex",
      promptFile: "prompt.md",
      resumeSessionId: "resume-id",
    });
    expect(plan.mode).toBe("prompt");
  });

  it("rejects shell prompt modes", () => {
    expect(() => resolveSpawnPlan({ target: "shell", promptFile: "prompt.md" }))
      .toThrow("pane.spawn prompt requires a target mycmux tracks sessions for");
  });

  // agy, hermes, and omp are launcher rows with no session file of their own. They
  // launch like any other agent and are refused by everything that addresses a
  // previous session by id.
  it("launches a catalog agent mycmux keeps no session identity for", () => {
    for (const target of ["hermes", "omp"]) {
      const plan = resolveSpawnPlan({ target });
      expect(plan.mode).toBe("launch");
      expect(plan.launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: target });
      expect(plan.paneOptions).toEqual({ agentId: "shell-starter", launchEnv: plan.launchEnv });
      expect(plan.paneOptions.agentKind).toBeUndefined();
    }
  });

  it("carries Oh My Pi model and thinking level through spawn", () => {
    const plan = resolveSpawnPlan({ target: "omp", model: "openai-codex/gpt-6-sol", effort: "xhigh" });
    expect(plan.launchEnv).toEqual({
      MYCMUX_LAUNCH_TARGET: "omp",
      MYCMUX_LAUNCH_MODEL: "openai-codex/gpt-6-sol",
      MYCMUX_LAUNCH_EFFORT: "xhigh",
    });
    expect(plan.paneOptions.agentKind).toBeUndefined();
  });

  it("refuses to resume a target it keeps no session identity for", () => {
    expect(() => resolveSpawnPlan({ target: "agy", resumeSessionId: "some-id" }))
      .toThrow("pane.spawn resume requires a target mycmux tracks sessions for");
  });

  it("starts agy with a first prompt without a tracked session", () => {
    const plan = resolveSpawnPlan({ target: "agy", promptFile: "C:/prompts/task.md", model: "gemini-4-carbon-high" });
    expect(plan.mode).toBe("prompt");
    expect(plan.launchEnv).toEqual({
      MYCMUX_LAUNCH_TARGET: "agy", MYCMUX_HANDOFF: "agy",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:/prompts/task.md", MYCMUX_HANDOFF_LAUNCH_KIND: "new",
      MYCMUX_HANDOFF_FROM_SESSION: "external",
      MYCMUX_LAUNCH_MODEL: "gemini-4-carbon-high",
    });
    expect(plan.paneOptions).toEqual({ agentId: "shell-starter", launchEnv: plan.launchEnv });
  });

  it("hands a conversation to agy without giving it a session identity", () => {
    const plan = resolveSpawnPlan(
      { target: "agy", handoffFromSessionId: "old", handoffFromKind: "claude" },
      "handoff.md",
    );
    expect(plan.launchEnv).toEqual({
      MYCMUX_LAUNCH_TARGET: "agy", MYCMUX_HANDOFF: "agy",
      MYCMUX_HANDOFF_PROMPT_FILE: "handoff.md", MYCMUX_HANDOFF_FROM: "claude",
      MYCMUX_HANDOFF_FROM_SESSION: "old", MYCMUX_HANDOFF_LAUNCH_KIND: "handoff",
    });
    expect(plan.paneOptions.agentKind).toBeUndefined();
    expect(() => resolveSpawnPlan({ target: "omp", handoffFromSessionId: "old" }, "handoff.md"))
      .toThrow("pane.spawn handoff requires a target mycmux tracks sessions for");
  });

  it("rejects a target the catalog does not offer", () => {
    expect(() => resolveSpawnPlan({ target: "web-chatgpt" }))
      .toThrow("unsupported pane.spawn target: web-chatgpt");
  });

  // The model / effort pair the GUI launcher's spec panel sends. Before this
  // the socket route dropped both, so a phone could pick a model and silently
  // get the default (2026-09-16).
  it("carries the launch spec model and effort", () => {
    const plan = resolveSpawnPlan({ target: "claude", model: "opus", effort: "max" });
    expect(plan.launchEnv).toEqual({
      MYCMUX_LAUNCH_TARGET: "claude",
      MYCMUX_LAUNCH_MODEL: "opus",
      MYCMUX_LAUNCH_EFFORT: "max",
    });
  });

  it("refuses a model that could be read as a flag rather than dropping it", () => {
    expect(() => resolveSpawnPlan({ target: "claude", model: "--dangerously" }))
      .toThrow("pane.spawn model is not a usable value");
  });

  it("forwards the launch spec in a resume", () => {
    const plan = resolveSpawnPlan({ target: "claude", resumeSessionId: "id", model: "opus" });
    expect(plan.launchEnv).toEqual({
      MYCMUX_AGENT_KIND: "claude",
      MYCMUX_RESUME: "claude",
      MYCMUX_SESSION_ID: "id",
      MYCMUX_LAUNCH_MODEL: "opus",
    });
  });

  it("forwards the launch spec through prompt and handoff modes", () => {
    const prompt = resolveSpawnPlan({ target: "claude", promptFile: "task.md", model: "opus", effort: "max" });
    const handoff = resolveSpawnPlan({ target: "codex", handoffFromSessionId: "old", model: "gpt-6-sol", effort: "xhigh" }, "handoff.md");
    expect(prompt.launchEnv).toMatchObject({ MYCMUX_LAUNCH_MODEL: "opus", MYCMUX_LAUNCH_EFFORT: "max" });
    expect(handoff.launchEnv).toMatchObject({ MYCMUX_LAUNCH_MODEL: "gpt-6-sol", MYCMUX_LAUNCH_EFFORT: "xhigh" });
  });

  it("refuses launch specs that cannot reach the target", () => {
    for (const target of ["shell", "web", "hermes"]) {
      expect(() => resolveSpawnPlan({ target, model: "opus" })).toThrow("launch spec is unsupported");
    }
    for (const target of ["codex", "grok"]) {
      expect(() => resolveSpawnPlan({ target, resumeSessionId: "old", effort: "high" }))
        .toThrow("resume is unsupported");
    }
    expect(() => resolveSpawnTabPlan({ commandArgv: ["codex"], model: "gpt-6-sol" }))
      .toThrow("launch spec is unsupported with commandArgv");
    expect(() => resolveSpawnPanePlan({ commandArgv: ["codex"], effort: "high" }))
      .toThrow("launch spec is unsupported with commandArgv");
  });

  it("rejects a missing target", () => {
    expect(() => resolveSpawnPlan({ promptFile: "prompt.md" }))
      .toThrow("pane.spawn requires target");
  });
});

describe("resolveSpawnTabPlan", () => {
  it("builds a one-shot command tab without a launch environment", () => {
    const plan = resolveSpawnTabPlan({
      commandArgv: ["C:\\tasks\\run.cmd", "--result", "result.json"],
      cwd: "C:\\repo",
      label: "One shot",
    });

    expect(plan).toEqual({
      mode: "command",
      paneOptions: {
        agentId: "shell-starter",
        cwd: "C:\\repo",
        label: "One shot",
        commandArgv: ["C:\\tasks\\run.cmd", "--result", "result.json"],
      },
    });
    expect(plan.paneOptions).not.toHaveProperty("launchEnv");
  });

  it("accepts the snake_case command argv alias", () => {
    const plan = resolveSpawnTabPlan({ command_argv: ["cmd.exe", "/c", "run.cmd"] });
    expect(plan.paneOptions.commandArgv).toEqual(["cmd.exe", "/c", "run.cmd"]);
  });

  it("rejects invalid command argv values", () => {
    expect(() => resolveSpawnTabPlan({ commandArgv: [] })).toThrow();
    expect(() => resolveSpawnTabPlan({ commandArgv: ["cmd.exe", 1] })).toThrow();
  });

  // spawn-tab --detach routes to pane.spawn, so a raw-argv agent (the case the
  // detach flag exists for) has to survive that route too.
  it("accepts command argv on the split-pane route as well", () => {
    const plan = resolveSpawnPanePlan({
      commandArgv: ["agy", "-i", "spec"],
      cwd: "C:\\repo",
      label: "agy",
    });
    expect(plan).toEqual({
      mode: "command",
      paneOptions: {
        agentId: "shell-starter",
        cwd: "C:\\repo",
        label: "agy",
        commandArgv: ["agy", "-i", "spec"],
      },
    });
  });

  it("rejects command argv combined with a target on the split-pane route", () => {
    expect(() => resolveSpawnPanePlan({ commandArgv: ["agy"], target: "codex" })).toThrow();
  });

  it("rejects command argv combined with a target", () => {
    expect(() => resolveSpawnTabPlan({ commandArgv: ["cmd.exe"], target: "codex" }))
      .toThrow();
  });

  it("rejects a missing launch form", () => {
    expect(() => resolveSpawnTabPlan({ cwd: "C:\\repo" })).toThrow();
  });

  it("reuses prompt-mode handoff launch semantics", () => {
    const plan = resolveSpawnTabPlan({
      target: "codex",
      prompt_file: "C:\\prompts\\task.md",
      from_session_id: "source-tab",
    });
    expect(plan.mode).toBe("prompt");
    expect(plan.paneOptions.launchEnv).toEqual({
      MYCMUX_AGENT_KIND: "codex",
      MYCMUX_HANDOFF: "codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:\\prompts\\task.md",
      MYCMUX_HANDOFF_FROM_SESSION: "source-tab",
      MYCMUX_HANDOFF_LAUNCH_KIND: "new",
    });
    expect(plan.paneOptions).toMatchObject({ agentId: "codex", agentKind: "codex" });
  });

  it("builds a plain shell tab", () => {
    expect(resolveSpawnTabPlan({ target: "shell" })).toEqual({
      mode: "shell",
      paneOptions: { agentId: "shell" },
    });
  });
});

describe("findPaneBySessionId", () => {
  const paneA = {
    id: "pane-a",
    sessionId: "pane-session-a",
    tabs: [{ id: "tab-a", sessionId: "tab-session-a" }],
  } as Pane;
  const paneB = {
    id: "pane-b",
    sessionId: "pane-session-b",
    tabs: [{ id: "tab-b", sessionId: "tab-session-b" }],
  } as Pane;
  const workspaceA = { id: "workspace-a", panes: [paneA] } as Workspace;
  const workspaceB = { id: "workspace-b", panes: [paneB] } as Workspace;

  it("matches a pane session id", () => {
    expect(findPaneBySessionId([workspaceA], "pane-session-a"))
      .toEqual({ workspace: workspaceA, pane: paneA });
  });

  it("matches a tab session id", () => {
    expect(findPaneBySessionId([workspaceA], "tab-session-a"))
      .toEqual({ workspace: workspaceA, pane: paneA });
  });

  it("searches across workspaces", () => {
    expect(findPaneBySessionId([workspaceA, workspaceB], "tab-session-b"))
      .toEqual({ workspace: workspaceB, pane: paneB });
  });

  it("returns null for a miss", () => {
    expect(findPaneBySessionId([workspaceA, workspaceB], "missing-session")).toBeNull();
  });
});

describe("clampPaneReadLines", () => {
  it("defaults invalid values and clamps the requested range", () => {
    expect(clampPaneReadLines(undefined)).toBe(80);
    expect(clampPaneReadLines(Number.NaN)).toBe(80);
    expect(clampPaneReadLines(0)).toBe(1);
    expect(clampPaneReadLines(25.9)).toBe(25);
    expect(clampPaneReadLines(401)).toBe(400);
  });
});

function socketWorkspace(
  id: string,
  name: string,
  paneId: string,
  tabs: PaneTab[],
): Workspace {
  return {
    id,
    name,
    gridTemplateId: "1x1",
    status: "running",
    createdAt: 1,
    panes: [{
      id: paneId,
      agentId: tabs[0].agentId,
      sessionId: tabs[0].sessionId,
      tabs,
      activeTabId: tabs[0].id,
    }],
  };
}

function socketPane(paneId: string): Pane {
  const tab: PaneTab = {
    id: `tab-${paneId}`,
    sessionId: `session-${paneId}`,
    agentId: "shell-starter",
    type: "terminal",
  };
  return {
    id: paneId,
    agentId: tab.agentId,
    sessionId: tab.sessionId,
    tabs: [tab],
    activeTabId: tab.id,
  };
}

function socketLayoutWorkspace(splitColumns: string[][]): Workspace {
  return {
    id: "workspace-layout",
    name: "Workspace Layout",
    gridTemplateId: "1x1",
    status: "running",
    createdAt: 1,
    panes: ["pane-a", "pane-b", "pane-c"].map(socketPane),
    splitColumns,
  };
}

describe("pane socket responses", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    while (popClosedPane()) {
      // Keep undo-history assertions isolated between socket tests.
    }
    useWorkspaceListStore.setState({
      workspaces: [],
      activeWorkspaceId: null,
      lastActivePaneByWorkspace: {},
    });
    useUiStore.setState({ activePaneId: null });
    usePaneMetadataStore.setState({ metadata: {}, lastLog: {} });
    liveTerms.clear();
    useSettingsStore.setState({ declaredLaunchEnabled: false });
  });

  it("routes Grok through the normal launcher environment", () => {
    const plan = resolveSpawnPlan({ target: "grok" });
    expect(plan.mode).toBe("launch");
    expect(plan.launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "grok" });
    expect(plan.paneOptions).toMatchObject({ agentId: "grok", agentKind: "grok" });
  });

  it("fails closed when declared launch is disabled without mutating its tab", async () => {
    const declared: PaneTab = { id: "declared", sessionId: "declared-session", agentId: "shell-starter", type: "terminal", lifecycle: "declared" };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [declared]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    await expect(handleSocketCommand("pane.launch_declared", { tabId: declared.id, requestId: "flag-off" }))
      .resolves.toEqual({ ok: false, reason: "flag-disabled" });
    expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0].tabs[0].lifecycle).toBe("declared");

    useSettingsStore.setState({ declaredLaunchEnabled: true });
    await expect(handleSocketCommand("pane.launch_declared", { tabId: declared.id, requestId: "flag-off" }))
      .resolves.toEqual({
        ok: true,
        tabId: declared.id,
        sessionId: declared.sessionId,
        pending: false,
      });
  });

  it("launches one declared tab once for three concurrent requests with the same requestId", async () => {
    const declared: PaneTab = { id: "declared-once", sessionId: "declared-once-session", agentId: "shell-starter", type: "terminal", lifecycle: "declared", declaredTarget: "codex", declaredPrompt: "inspect" };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [declared]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    useSettingsStore.setState({ declaredLaunchEnabled: true });
    const launch = () => handleSocketCommand("pane.launch_declared", { tabId: declared.id, requestId: "once" });

    await expect(Promise.all([launch(), launch(), launch()])).resolves.toEqual([
      { ok: true, tabId: declared.id, sessionId: declared.sessionId, pending: false },
      { ok: true, tabId: declared.id, sessionId: declared.sessionId, pending: false },
      { ok: true, tabId: declared.id, sessionId: declared.sessionId, pending: false },
    ]);
    const launched = useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0].tabs[0];
    expect(launched).toMatchObject({ agentId: "codex", agentKind: "codex", initialPrompt: "inspect" });
    expect(launched.lifecycle).toBeUndefined();
  });

  it("drops rejected launch requests from the idempotency cache so they can retry", async () => {
    const declared: PaneTab = {
      id: "declared-retry",
      sessionId: "declared-retry-session",
      agentId: "shell-starter",
      type: "terminal",
      lifecycle: "declared",
    };
    const workspace = socketWorkspace("workspace-retry", "Workspace Retry", "pane-retry", [declared]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    useSettingsStore.setState({ declaredLaunchEnabled: true });
    const launchSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "launchDeclaredTab")
      .mockImplementationOnce(() => {
        throw new Error("transient launch failure");
      });

    await expect(handleSocketCommand("pane.launch_declared", {
      tabId: declared.id,
      requestId: "retry-after-rejection",
    })).rejects.toThrow("transient launch failure");
    await expect(handleSocketCommand("pane.launch_declared", {
      tabId: declared.id,
      requestId: "retry-after-rejection",
    })).resolves.toMatchObject({ ok: true, tabId: declared.id, pending: false });
    expect(launchSpy).toHaveBeenCalledTimes(2);
    launchSpy.mockRestore();
  });

  it("distinguishes missing and ordinary tabs and marks inactive-workspace launches pending", async () => {
    const ordinary: PaneTab = {
      id: "ordinary",
      sessionId: "ordinary-session",
      agentId: "shell-starter",
      type: "terminal",
    };
    const declared: PaneTab = {
      id: "declared-background",
      sessionId: "declared-background-session",
      agentId: "shell-starter",
      type: "terminal",
      lifecycle: "declared",
    };
    const active = socketWorkspace("workspace-active", "Active", "pane-active", [ordinary]);
    const background = socketWorkspace("workspace-background", "Background", "pane-background", [declared]);
    useWorkspaceListStore.setState({ workspaces: [active, background], activeWorkspaceId: active.id });
    useSettingsStore.setState({ declaredLaunchEnabled: true });

    await expect(handleSocketCommand("pane.launch_declared", {
      tabId: "missing",
      requestId: "not-found",
    })).resolves.toEqual({ ok: false, reason: "not-found" });
    await expect(handleSocketCommand("pane.launch_declared", {
      tabId: ordinary.id,
      requestId: "not-declared",
    })).resolves.toEqual({ ok: false, reason: "not-declared" });
    await expect(handleSocketCommand("pane.launch_declared", {
      tabId: declared.id,
      requestId: "background-pending",
    })).resolves.toEqual({
      ok: true,
      tabId: declared.id,
      sessionId: declared.sessionId,
      pending: true,
    });
  });

  it("launches a poisoned declaration only through the explicit safe allowlist", () => {
    const declared: PaneTab = {
      id: "declared-poison",
      sessionId: "declared-poison-session",
      agentId: "shell-starter",
      type: "terminal",
      lifecycle: "declared",
      declaredTarget: "claude",
      declaredPrompt: "fresh prompt",
      claudeSessionId: "sibling-claude",
      agentKind: "codex",
      agentSessionId: "sibling-agent",
      suppressedAgentSessions: [{ agentKind: "claude", agentSessionId: "sibling-suppressed" }],
      terminalSnapshot: ["resume sibling"],
      launchEnv: { MYCMUX_RESUME: "claude", MYCMUX_SESSION_ID: "sibling-claude" },
    };
    const workspace = socketWorkspace("workspace-safe", "Safe", "pane-safe", [declared]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    const launched = useWorkspaceLayoutStore.getState().launchDeclaredTab(
      workspace.id,
      workspace.panes[0].id,
      declared.id,
    )!;

    expect(launched).toMatchObject({
      id: declared.id,
      sessionId: declared.sessionId,
      agentId: "claude-code",
      agentKind: "claude",
      initialPrompt: "fresh prompt",
    });
    expect(launched).not.toHaveProperty("lifecycle");
    expect(launched.claudeSessionId).toBeUndefined();
    expect(launched.agentSessionId).toBeUndefined();
    expect(launched.suppressedAgentSessions).toBeUndefined();
    expect(launched.terminalSnapshot).toBeUndefined();
    // Empty rather than absent, so the tab never falls back to the pane's env.
    expect(launched.launchEnv).toEqual({});
  });

  function launchDeclaredInSeat(declaredTarget: string, declaredPrompt?: string) {
    const declared: PaneTab = {
      id: "declared-seat", sessionId: "declared-seat-session", agentId: "claude-code", type: "terminal",
      lifecycle: "declared", declaredTarget, declaredPrompt,
    };
    const workspace = socketWorkspace("workspace-seat", "Seat", "pane-seat", [declared]);
    workspace.panes[0].launchEnv = {
      MYCMUX_LAUNCH_TARGET: "claude", MYCMUX_HANDOFF: "claude", MYCMUX_HANDOFF_PROMPT_FILE: "parent.md",
      MYCMUX_HANDOFF_FROM_SESSION: "parent", KEEP_SETTING: "kept",
    };
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    return useWorkspaceLayoutStore.getState().launchDeclaredTab(workspace.id, "pane-seat", declared.id);
  }

  it.each(["claude", "codex"])("launches a declared %s tab without the pane's launch env", (target) => {
    const launched = launchDeclaredInSeat(target, "inspect")!;
    expect(launched).toMatchObject({ agentKind: target, initialPrompt: "inspect" });
    expect(launched.launchEnv).toEqual({ KEEP_SETTING: "kept" });
  });

  it.each([
    ["grok", { MYCMUX_AGENT_KIND: "grok" }, "grok"],
    ["claude-codex", { MYCMUX_AGENT_KIND: "claude-codex" }, "claude-codex"],
    ["agy", {}, undefined],
  ])("starts a declared %s tab through the launcher with its prompt", (target, identity, agentKind) => {
    const launched = launchDeclaredInSeat(target, "inspect")!;
    expect(launched.agentId).toBe("shell-starter");
    expect(launched.agentKind).toBe(agentKind);
    expect(launched.initialPrompt).toBeUndefined();
    expect(launched.launchEnv).toEqual({
      KEEP_SETTING: "kept", ...identity,
      MYCMUX_LAUNCH_TARGET: target, MYCMUX_HANDOFF: target, MYCMUX_HANDOFF_PROMPT_TEXT: "inspect",
      MYCMUX_HANDOFF_FROM_SESSION: "external", MYCMUX_HANDOFF_LAUNCH_KIND: "new",
    });
  });

  it("starts a declared tab without a prompt as a plain launch", () => {
    expect(launchDeclaredInSeat("agy")!.launchEnv).toEqual({ KEEP_SETTING: "kept", MYCMUX_LAUNCH_TARGET: "agy" });
  });

  it("never opens the pane's own CLI for a target it cannot launch", async () => {
    useSettingsStore.setState({ declaredLaunchEnabled: true });
    expect(launchDeclaredInSeat("omp", "inspect")).toBeNull();
    await expect(handleSocketCommand("pane.launch_declared", { tabId: "declared-seat", requestId: "omp" }))
      .resolves.toEqual({ ok: false, reason: "unsupported-target" });
    await expect(handleSocketCommand("pane.declare_tab", { paneId: "pane-seat", label: "Later", declaredTarget: "omp" }))
      .rejects.toThrow("unsupported pane.declare_tab target: omp");
  });

  it("serializes declared lifecycle and target over the socket", () => {
    const declared: PaneTab = {
      id: "declared-serialized",
      sessionId: "declared-serialized-session",
      agentId: "shell-starter",
      type: "terminal",
      lifecycle: "declared",
      declaredTarget: "codex",
    };
    const workspace = socketWorkspace("workspace-serialized", "Serialized", "pane-serialized", [declared]);

    const serialized = serializePaneForSocket(workspace.panes[0], {
      activeSessionId: null,
      metadata: {},
      processMetadata: {},
      processMetadataAvailable: true,
      lastOutputBySession: {},
      isTerminalMounted: () => false,
    });

    expect(serialized.tabs[0]).toMatchObject({
      lifecycle: "declared",
      declaredTarget: "codex",
    });
  });

  it("closes declared tabs in one layout replacement without creating PTY cleanup work", async () => {
    const tabs: PaneTab[] = [0, 1, 2].map((index) => ({
      id: `declared-close-${index}`, sessionId: `declared-close-session-${index}`, agentId: "shell-starter", type: "terminal", lifecycle: "declared",
    }));
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tabs[0]]);
    workspace.panes = tabs.map((tab, index) => ({
      id: `pane-${index}`,
      agentId: tab.agentId,
      sessionId: tab.sessionId,
      tabs: [tab],
      activeTabId: tab.id,
    }));
    workspace.splitColumns = [["pane-0"], ["pane-1"], ["pane-2"]];
    workspace.columnWidths = [20, 30, 50];
    workspace.rowHeightsPerCol = [[100], [100], [100]];
    const replace = vi.spyOn(useWorkspaceListStore.getState(), "_replaceWorkspaces");
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    const result = await handleSocketCommand("pane.close_tabs", { tabIds: tabs.map((tab) => tab.id) }) as {
      closed: string[];
      skipped: string[];
      removedPanes: string[];
      retainedEmptyPanes: string[];
      removedColumns: number;
      affectedWorkspaces: string[];
      staleRevision: boolean;
      victims: unknown[];
    };
    expect(result).toEqual({
      moved: [],
      closed: tabs.map((tab) => tab.id),
      skipped: [],
      removedPanes: ["pane-0", "pane-1", "pane-2"],
      retainedEmptyPanes: [],
      removedColumns: 3,
      affectedWorkspaces: [workspace.id],
      staleRevision: false,
      victims: [],
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(useWorkspaceListStore.getState().workspaces).toEqual([]);
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBeNull();
    // A tab that never started has nothing to reopen.
    expect(getClosedPaneCount()).toBe(0);
    replace.mockRestore();
  });

  it("rejects closing every tab in the last pane without mutation or undo entries", async () => {
    const tabs: PaneTab[] = ["a", "b"].map((id) => ({
      id,
      sessionId: `session-${id}`,
      agentId: "shell-starter",
      type: "terminal",
      lifecycle: "declared",
    }));
    const workspace = socketWorkspace("workspace-last", "Last", "pane-last", tabs);
    const replace = vi.spyOn(useWorkspaceListStore.getState(), "_replaceWorkspaces");
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    await expect(handleSocketCommand("pane.close_tabs", {
      tabIds: tabs.map((tab) => tab.id),
    })).rejects.toThrow("refusing to close the last tab of the last pane");
    expect(replace).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0].tabs).toHaveLength(2);
    expect(getClosedPaneCount()).toBe(0);
    replace.mockRestore();
  });

  it("reports live victims and bumps focus once when a focused session is killed", async () => {
    vi.spyOn(ipc, "killSession").mockResolvedValue(undefined);
    const focused: PaneTab = {
      id: "focused-tab",
      sessionId: "focused-session",
      agentId: "claude-code",
      label: "Focused agent",
      type: "terminal",
      agentKind: "claude",
    };
    const keeper: PaneTab = {
      id: "keeper-tab",
      sessionId: "keeper-session",
      agentId: "shell-starter",
      type: "terminal",
      lifecycle: "declared",
    };
    const workspace = socketWorkspace("workspace-focus", "Focus", "pane-focused", [focused]);
    workspace.panes.push({
      id: "pane-keeper",
      agentId: keeper.agentId,
      sessionId: keeper.sessionId,
      tabs: [keeper],
      activeTabId: keeper.id,
    });
    workspace.splitColumns = [["pane-focused"], ["pane-keeper"]];
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    useUiStore.setState({ activePaneId: focused.sessionId, focusRevision: 7 });

    const result = await handleSocketCommand("pane.close_tabs", { tabIds: [focused.id] }) as {
      victims: Array<{ sessionId: string; label: string; reason: string }>;
    };

    expect(result.victims).toEqual([{
      sessionId: focused.sessionId,
      label: "Focused agent",
      reason: "agent",
    }]);
    expect(useUiStore.getState().focusRevision).toBe(8);
    expect(getClosedPaneCount()).toBe(1);
  });

  it("exposes tab identities, status freshness, and the active session", async () => {
    const liveTab: PaneTab = {
      id: "tab-live",
      sessionId: "session-live",
      agentId: "shell-starter",
      type: "terminal",
      claudeSessionId: "claude-session",
      agentKind: "claude",
      agentSessionId: "agent-session",
      lastProcess: "claude.exe",
    };
    const staleTab: PaneTab = {
      id: "tab-stale",
      sessionId: "session-stale",
      agentId: "shell-starter",
      type: "terminal",
    };
    const workspace = socketWorkspace(
      "workspace-a",
      "Workspace A",
      "pane-a",
      [liveTab, staleTab],
    );
    useWorkspaceListStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
    });
    useUiStore.setState({ activePaneId: staleTab.sessionId });
    usePaneMetadataStore.setState({
      metadata: {
        [liveTab.sessionId]: { agentStatus: "waiting", agentStatusAt: 123 },
        [staleTab.sessionId]: { processIsShell: false, agentStatusAt: 456 },
      },
    });
    useSessionAttentionStore.setState({ seatBySession: {
      [liveTab.sessionId]: sampleSeat("needs_answer", { since: 789 }),
    } });
    liveTerms.set(liveTab.sessionId, {} as never);

    const result = await handleSocketCommand("pane.list", {}) as {
      activePaneId: string | null;
      activeSessionId: string | null;
      splitColumns: string[][];
      columnWidths: number[];
      rowHeightsPerCol: number[][];
      gridTemplateId: string;
      panes: Array<{
        active: boolean;
        tabs: Array<Record<string, unknown>>;
      }>;
    };

    expect(result.activePaneId).toBe(staleTab.sessionId);
    expect(result.activeSessionId).toBe(staleTab.sessionId);
    expect(result.splitColumns).toEqual([["pane-a"]]);
    expect(result.columnWidths).toEqual([1]);
    expect(result.rowHeightsPerCol).toEqual([[1]]);
    expect(result.gridTemplateId).toBe("1x1");
    expect(result.panes[0].active).toBe(true);
    expect(result.panes[0].tabs[0]).toMatchObject({
      sessionId: liveTab.sessionId,
      claudeSessionId: "claude-session",
      agentSessionId: "agent-session",
      lastProcess: "claude.exe",
      agentStatus: "waiting",
      agentStatusAt: 789,
      agentStatusStale: false,
      lastOutputAt: null,
    });
    expect(result.panes[0].tabs[1]).toMatchObject({
      sessionId: staleTab.sessionId,
      agentStatus: null,
      agentStatusAt: null,
      agentStatusStale: true,
      lastOutputAt: null,
    });
  });

  it("serializes process evidence independently from xterm visibility", () => {
    const tab: PaneTab = {
      id: "tab-background",
      sessionId: "session-background",
      agentId: "shell-starter",
      type: "terminal",
    };
    const workspace = socketWorkspace(
      "workspace-a",
      "Workspace A",
      "pane-a",
      [tab],
    );

    const serialized = serializePaneForSocket(workspace.panes[0], {
      activeSessionId: null,
      metadata: {},
      processMetadata: {
        [tab.sessionId]: {
          session_id: tab.sessionId,
          cwd: "C:\\repo",
          process_name: "codex.exe",
          process_status: "working",
          process_status_at: 1234,
          agent_active: true,
        },
      },
      processMetadataAvailable: true,
      lastOutputBySession: { [tab.sessionId]: 5678 },
      isTerminalMounted: () => false,
    });

    expect(serialized.tabs[0]).toMatchObject({
      processStatus: "working",
      processStatusAt: 1234,
      lastOutputAt: 5678,
      processStatusReason: null,
      screenStatus: null,
      screenStatusAt: null,
      screenObserved: false,
    });
  });

  it("does not synthesize a process timestamp for a fresh monitor baseline", () => {
    const tab: PaneTab = {
      id: "tab-background",
      sessionId: "session-background",
      agentId: "shell-starter",
      type: "terminal",
    };
    const workspace = socketWorkspace(
      "workspace-a",
      "Workspace A",
      "pane-a",
      [tab],
    );

    const serialized = serializePaneForSocket(workspace.panes[0], {
      activeSessionId: null,
      metadata: {},
      processMetadata: {
        [tab.sessionId]: {
          session_id: tab.sessionId,
          cwd: "C:\\repo",
          process_name: "codex.exe",
          process_status: "working",
          agent_active: true,
        },
      },
      processMetadataAvailable: true,
      lastOutputBySession: {},
      isTerminalMounted: () => false,
    });

    expect(serialized.tabs[0]).toMatchObject({
      processStatus: "working",
      processStatusAt: null,
      lastOutputAt: null,
      processStatusReason: null,
      screenObserved: false,
    });
  });

  it("reports an idle process status for a live shell tab", () => {
    const tab: PaneTab = {
      id: "tab-shell",
      sessionId: "session-shell",
      agentId: "shell-starter",
      type: "terminal",
    };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);

    const serialized = serializePaneForSocket(workspace.panes[0], {
      activeSessionId: null,
      metadata: {},
      processMetadata: {
        [tab.sessionId]: {
          session_id: tab.sessionId,
          cwd: "C:\\repo",
          process_name: "pwsh.exe",
          process_status: "idle",
          process_status_at: 4321,
          agent_active: false,
        },
      },
      processMetadataAvailable: true,
      lastOutputBySession: {},
      isTerminalMounted: () => false,
    });

    expect(serialized.tabs[0]).toMatchObject({
      processStatus: "idle",
      processStatusAt: 4321,
      lastOutputAt: null,
      processStatusReason: null,
    });
  });

  it("explains a saved terminal tab that has no live PTY session", () => {
    const tab: PaneTab = {
      id: "tab-cold",
      sessionId: "session-cold",
      agentId: "codex",
      agentKind: "codex",
      type: "terminal",
    };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);

    const serialized = serializePaneForSocket(workspace.panes[0], {
      activeSessionId: null,
      metadata: {},
      processMetadata: {},
      processMetadataAvailable: true,
      lastOutputBySession: {},
      isTerminalMounted: () => false,
    });

    expect(serialized.tabs[0]).toMatchObject({
      processStatus: null,
      processStatusAt: null,
      lastOutputAt: null,
      processStatusReason: "no_live_pty_session",
    });
  });

  it("distinguishes an unavailable process snapshot from a cold tab", () => {
    const tab: PaneTab = {
      id: "tab-unknown",
      sessionId: "session-unknown",
      agentId: "shell-starter",
      type: "terminal",
    };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);

    const serialized = serializePaneForSocket(workspace.panes[0], {
      activeSessionId: null,
      metadata: {},
      processMetadata: {},
      processMetadataAvailable: false,
      lastOutputBySession: {},
      isTerminalMounted: () => false,
    });

    expect(serialized.tabs[0]).toMatchObject({
      processStatus: null,
      processStatusAt: null,
      lastOutputAt: null,
      processStatusReason: "snapshot_unavailable",
    });
  });

  it("lists the current browser title only for unnamed tabs without changing their layout", async () => {
    const web: PaneTab = { id: "web", sessionId: "web", agentId: "shell", type: "web", presetId: "browser", label: "ブラウザ" };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [
      web,
      { ...web, id: "named", sessionId: "named", displayName: "資料" },
      { ...web, id: "typed", sessionId: "typed", label: "目次", labelSource: "user" },
    ]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    const { layoutRevision } = useWorkspaceListStore.getState();
    try {
      for (const title of ["手引き", "次のページ"]) {
        for (const tab of workspace.panes[0].tabs) updateBrowserTabTitle(tab.id, title);
        expect(await handleSocketCommand("pane.list", {})).toMatchObject({
          panes: [{ tabs: [
            { label: "ブラウザ", display_name: title },
            { display_name: "資料" },
            { label: "目次", display_name: null },
          ] }],
        });
        expect(useWorkspaceListStore.getState().layoutRevision).toBe(layoutRevision);
        expect(web.displayName).toBeUndefined();
      }
      const fragments = vi.spyOn(ipc, "getWindowFragments").mockResolvedValueOnce([{
        window_label: "mycmux-w2",
        workspaces: [{
          id: "peer", name: "Peer", grid_template_id: "1x1", created_at: 1,
          panes: [{ pane_id: "p", agent_id: "shell", label: null, tabs: [{
            tab_id: "remote", session_id: "remote", agent_id: "shell", type: "web", preset_id: "browser",
            label: "ブラウザ", display_name: "索引",
          }] }],
        }],
      }]);
      const all = await handleSocketCommand("pane.list_all", {}) as { panes: Array<{ tabs: unknown[] }> };
      expect(fragments).toHaveBeenCalledWith("pane.list_all");
      expect(all.panes[1].tabs[0]).toMatchObject({ label: "ブラウザ", display_name: "索引" });
    } finally {
      for (const tab of workspace.panes[0].tabs) usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    }
  });

  it("returns stored layout metrics when they match the normalized layout", async () => {
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [{
      id: "tab-a",
      sessionId: "session-a",
      agentId: "shell-starter",
      type: "terminal",
    }]);
    workspace.splitColumns = [["pane-a"]];
    workspace.columnWidths = [2.5];
    workspace.rowHeightsPerCol = [[3.5]];
    useWorkspaceListStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
    });

    const result = await handleSocketCommand("pane.list", {}) as {
      splitColumns: string[][];
      columnWidths: number[];
      rowHeightsPerCol: number[][];
      gridTemplateId: string;
    };

    expect(result).toMatchObject({
      splitColumns: [["pane-a"]],
      columnWidths: [2.5],
      rowHeightsPerCol: [[3.5]],
      gridTemplateId: "1x1",
    });
  });

  it("lists panes across every workspace with their owning workspace", async () => {
    vi.spyOn(ipc, "getWindowFragments").mockResolvedValueOnce([]);
    const workspaceA = socketWorkspace("workspace-a", "Workspace A", "pane-a", [{
      id: "tab-a",
      sessionId: "session-a",
      agentId: "shell-starter",
      type: "terminal",
    }]);
    const workspaceB = socketWorkspace("workspace-b", "Workspace B", "pane-b", [{
      id: "tab-b",
      sessionId: "session-b",
      agentId: "shell-starter",
      type: "terminal",
    }]);
    workspaceA.splitColumns = [["pane-a"]];
    workspaceA.columnWidths = [2];
    workspaceA.rowHeightsPerCol = [[3]];
    useWorkspaceListStore.setState({
      workspaces: [workspaceA, workspaceB],
      activeWorkspaceId: workspaceB.id,
    });
    useUiStore.setState({ activePaneId: "session-b" });

    const result = await handleSocketCommand("pane.list_all", {}) as {
      activeWorkspaceId: string | null;
      workspaces: Array<{
        workspaceId: string;
        workspaceName: string;
        splitColumns: string[][];
        columnWidths: number[];
        rowHeightsPerCol: number[][];
        gridTemplateId: string;
      }>;
      panes: Array<{
        workspaceId: string;
        workspaceName: string;
        active: boolean;
        tabs: Array<{ sessionId: string; lastOutputAt: number | null }>;
      }>;
    };

    expect(result.activeWorkspaceId).toBe(workspaceB.id);
    expect(result.workspaces).toEqual([
      {
        workspaceId: "workspace-a",
        workspaceName: "Workspace A",
        zoomedPaneId: null,
        splitColumns: [["pane-a"]],
        columnWidths: [2],
        rowHeightsPerCol: [[3]],
        gridTemplateId: "1x1",
      },
      {
        workspaceId: "workspace-b",
        workspaceName: "Workspace B",
        zoomedPaneId: null,
        splitColumns: [["pane-b"]],
        columnWidths: [1],
        rowHeightsPerCol: [[1]],
        gridTemplateId: "1x1",
      },
    ]);
    expect(result.panes.map((pane) => [pane.workspaceId, pane.workspaceName])).toEqual([
      ["workspace-a", "Workspace A"],
      ["workspace-b", "Workspace B"],
    ]);
    expect(result.panes.map((pane) => pane.tabs[0].sessionId)).toEqual([
      "session-a",
      "session-b",
    ]);
    expect(result.panes.map((pane) => pane.tabs[0].lastOutputAt)).toEqual([null, null]);
    expect(result.panes.map((pane) => pane.active)).toEqual([false, true]);
  });

  it("renames a tab by session without changing the active session", async () => {
    const firstTab: PaneTab = {
      id: "tab-a",
      sessionId: "session-a",
      agentId: "shell-starter",
      type: "terminal",
    };
    const secondTab: PaneTab = {
      id: "tab-b",
      sessionId: "session-b",
      agentId: "shell-starter",
      type: "terminal",
    };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [firstTab, secondTab]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    const result = await handleSocketCommand("pane.rename_tab", {
      sessionId: secondTab.sessionId,
      label: "  Review notes  ",
    });

    expect(result).toEqual({
      workspaceId: workspace.id,
      paneId: workspace.panes[0].id,
      tabId: secondTab.id,
      sessionId: secondTab.sessionId,
      label: "Review notes",
    });
    const storedPane = useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0];
    expect(storedPane.activeTabId).toBe(firstTab.id);
    expect(storedPane.sessionId).toBe(firstTab.sessionId);
    expect(storedPane.tabs.map((tab) => tab.label)).toEqual([undefined, "Review notes"]);
  });

  it.each([["ai", "ai"], [undefined, "user"]])("takes a rename marked %s as a %s name", async (source, expected) => {
    const tab: PaneTab = { id: "tab-a", sessionId: "session-a", agentId: "shell-starter", type: "terminal" };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    await handleSocketCommand("pane.rename_tab", { sessionId: tab.sessionId, label: "Review notes", source });
    expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0].tabs[0].labelSource).toBe(expected);
  });

  it.each(["screen", "phone"])("protects a %s label from both agent rename and clear", async source => {
    const tab: PaneTab = { id: "tab-a", sessionId: "session-a", agentId: "shell-starter", type: "terminal" };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    const personal = "自分で付けた名前";
    if (source === "screen") {
      useWorkspaceLayoutStore.getState().setTabLabel(workspace.id, "pane-a", tab.id, personal);
    } else {
      await handleSocketCommand("pane.rename_tab", { sessionId: tab.sessionId, label: personal });
    }
    const before = useWorkspaceListStore.getState().getWorkspace(workspace.id)!;
    expect(before.panes[0].tabs[0]).toMatchObject({ label: personal, labelSource: "user" });
    const save = vi.spyOn(ipc, "saveTabNames").mockResolvedValue({});
    for (const label of ["国語の動画直し", ""]) {
      await expect(handleSocketCommand("pane.rename_tab", { sessionId: tab.sessionId, label, source: "ai" }))
        .resolves.toMatchObject({ label: personal });
      expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)).toBe(before);
      expect(save).not.toHaveBeenCalled();
    }
  });

  it("keeps a CLI title sent as a launch label eligible for automatic naming", async () => {
    const tab: PaneTab = { id: "tab-a", sessionId: "session-a", agentId: "shell-starter", type: "terminal" };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    vi.spyOn(ipc, "createSession").mockResolvedValue(undefined);
    const label = "国語の動画直し";
    await handleSocketCommand("pane.spawn_tab", { target: "codex", anchorSessionId: tab.sessionId, label });
    const child = useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0].tabs[1];
    expect(child).toMatchObject({ label, labelSource: "launch" });
    const { commandName } = await import("../../src/lib/tabNames");
    expect(commandName(child)).toBe(label);
  });

  it("clears an explicit tab label when rename receives an empty string", async () => {
    const tab: PaneTab = {
      id: "tab-a",
      sessionId: "session-a",
      agentId: "shell-starter",
      type: "terminal",
      label: "Explicit",
    };
    const workspace = socketWorkspace("workspace-a", "Workspace A", "pane-a", [tab]);
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });

    await expect(handleSocketCommand("pane.rename_tab", { sessionId: tab.sessionId, label: "" })).resolves.toMatchObject({ label: null });
    expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)!.panes[0].tabs[0].label).toBeUndefined();
  });

  it("rejects rename requests that do not identify a known session", async () => {
    await expect(handleSocketCommand("pane.rename_tab", { label: "Name" })).rejects.toThrow("pane.rename_tab requires sessionId");
    await expect(handleSocketCommand("pane.rename_tab", { sessionId: "missing", label: "Name" })).rejects.toThrow("pane.rename_tab session not found");
  });

  it("moves a pane by session through normalized columns without replacing the pane", async () => {
    const workspace = socketLayoutWorkspace([
      ["pane-a", "ghost"],
      [],
      ["pane-b", "pane-a"],
      ["pane-c"],
    ]);
    const originalPane = workspace.panes[1];
    useWorkspaceListStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
    });

    const result = await handleSocketCommand("pane.move", {
      sessionId: "session-pane-b",
      toColumn: 0,
      toRow: 0,
    }) as { workspaceId: string; paneId: string; splitColumns: string[][] };

    expect(result).toEqual({
      workspaceId: workspace.id,
      paneId: "pane-b",
      splitColumns: [["pane-b", "pane-a"], ["pane-c"]],
    });
    const stored = useWorkspaceListStore.getState().getWorkspace(workspace.id)!;
    expect(stored.panes.find((pane) => pane.id === "pane-b")).toBe(originalPane);
    expect(stored.panes.find((pane) => pane.id === "pane-b")?.sessionId)
      .toBe("session-pane-b");
  });

  it("appends an out-of-range row to the selected column", async () => {
    const workspace = socketLayoutWorkspace([["pane-a", "pane-b"], ["pane-c"]]);
    useWorkspaceListStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
    });

    const result = await handleSocketCommand("pane.move", {
      paneId: "pane-a",
      toColumn: 1,
      toRow: 99,
    }) as { splitColumns: string[][] };

    expect(result.splitColumns).toEqual([["pane-b"], ["pane-c", "pane-a"]]);
  });

  it("appends a column that is out of range after collapsing the empty source column", async () => {
    const workspace = socketLayoutWorkspace([["pane-a"], ["pane-b", "pane-c"]]);
    useWorkspaceListStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
    });

    const result = await handleSocketCommand("pane.move", {
      sessionId: "session-pane-a",
      toColumn: 1,
      toRow: 99,
    }) as { splitColumns: string[][] };

    expect(result.splitColumns).toEqual([["pane-b", "pane-c"], ["pane-a"]]);
  });
});
