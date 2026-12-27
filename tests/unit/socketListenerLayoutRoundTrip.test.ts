import { beforeEach, describe, expect, it, vi } from "vitest";

const terminalMocks = vi.hoisted(() => ({
  hasTerminalBuffer: vi.fn(() => false),
  getTerminalWriteCounter: vi.fn(() => 0),
  getTerminalBufferLines: vi.fn((): string[] => []),
}));
const turnMarkMocks = vi.hoisted(() => ({
  getTurnMarkPersistSnapshot: vi.fn(() => null as Array<{
    label: string;
    at: number;
    lines_from_bottom: number;
  }> | null),
}));

vi.mock("../../src/components/terminal/XTermWrapper", () => terminalMocks);
vi.mock("../../src/components/terminal/terminalTurnMarkers", () => ({
  capTurnMarkPersistSnapshots: <T>(marks: T[]) => marks,
  getTurnMarkPersistSnapshot: turnMarkMocks.getTurnMarkPersistSnapshot,
}));

import {
  applyMappingsToConfig,
  bindPersistRequestData,
  serializePersistentWorkspaceSet,
  dedupeAgentSessionsInConfigs,
  toConfig,
} from "../../src/components/layout/SocketListener";
import { capturePersistRequestSnapshot } from "../../src/lib/workspacePersistenceCoordinator";
import { persistentLayoutProjection, persistentLayoutSignature } from "../../src/lib/persistentLayoutProjection";
import { getAgent, getDefaultAgent } from "../../src/lib/agents";
import { buildTerminalPaneLaunch } from "../../src/lib/terminalPaneLaunch";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import type { Pane, PaneTab, Workspace } from "../../src/types";

function tab(id: string, type: PaneTab["type"] = "terminal"): PaneTab {
  return { id, sessionId: `session-${id}`, agentId: "claude-code", type };
}

function pane(id: string, type: PaneTab["type"] = "terminal"): Pane {
  const activeTab = tab(`tab-${id}`, type);
  return {
    id,
    agentId: activeTab.agentId,
    sessionId: activeTab.sessionId,
    tabs: [activeTab],
    activeTabId: activeTab.id,
  };
}

function workspace(
  panes: Pane[],
  splitColumns: string[][],
  columnWidths: number[],
  rowHeightsPerCol: number[][],
): Workspace {
  return {
    id: "workspace",
    name: "Workspace",
    gridTemplateId: "3x1",
    panes,
    splitColumns,
    columnWidths,
    rowHeightsPerCol,
    status: "running",
    createdAt: 1,
  };
}

describe("SocketListener layout persistence", () => {
  beforeEach(() => {
    terminalMocks.hasTerminalBuffer.mockReturnValue(false);
    terminalMocks.getTerminalWriteCounter.mockReturnValue(0);
    terminalMocks.getTerminalBufferLines.mockReturnValue([]);
    turnMarkMocks.getTurnMarkPersistSnapshot.mockReturnValue(null);
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  });

  it("does not serialize volatile terminal metadata", () => {
    const source = pane("volatile");
    const input = workspace([source], [[source.id]], [1], [[1]]);
    usePaneMetadataStore.setState({
      metadata: { [source.sessionId]: { cwd: "C:\\work", processIsShell: false } },
      volatileMetadata: {},
    });
    const before = toConfig(input);
    usePaneMetadataStore.getState().setVolatileMetadata(source.sessionId, {
      processTitle: "codex",
      outputActive: true,
      workingPatternVisible: true,
      backendLastOutputAt: 1_234,
    });
    expect(toConfig(input)).toEqual(before);
  });

  it("keeps valid metrics when a browser-only pane is omitted", () => {
    const saved = toConfig(workspace(
      [pane("left"), pane("browser", "browser"), pane("right")],
      [["left"], ["browser"], ["right"]],
      [2, 3, 5],
      [[4], [1], [6]],
    ));

    expect(saved.split_columns).toEqual([[0], [1]]);
    // Dropping the browser column is a close like any other: nobody had
    // dragged these dividers, so the survivors come back even.
    expect(saved.column_widths).toEqual([0.5, 0.5]);
    expect(saved.column_widths).toHaveLength(saved.split_columns!.length);
    expect(saved.column_divider_pins).toEqual([false]);
    expect(saved.row_heights_per_col).toEqual([[4], [6]]);
    expect(saved.row_divider_pins_per_col).toEqual([[], []]);
  });

  it("drops zero-tab peer workspaces on save while retaining a legacy terminal without a tabs field", () => {
    const row = { id: "legacy", name: "Legacy", grid_template_id: "1x1", created_at: 1 };
    const pane = { pane_id: "peer-pane", agent_id: "shell", label: null };
    const { configs } = serializePersistentWorkspaceSet({
      sourceWorkspaces: [], preferredSelection: {},
      windowFragments: [{ window_label: "peer", workspaces: [
        { ...row, id: "empty", panes: [{ ...pane, tabs: [] }] },
        { ...row, panes: [pane] },
      ] }],
    });
    expect(configs.map(ws => ws.id)).toEqual(["legacy"]);
    expect(configs[0].panes[0].pane_id).toBe("peer-pane");
  });

  it("omits browser, online, and ephemeral tabs without creating empty terminal panes", () => {
    const terminalPane = pane("terminal");
    const browserPane = pane("browser", "browser");
    const onlinePane = pane("online", "online");
    const ephemeralPane = pane("ephemeral");
    ephemeralPane.tabs[0].ephemeral = true;

    const saved = toConfig(workspace(
      [terminalPane, browserPane, onlinePane, ephemeralPane],
      [[terminalPane.id], [browserPane.id], [onlinePane.id], [ephemeralPane.id]],
      [2, 3, 4, 5],
      [[1], [1], [1], [1]],
    ));

    expect(saved.panes.map((savedPane) => savedPane.pane_id)).toEqual([terminalPane.id]);
    expect(saved.panes[0].tabs?.map((savedTab) => savedTab.type)).toEqual(["terminal"]);
  });

  it("balances the survivors when an omitted pane removes a column", () => {
    const saved = toConfig(workspace(
      [pane("left"), pane("browser", "browser"), pane("right")],
      [["left"], ["browser"], ["right"]],
      [2, 3, 5],
      [[1], [1], [1]],
    ));

    expect(saved.column_widths).toEqual([0.5, 0.5]);
  });

  it("keeps metrics unchanged when every pane is persisted", () => {
    const saved = toConfig(workspace(
      [pane("left"), pane("right")],
      [["left"], ["right"]],
      [2, 5],
      [[4], [6]],
    ));

    expect(saved.column_widths).toEqual([2, 5]);
    expect(saved.row_heights_per_col).toEqual([[4], [6]]);
  });

  it("carries the dividers the user dragged into the saved config", () => {
    const source = workspace(
      [pane("left"), pane("right")],
      [["left"], ["right"]],
      [0.7, 0.3],
      [[1], [1]],
    );
    source.columnDividerPins = [true];
    source.rowDividerPinsPerCol = [[], []];

    const saved = toConfig(source);

    expect(saved.column_divider_pins).toEqual([true]);
    expect(saved.row_divider_pins_per_col).toEqual([[], []]);
    expect(saved.column_widths).toEqual([0.7, 0.3]);
  });

  it("carries the remembered position through a column the save path drops", () => {
    const source = workspace(
      [pane("left"), pane("browser", "browser"), pane("right")],
      [["left"], ["browser"], ["right"]],
      [0.5, 0.25, 0.25],
      [[1], [1], [1]],
    );
    source.columnDividerPins = [true, false];
    source.rowDividerPinsPerCol = [[], [], []];

    const saved = toConfig(source);

    // The browser column goes, so its two dividers merge into one. Only the
    // left one was dragged, so the merged divider keeps that position: the
    // left pane stays at half the width and the survivor takes the rest.
    expect(saved.column_divider_pins).toEqual([true]);
    expect(saved.column_widths).toEqual([0.5, 0.5]);
  });

  it("does not persist ephemeral launch environment keys with noncanonical casing", () => {
    const source = pane("left");
    source.launchEnv = {
      mycmux_resume: "claude",
      MyCmUx_SeSsIoN_Id: "session",
      mYcMuX_hAnDoFf: "codex",
      __cmux_launcher_done: "1",
      SAFE: "value",
    };
    source.tabs[0].launchEnv = { ...source.launchEnv };

    const saved = toConfig(workspace([source], [["left"]], [1], [[1]]));
    expect(saved.panes[0].launch_env).toEqual({ SAFE: "value" });
    expect(saved.panes[0].tabs![0].launch_env).toEqual({ SAFE: "value" });
  });

  it("restores the selected Codex record without persisting home overrides or one-shot flags", () => {
    const source = pane("history");
    const id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
    const record = "/chosen/sessions/rollout-" + id + ".jsonl.zst";
    Object.assign(source.tabs[0], {
      agentId: "shell-starter", agentKind: "codex", agentSessionId: id, cwd: "/work",
      launchEnv: { MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "codex",
        MYCMUX_AGENT_KIND: "codex", MYCMUX_SESSION_ID: id, MYCMUX_CODEX_LIST_SOURCE: record },
    });
    source.tabs.push({ ...tab("other"), agentId: "shell" });
    const input = workspace([source], [[source.id]], [1], [[1]]);
    const saved = toConfig(input).panes[0];
    expect(saved.launch_env).toEqual({ MYCMUX_CODEX_LIST_SOURCE: record });
    expect(saved.tabs![0].launch_env).toEqual({ MYCMUX_CODEX_LIST_SOURCE: record });
    expect(saved.tabs![0].agent_session_id).toBe(id);
    const restored = useWorkspaceLayoutStore.getState().restorePanes(input.id, [saved], [[0]], "1x1").panes[0];
    const launch = (index: number) => buildTerminalPaneLaunch(restored, restored.tabs[index], { getAgent, getDefaultAgent });
    expect(launch(0).launchEnv).toMatchObject({
      MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: id, MYCMUX_CODEX_LIST_SOURCE: record,
    });
    expect(launch(0).launchEnv?.CODEX_HOME).toBeUndefined();
    expect(launch(1).launchEnv?.MYCMUX_CODEX_LIST_SOURCE).toBeUndefined();
    expect(restored.tabs[1].launchEnv?.MYCMUX_CODEX_LIST_SOURCE).toBeUndefined();
    const again = toConfig(workspace([restored], [[restored.id]], [1], [[1]]));
    expect(again.panes[0].tabs![1].launch_env).toBeNull();
  });

  it("resumes the latest Grok conversation assigned by the PTY even before the first hook", () => {
    const source = pane("latest");
    const current = source.tabs[0];
    Object.assign(current, {
      agentId: "grok", agentKind: "grok", agentAccountId: "grok-fixture", cwd: "/work",
      launchEnv: { MYCMUX_LAUNCH_TARGET: "grok-resume", MYCMUX_LAUNCH_ACCOUNT: "other" },
    });
    const input = workspace([source], [[source.id]], [1], [[1]]);
    const { configs } = serializePersistentWorkspaceSet({
      sourceWorkspaces: [input], preferredSelection: {},
      agentMappings: {
        [current.id]: { agent_kind: "grok", session_id: "previous" },
        [current.sessionId]: { agent_kind: "grok", session_id: "assigned" },
      },
    });
    const saved = configs[0].panes[0];
    expect(saved).toMatchObject({ agent_kind: "grok", agent_session_id: "assigned" });
    expect(saved.tabs![0]).toMatchObject({
      agent_session_id: "assigned", agent_account_id: "grok-fixture", launch_env: null,
    });
    const restored = useWorkspaceLayoutStore.getState().restorePanes(input.id, [saved], [[0]], "1x1").panes[0];
    const launch = buildTerminalPaneLaunch(restored, restored.tabs[0], { getAgent, getDefaultAgent });
    expect(launch.paneCwd).toBe("/work");
    expect(launch.launchEnv).toMatchObject({
      MYCMUX_RESUME: "grok", MYCMUX_SESSION_ID: "assigned", MYCMUX_LAUNCH_ACCOUNT: "grok-fixture",
    });
    expect(launch.launchEnv?.MYCMUX_LAUNCH_TARGET).toBeUndefined();
  });

  it.each([undefined, "grok-fixture"])("keeps the Grok picker local until its PTY reports the choice (account %s)", account => {
    const source = pane("picker");
    const current = source.tabs[0];
    Object.assign(current, {
      agentId: "grok", agentKind: "grok", agentAccountId: account,
      launchEnv: { MYCMUX_RESUME: "grok", MYCMUX_LAUNCH_MODEL: "one-time" },
    });
    Object.assign(source, { agentKind: "grok", agentSessionId: "previous" });
    source.tabs.push({ ...tab("sibling"), agentId: "shell" });
    const input = workspace([source], [[source.id]], [1], [[1]]);
    const stale = { [current.id]: { agent_kind: "grok" as const, session_id: "previous" } };
    const saved = serializePersistentWorkspaceSet({
      sourceWorkspaces: [input], preferredSelection: {}, agentMappings: stale,
    }).configs[0];
    const picker = saved.panes[0].tabs![0];
    expect(picker).toMatchObject({
      agent_kind: "grok", agent_session_id: null, launch_env: { MYCMUX_RESUME: "grok" },
    });
    expect(picker.launch_env).toEqual({ MYCMUX_RESUME: "grok" });
    expect(source.agentSessionId).toBe("previous");
    // The native storage layer mirrors the active tab's launch environment.
    saved.panes[0].launch_env = picker.launch_env;
    const config = applyMappingsToConfig(saved, stale);
    const restored = useWorkspaceLayoutStore.getState().restorePanes(input.id, config.panes, [[0]], "1x1").panes[0];
    const launch = buildTerminalPaneLaunch(restored, restored.tabs[0], { getAgent, getDefaultAgent });
    expect(launch.agent?.id).toBe("shell-starter");
    expect(launch.launchEnv?.MYCMUX_RESUME).toBe("grok");
    expect(launch.launchEnv?.MYCMUX_LAUNCH_ACCOUNT).toBe(account);
    expect(launch.launchEnv?.MYCMUX_SESSION_ID).toBeUndefined();
    expect(launch.launchEnv?.MYCMUX_LAUNCH_TARGET).not.toBe("grok-resume");
    const sibling = buildTerminalPaneLaunch(restored, restored.tabs[1], { getAgent, getDefaultAgent });
    expect(sibling.launchEnv?.MYCMUX_RESUME).toBeUndefined();

    const selected = applyMappingsToConfig(config, {
      ...stale, [current.sessionId]: { agent_kind: "grok", session_id: "older-choice" },
    });
    expect(selected.panes[0].tabs![0]).toMatchObject({
      agent_session_id: "older-choice", agent_account_id: account ?? null, launch_env: null,
    });
  });

  it.each(["--continue", "-c"])("restores Grok %s as a latest request without mistaking a prompt for one", flag => {
    const source = pane("command");
    source.tabs = [
      { ...source.tabs[0], agentId: "shell", commandArgv: ["grok", flag] },
      { ...tab("prompt"), agentId: "grok", commandArgv: ["grok", "--", flag] },
    ];
    const saved = toConfig(workspace([source], [[source.id]], [1], [[1]])).panes[0].tabs!;
    expect(saved[0]).toMatchObject({ agent_kind: "grok", agent_session_id: null });
    expect(saved[0].launch_env).toEqual({ MYCMUX_LAUNCH_TARGET: "grok-resume" });
    expect(saved[1].launch_env).toBeNull();
  });

  it("keeps the foreground command's shell target out of a saved Codex sibling", () => {
    const source = pane("command");
    source.tabs = [
      { ...source.tabs[0], agentId: "shell-starter", commandArgv: ["echo", "once"], launchEnv: { SAFE: "shared" } },
      { ...tab("saved"), agentId: "codex", agentKind: "codex", agentSessionId: "conversation" },
    ];
    const input = workspace([source], [[source.id]], [1], [[1]]);
    for (const withPicker of [false, true]) {
      if (withPicker) {
        source.tabs[0].launchEnv = undefined;
        source.tabs.push({ ...tab("picker"), agentId: "grok", launchEnv: { MYCMUX_RESUME: "grok" } });
      }
      const config = toConfig(input);
      const saved = config.panes[0];
      // Native storage mirrors the active tab before the startup mappings are applied.
      saved.launch_env = saved.tabs![0].launch_env;
      const { panes } = applyMappingsToConfig(config, {});
      const restored = useWorkspaceLayoutStore.getState().restorePanes(input.id, panes, [[0]], "1x1").panes[0];
      const launch = (index: number) => buildTerminalPaneLaunch(restored, restored.tabs[index], { getAgent, getDefaultAgent });
      expect(launch(0).launchEnv?.MYCMUX_LAUNCH_TARGET).toBe("shell");
      expect(launch(1).launchEnv).toMatchObject({ MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: "conversation" });
      if (!withPicker) expect(launch(1).launchEnv?.SAFE).toBe("shared");
      expect(launch(1).launchEnv?.MYCMUX_LAUNCH_TARGET).toBeUndefined();
      if (withPicker) expect(launch(2).launchEnv?.MYCMUX_RESUME).toBe("grok");
    }
  });

  it("restores a command observed as agy to a shell without replaying it", () => {
    const source = pane("agy");
    Object.assign(source.tabs[0], { agentId: "shell-starter", commandArgv: ["agy", "once"], lastProcess: "agy" });
    usePaneMetadataStore.getState().setLiveAgent(source.sessionId, "antigravity", true);
    const input = workspace([source], [[source.id]], [1], [[1]]);
    const saved = toConfig(input);
    expect(saved.panes[0].tabs![0]).toMatchObject({ last_process: "agy", agent_kind: null, agent_session_id: null });
    expect(JSON.stringify(saved)).not.toContain("once");
    const restored = useWorkspaceLayoutStore.getState().restorePanes(input.id, saved.panes, [[0]], "1x1").panes[0];
    const launch = buildTerminalPaneLaunch(restored, restored.tabs[0], { getAgent, getDefaultAgent });
    expect(launch.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe("shell");
    expect(restored.tabs[0].commandArgv).toBeUndefined();
  });

  it("brings a tab opened for a command back as a shell in its folder, without the command", () => {
    const source = pane("command");
    source.tabs = [
      { ...source.tabs[0], agentId: "shell-starter", cwd: "C:\\work\\build", commandArgv: ["npm", "test"], launchEnv: { SAFE: "kept" } },
      { ...tab("menu"), agentId: "shell-starter", cwd: "C:\\work" },
      { ...tab("named"), agentId: "shell-starter", commandArgv: ["codex"], agentKind: "codex", agentSessionId: "conversation" },
    ];
    const input = workspace([source], [[source.id]], [1], [[1]]);
    const saved = toConfig(input).panes[0].tabs!;
    expect(saved[0]).toMatchObject({ cwd: "C:\\work\\build", launch_env: { SAFE: "kept", MYCMUX_LAUNCH_TARGET: "shell" } });
    expect(JSON.stringify(saved)).not.toContain("npm");
    expect(saved[1].launch_env).toBeNull();
    expect(saved[2]).toMatchObject({ agent_kind: "codex", agent_session_id: "conversation", launch_env: null });

    const restored = useWorkspaceLayoutStore.getState().restorePanes(input.id, toConfig(input).panes, [[0]], "1x1").panes[0];
    const launch = buildTerminalPaneLaunch(restored, restored.tabs[0], { getAgent, getDefaultAgent });
    expect(launch.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe("shell");
    expect(launch.commandArgv).toBeUndefined();
    const menu = buildTerminalPaneLaunch(restored, restored.tabs[1], { getAgent, getDefaultAgent });
    expect(menu.launchEnv?.MYCMUX_LAUNCH_TARGET).toBeUndefined();
  });

  it.each(["picker", "latest"])("keeps a Grok %s local without saving empty sibling environments", mode => {
    const source = pane("resume");
    const intent: Record<string, string> = mode === "picker"
      ? { MYCMUX_RESUME: "grok" }
      : { MYCMUX_LAUNCH_TARGET: "grok-resume" };
    Object.assign(source.tabs[0], { agentId: "grok", agentKind: "grok", launchEnv: intent });
    source.tabs.push(
      { ...tab("plain"), agentId: "shell" },
      { ...tab("custom"), agentId: "shell", launchEnv: { SAFE: "custom" } },
    );
    const input = workspace([source], [[source.id]], [1], [[1]]);
    const saved = serializePersistentWorkspaceSet({
      sourceWorkspaces: [input], preferredSelection: {},
    }).configs[0].panes[0];
    expect(saved.tabs![1].launch_env).toBeNull();

    // A window transfer has no pane default. Native storage mirrors the active tab.
    for (const launch_env of [null, intent]) {
      const restored = useWorkspaceLayoutStore.getState().restorePanes(
        input.id, [{ ...saved, launch_env }], [[0]], "1x1",
      ).panes[0];
      const launch = (index: number) => buildTerminalPaneLaunch(
        restored, restored.tabs[index], { getAgent, getDefaultAgent },
      ).launchEnv;
      expect(launch(0)).toMatchObject(intent);
      expect(launch(1)?.MYCMUX_RESUME).toBeUndefined();
      expect(launch(1)?.MYCMUX_LAUNCH_TARGET).toBeUndefined();
      expect(launch(2)?.SAFE).toBe("custom");
      const again = toConfig(workspace([restored], [[restored.id]], [1], [[1]]));
      expect(again.panes[0].tabs![1].launch_env).toBeNull();
    }
  });

  it("does not replace an unnamed Codex tab with a stale Grok launch request", () => {
    const source = pane("changed");
    const current = source.tabs[0];
    Object.assign(current, {
      agentKind: "codex", agentId: "shell-starter", launchEnv: { MYCMUX_LAUNCH_TARGET: "grok-resume" },
    });
    const saved = serializePersistentWorkspaceSet({
      sourceWorkspaces: [workspace([source], [[source.id]], [1], [[1]])], preferredSelection: {},
      agentMappings: { [current.sessionId]: { agent_kind: "grok", session_id: "earlier" } },
    }).configs[0].panes[0].tabs![0];
    expect(saved).toMatchObject({ agent_kind: "codex", agent_session_id: null, launch_env: null });
  });

  it("does not use another tab's conversation or a non-Grok identity to resolve a Grok picker", () => {
    const source = pane("owner");
    Object.assign(source.tabs[0], { agentId: "grok", agentKind: "grok", agentSessionId: "in-use" });
    const picker = { ...tab("picker"), agentId: "grok", launchEnv: { MYCMUX_RESUME: "grok" } };
    source.tabs.push(picker);
    for (const mapping of [
      { agent_kind: "grok" as const, session_id: "in-use" },
      { agent_kind: "codex" as const, session_id: "unrelated" },
    ]) {
      const saved = serializePersistentWorkspaceSet({
        sourceWorkspaces: [workspace([source], [[source.id]], [1], [[1]])],
        preferredSelection: {}, agentMappings: { [picker.sessionId]: mapping },
      }).configs[0].panes[0];
      expect(saved.tabs![0].agent_session_id).toBe("in-use");
      expect(saved.tabs![1]).toMatchObject({ agent_session_id: null, launch_env: { MYCMUX_RESUME: "grok" } });
    }
  });

  it("round-trips declared tab intent using the persisted snake_case schema", () => {
    const source = pane("declared");
    source.tabs[0] = {
      ...source.tabs[0],
      lifecycle: "declared",
      origin: { kind: "agent", parentTabId: "parent-tab" },
      declaredPrompt: "inspect the sibling session",
      declaredTarget: "codex",
    };
    source.activeTabId = source.tabs[0].id;
    const saved = toConfig(workspace([source], [["declared"]], [1], [[1]]));
    expect(saved.panes[0].tabs![0]).toMatchObject({
      lifecycle: "declared",
      origin: { kind: "agent", parent_tab_id: "parent-tab" },
      declared_prompt: "inspect the sibling session",
      declared_target: "codex",
    });
  });

  it("persists no resume identity or snapshot for a declared tab", () => {
    const source = pane("declared-poison");
    const declared = source.tabs[0];
    Object.assign(source, {
      claudeSessionId: "pane-claude",
      agentKind: "claude",
      agentSessionId: "pane-agent",
      suppressedAgentSessions: [{ agentKind: "claude", agentSessionId: "pane-suppressed" }],
    });
    Object.assign(declared, {
      lifecycle: "declared",
      declaredTarget: "claude",
      claudeSessionId: "tab-claude",
      agentKind: "claude",
      agentSessionId: "tab-agent",
      suppressedAgentSessions: [{ agentKind: "claude", agentSessionId: "tab-suppressed" }],
      terminalSnapshot: ["resume me"],
    });

    const saved = toConfig(workspace([source], [[source.id]], [1], [[1]]));
    expect(saved.panes[0]).toMatchObject({
      claude_session_id: null,
      agent_kind: null,
      agent_session_id: null,
      suppressed_agent_sessions: null,
    });
    expect(saved.panes[0].tabs![0]).toMatchObject({
      lifecycle: "declared",
      declared_target: "claude",
      claude_session_id: null,
      agent_kind: null,
      agent_session_id: null,
      suppressed_agent_sessions: null,
      terminal_snapshot: null,
      turn_marks: null,
    });
  });

  it("round-trips a web tab without contaminating its terminal sibling", () => {
    const source = pane("mixed");
    const terminal = source.tabs[0];
    Object.assign(terminal, {
      cwd: "C:\\terminal-work",
      terminalSnapshot: ["terminal output"],
      agentKind: "claude",
      agentSessionId: "terminal-agent-session",
    });
    const web: PaneTab = {
      id: "web-tab",
      sessionId: "web-session",
      agentId: "web",
      label: "ChatGPT",
      type: "web",
      presetId: "chatgpt",
      cwd: "C:\\must-not-persist",
      terminalSnapshot: ["must not persist"],
      agentKind: "claude",
      agentSessionId: "must-not-persist",
    };
    source.tabs.push(web);
    source.activeTabId = web.id;
    source.sessionId = web.sessionId;

    const saved = toConfig(workspace([source], [[source.id]], [1], [[1]]));
    expect(saved.panes[0].active_tab_id).toBe(web.id);
    expect(saved.panes[0].cwd).toBeNull();
    expect(saved.panes[0].tabs).toHaveLength(2);
    expect(saved.panes[0].tabs![0]).toMatchObject({
      tab_id: terminal.id,
      type: "terminal",
      cwd: "C:\\terminal-work",
      terminal_snapshot: ["terminal output"],
      agent_kind: "claude",
      agent_session_id: "terminal-agent-session",
    });
    expect(saved.panes[0].tabs![1]).toMatchObject({
      tab_id: web.id,
      type: "web",
      preset_id: "chatgpt",
      cwd: null,
      terminal_snapshot: null,
      turn_marks: null,
      agent_kind: null,
      agent_session_id: null,
      launch_env: null,
    });

    const restored = useWorkspaceLayoutStore.getState().restorePanes(
      "workspace",
      saved.panes,
      saved.split_columns,
      "1x1",
    );
    const restoredTerminal = restored.panes[0].tabs[0];
    const restoredWeb = restored.panes[0].tabs[1];
    expect(restoredTerminal).toMatchObject({
      id: terminal.id,
      type: "terminal",
      cwd: "C:\\terminal-work",
      terminalSnapshot: ["terminal output"],
      agentKind: "claude",
      agentSessionId: "terminal-agent-session",
    });
    expect(restoredWeb).toMatchObject({
      id: web.id,
      type: "web",
      presetId: "chatgpt",
      label: "ChatGPT",
    });
    expect(restoredWeb.terminalSnapshot).toBeUndefined();
    expect(restoredWeb.agentSessionId).toBeUndefined();
  });

  it("serializes the request-bound R1 layout after the source advances to R2", () => {
    const r1 = workspace([pane("r1")], [["r1"]], [1], [[1]]);
    const captured = capturePersistRequestSnapshot(persistentLayoutProjection([r1]));
    const request = {
      requestId: "request-r1",
      revision: 1,
      signature: persistentLayoutSignature([r1]),
      ...captured,
      leaderGeneration: 7,
    };
    r1.name = "R2";
    r1.panes[0].id = "r2";
    const saved = bindPersistRequestData({
      schema_version: 1,
      workspaces: [],
      settings: {
        font_size: 14,
        line_height: 1.2,
        font_family: "monospace",
        theme_id: "default",
      },
      active_workspace_id: "workspace",
      active_pane_id: "r1",
      active_tab_id: "tab-r1",
    }, request);
    expect(saved.workspaces[0]).toMatchObject({
      name: "Workspace",
      panes: [{ pane_id: "r1", active_tab_id: "tab-r1" }],
    });
    expect(saved.workspaces[0].panes[0].pane_id).not.toBe("r2");
  });

  it("uses the autosave workspace serializer for request-bound persistence", () => {
    terminalMocks.hasTerminalBuffer.mockReturnValue(true);
    terminalMocks.getTerminalWriteCounter.mockReturnValue(9);
    terminalMocks.getTerminalBufferLines.mockReturnValue(["LIVE-SCROLLBACK-LINE"]);
    turnMarkMocks.getTurnMarkPersistSnapshot.mockReturnValue([
      { label: "live-turn", at: 7, lines_from_bottom: 2 },
    ]);

    const sourcePane = pane("bound");
    sourcePane.sessionId = "pane-session";
    sourcePane.tabs.push({
      ...tab("junk"),
      agentKind: "claude",
      agentSessionId: "C:/work/agent id",
      claudeSessionId: "C:/work/agent id",
    });
    sourcePane.tabs.push(tab("mapped"));
    const input = workspace([sourcePane], [[sourcePane.id]], [100], [[100]]);
    usePaneMetadataStore.setState({
      metadata: {
        "pane-session": { cwd: "C:\\metadata-cwd" },
      },
      volatileMetadata: {},
    });
    const mapping = {
      [sourcePane.tabs[2].id]: {
        agent_kind: "claude" as const,
        session_id: "11111111-1111-4111-8111-111111111111",
      },
    };
    const foreign = {
      ...toConfig(workspace([pane("foreign")], [["foreign"]], [100], [[100]])),
      id: "foreign-window",
      name: "Foreign window",
    };
    const autosaveOwn = applyMappingsToConfig(toConfig(input), mapping);
    const autosaveWorkspaces = dedupeAgentSessionsInConfigs(
      [autosaveOwn, foreign],
      input.id,
      sourcePane.id,
      sourcePane.tabs[0].id,
    ).configs;
    const captured = capturePersistRequestSnapshot(persistentLayoutProjection([input]));
    const request = {
      requestId: "request-parity",
      revision: 2,
      signature: persistentLayoutSignature([input]),
      ...captured,
      leaderGeneration: 3,
    };

    const saved = bindPersistRequestData({
      schema_version: 1,
      workspaces: autosaveWorkspaces,
      settings: {
        font_size: 14,
        line_height: 1.2,
        font_family: "monospace",
        theme_id: "default",
      },
      active_workspace_id: input.id,
      active_pane_id: sourcePane.id,
      active_tab_id: sourcePane.tabs[0].id,
    }, request, mapping);

    expect(saved.workspaces).toEqual(autosaveWorkspaces);
    expect(saved.workspaces.map((item) => item.id)).toEqual(["workspace", "foreign-window"]);
    expect(saved.workspaces[0].panes[0]).toMatchObject({
      cwd: "C:\\metadata-cwd",
    });
    expect(saved.workspaces[0].panes[0].tabs?.[0]).toMatchObject({
      terminal_snapshot: ["LIVE-SCROLLBACK-LINE"],
      turn_marks: [{ label: "live-turn", at: 7, lines_from_bottom: 2 }],
    });
    expect(saved.workspaces[0].panes[0].tabs?.[1]).toMatchObject({
      agent_session_id: null,
      claude_session_id: null,
    });
    expect(saved.workspaces[0].panes[0].tabs?.[2]).toMatchObject({
      agent_session_id: "11111111-1111-4111-8111-111111111111",
      claude_session_id: "11111111-1111-4111-8111-111111111111",
    });
  });
});
