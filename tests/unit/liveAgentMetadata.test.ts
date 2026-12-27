import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionKind, PaneTab, Workspace } from "../../src/types";
import type { PtyMetadata } from "../../src/lib/ipc";
import { applyPtyMetadata, clearRestoredAgyMark, connectLiveAgentHydration, hydrateLiveAgents } from "../../src/lib/liveAgentMetadata";
import { resetShellObservation } from "../../src/lib/agentSessionClearGuard";
import { resolveTabMark } from "../../src/lib/tabMark";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import { resolveDisplayAgentKind } from "../../src/lib/agentDisplayKind";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { resolveClosedAgentSession } from "../../src/stores/closedPaneStore";
import { liveNamingBinding } from "../../src/lib/autoNameEvidence";
import { listSeatTabs } from "../../src/lib/seatTabs";
import { sampleSeat } from "../helpers/sampleSeat";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { listAgyTabsToContinue, toConfig, toTransferConfig } from "../../src/components/layout/SocketListener";
import { restoreWorkspaceConfigs } from "../../src/lib/workspaceRestore";
import { serializePaneForSocket, handleSocketCommand } from "../../src/components/layout/socketCommands";
import { otherWindowWorkspaces, serializeOtherWindowPanes } from "../../src/lib/socketTabWindows";
import { buildDashboardCards } from "../../src/components/dashboard/dashboardModel";
import { buildMinimapModel } from "../../src/components/dashboard/minimapModel";
import { resolveActiveAgentLabel, shouldShowPublishButton } from "../../src/components/workspace/PaneTabBar";

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(), exits: new Map<string, () => void>(), unlisten: vi.fn(),
}));
vi.mock("../../src/lib/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/ipc")>(),
  getPtyMetadataSnapshot: mocks.snapshot,
  onPtyExit: async (id: string, callback: () => void) => { mocks.exits.set(id, callback); return mocks.unlisten; },
}));
const A = "24680000-0000-4000-8000-000000000002";
const B = "e78c5e20-7286-4008-8c19-145dcc08211e";
const stops: Array<() => void> = [];

function workspace(id = "main", overrides: Partial<PaneTab> = {}): Workspace {
  const tab: PaneTab = { id: "tab-" + id, sessionId: "pty-" + id, agentId: "claude-code",
    type: "terminal", agentKind: "claude", agentSessionId: A, claudeSessionId: A, ...overrides };
  return { id, name: id, createdAt: 1, status: "running", gridTemplateId: "1x1",
    panes: [{ id: "pane-" + id, agentId: tab.agentId, sessionId: tab.sessionId, activeTabId: tab.id, tabs: [tab] }],
    splitColumns: [["pane-" + id]] };
}
function metadata(overrides: Partial<PtyMetadata> = {}): PtyMetadata {
  return { session_id: "pty-main", cwd: "C:/work", process_name: "claude.exe", process_status: "working",
    agent_active: true, live_agent_kind: "claude", agent_kind: "claude", agent_session_id: A, claude_session_id: A,
    ...overrides };
}
function tab(id = "main"): PaneTab {
  return useWorkspaceListStore.getState().workspaces.find(ws => ws.id === id)!.panes[0].tabs[0];
}
function mark(id = "main") {
  const current = tab(id);
  const live = usePaneMetadataStore.getState().volatileMetadata[current.sessionId];
  return resolveTabMark(current, live?.liveAgentKind, live?.ptyAlive === true);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.exits.clear(); mocks.snapshot.mockResolvedValue({});
  useWorkspaceListStore.getState()._replaceWorkspaces([workspace()]);
  // An ended PTY also forgets which CLI it showed.
  usePaneMetadataStore.getState().setLiveAgent("pty-main", null, false);
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  resetShellObservation("pty-main");
});
afterEach(() => { for (const stop of stops.splice(0)) stop(); vi.useRealTimers(); });

describe("live agent marks and restoration authority", () => {
  it("F8 unobserved hydration distinguishes unknown from a confirmed shell or exit", async () => {
    mocks.snapshot.mockResolvedValue({ "pty-main": metadata({ process_name: null, live_agent_kind: null }) });
    await hydrateLiveAgents(["pty-main"]);
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"]).toMatchObject({ ptyAlive: true, liveAgentObservationKnown: false });
    applyPtyMetadata(metadata());
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"].liveAgentObservationKnown).toBe(true);
    applyPtyMetadata(metadata({ process_name: null, live_agent_kind: null }));
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"]).toMatchObject({ liveAgentKind: "claude", liveAgentObservationKnown: false });
    applyPtyMetadata(metadata({ process_name: "powershell", live_agent_kind: null, agent_active: false }));
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"]).toMatchObject({ liveAgentKind: null, liveAgentObservationKnown: true });
  });
  it("U1 clears a live mark on one null event even when waiting blocks restoration clearing", () => {
    applyPtyMetadata(metadata());
    usePaneMetadataStore.getState().setMetadata("pty-main", { agentStatus: "waiting" });
    applyPtyMetadata(metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe", process_status: "idle" }));
    expect(mark()).toBeNull();
    expect(tab()).toMatchObject({ agentKind: "claude", agentSessionId: A });
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"]).toMatchObject({ liveAgentKind: null, ptyAlive: true });
  });

  it("U2 preserves a Claude root across two PowerShell foreground observations", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const root = metadata({ process_name: "powershell.exe", agent_active: false });
    applyPtyMetadata(root);
    vi.setSystemTime(140_000);
    applyPtyMetadata(root);
    expect(mark()).toMatchObject({ kind: "claude", source: "live", dormant: false });
    expect(tab()).toMatchObject({ agentKind: "claude", agentSessionId: A });
    const saved = usePaneMetadataStore.getState().metadata["pty-main"];
    expect(saved.processIsShell).toBe(false);
    expect(saved.backendProcessStatus).toBe("working");
  });

  it("U3 rejects a descendant's Codex conversation when the selected live agent is Claude", () => {
    applyPtyMetadata(metadata());
    applyPtyMetadata(metadata({ agent_kind: "codex", agent_session_id: B, claude_session_id: undefined }));
    expect(tab()).toMatchObject({ agentKind: "claude", agentSessionId: A });
    expect(usePaneMetadataStore.getState().metadata["pty-main"]).toMatchObject({ agentKind: "claude", agentSessionId: A });
    expect(mark()?.kind).toBe("claude");
  });

  it.each(["tear-out", "dock", "child"])("U4 hydrates an adopted %s workspace without a change event", async path => {
    const ready = deferred<void>();
    useWorkspaceListStore.getState()._replaceWorkspaces([]);
    mocks.snapshot.mockResolvedValue({ "pty-main": metadata() });
    stops.push(connectLiveAgentHydration(ready.promise));
    restoreWorkspaceConfigs([toTransferConfig(workspace())], { dockDetached: path === "dock" });
    ready.resolve();
    await vi.waitFor(() => expect(mark()).toMatchObject({ kind: "claude", source: "live" }), { timeout: 3000 });
    expect(mocks.snapshot).toHaveBeenCalledTimes(1);
    expect(mark()?.source).toBe("live");
    const moved = workspace("next", { agentKind: "codex", agentSessionId: B, claudeSessionId: undefined });
    mocks.snapshot.mockResolvedValue({ "pty-next": metadata({ session_id: "pty-next", live_agent_kind: "codex" }) });
    restoreWorkspaceConfigs([toTransferConfig(moved)], { dockDetached: true });
    await vi.waitFor(() => expect(mark("next")).toMatchObject({ kind: "codex", source: "live" }), { timeout: 3000 });
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
  });

  it.each([
    { via: "launcher", commandArgv: undefined, savedEnv: null },
    { via: "command", commandArgv: ["agy.exe"], savedEnv: { MYCMUX_LAUNCH_TARGET: "shell" } },
  ])("U5 detects agy after stripping the $via launch details and clears it on null", ({ commandArgv, savedEnv }) => {
    const agy = workspace("main", { agentId: "shell-starter", agentKind: undefined, agentSessionId: undefined, claudeSessionId: undefined,
      commandArgv, launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } });
    const config = toTransferConfig(agy);
    expect(config.panes[0].launch_env).toBeNull();
    expect(config.panes[0].tabs![0].launch_env).toEqual(savedEnv);
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain("agy.exe");
    if (!commandArgv) expect(serialized).not.toContain("MYCMUX_LAUNCH_TARGET");
    useWorkspaceListStore.getState()._replaceWorkspaces([]);
    restoreWorkspaceConfigs([config]);
    expect(tab().launchEnv).toEqual(savedEnv ?? undefined);
    expect(tab().commandArgv).toBeUndefined();
    expect(mark()).toBeNull();
    applyPtyMetadata(metadata({ live_agent_kind: "antigravity", agent_kind: undefined, agent_session_id: undefined, claude_session_id: undefined }));
    expect(mark()).toMatchObject({ kind: "antigravity", source: "live" });
    applyPtyMetadata(metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe" }));
    expect(mark()).toBeNull();
    expect(tab().agentKind).toBeUndefined();
  });

  it("U6 gives a not-started PTY a dormant saved mark", () => {
    expect(mark()).toMatchObject({ kind: "claude", source: "saved", dormant: true });
  });

  it("U7 ignores unknown sticky metadata and skips unknown saved strings to command evidence", () => {
    usePaneMetadataStore.getState().setMetadata("pty-main", { agentKind: "future-agent" as AgentSessionKind });
    expect(mark()?.kind).toBe("claude");
    expect(resolveDisplayAgentKind("future-agent", ["codex.exe"])).toBe("codex");
    expect(resolveDisplayAgentKind("future-agent", ["unknown"], "hermes")).toBe("hermes");
    expect(resolveDisplayAgentKind("__proto__", ["constructor"], "__proto__")).toBeNull();
  });

  it("U8 still displays live identity when the saved conversation claim loses", () => {
    useWorkspaceListStore.getState()._replaceWorkspaces([workspace(), workspace("owner", {
      agentKind: "codex", agentSessionId: B, claudeSessionId: undefined,
    })]);
    applyPtyMetadata(metadata({ live_agent_kind: "codex", agent_kind: "codex", agent_session_id: B, claude_session_id: undefined }));
    expect(tab()).toMatchObject({ agentKind: "claude", agentSessionId: A });
    expect(mark()).toMatchObject({ kind: "codex", source: "live" });
  });

  it.each(["picker", "latest", "command"])("retires a Grok %s only after the shell is confirmed", mode => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const launchEnv: Record<string, string> = { KEEP: "tab" };
    if (mode === "picker") launchEnv.MYCMUX_RESUME = "grok";
    if (mode === "latest") launchEnv.MYCMUX_LAUNCH_TARGET = "grok-resume";
    const ws = workspace("main", {
      agentId: "shell-starter", agentKind: "grok", agentSessionId: undefined, claudeSessionId: undefined,
      launchEnv, commandArgv: mode === "command" ? ["grok", "--continue"] : undefined,
    });
    ws.panes[0].launchEnv = { ...launchEnv, KEEP: "pane" };
    useWorkspaceListStore.getState()._replaceWorkspaces([ws]);
    const saved = () => toConfig(useWorkspaceListStore.getState().workspaces[0]).panes[0].tabs![0];
    applyPtyMetadata(metadata({ live_agent_kind: "grok", agent_kind: "grok",
      agent_session_id: undefined, claude_session_id: undefined }));
    const shell = metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe" });
    applyPtyMetadata(shell);
    vi.setSystemTime(107_999); applyPtyMetadata(shell);
    expect(saved().agent_kind).toBe("grok");
    vi.setSystemTime(108_000); applyPtyMetadata(shell);
    expect(tab().launchEnv).toEqual({ KEEP: "tab" });
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].launchEnv).toEqual({ KEEP: "pane" });
    expect(saved()).toMatchObject({ agent_kind: null, agent_session_id: null, launch_env: { KEEP: "tab" } });

    applyPtyMetadata(metadata({ live_agent_kind: "codex", agent_kind: undefined, agent_session_trusted: false,
      agent_session_id: undefined, claude_session_id: undefined }));
    expect(saved()).toMatchObject({ agent_kind: "codex", agent_session_id: null, launch_env: { KEEP: "tab" } });
  });

  it("keeps the next Grok launch when terminal recovery clears the old identity", () => {
    const launchEnv = { MYCMUX_LAUNCH_TARGET: "grok-resume" };
    useWorkspaceListStore.getState()._replaceWorkspaces([workspace("main", {
      agentKind: "grok", claudeSessionId: undefined, launchEnv,
    })]);
    useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata("pty-main", null);
    expect(tab().agentSessionId).toBeUndefined();
    expect(tab().launchEnv).toEqual(launchEnv);
    expect(toConfig(useWorkspaceListStore.getState().workspaces[0]).panes[0].tabs![0].launch_env).toEqual(launchEnv);
  });

  it.each(["codex", "claude"] as const)("saves an unnamed live %s over a pending Grok picker", kind => {
    useWorkspaceListStore.getState()._replaceWorkspaces([workspace("main", {
      agentId: "shell-starter", agentKind: "grok", agentSessionId: undefined, claudeSessionId: undefined,
      launchEnv: { MYCMUX_RESUME: "grok" },
    })]);
    applyPtyMetadata(metadata({ live_agent_kind: kind, agent_kind: undefined, agent_session_trusted: false,
      agent_session_id: undefined, claude_session_id: undefined }));
    const saved = toConfig(useWorkspaceListStore.getState().workspaces[0]).panes[0];
    expect(saved.tabs![0]).toMatchObject({ agent_kind: kind, agent_session_id: null, launch_env: null });
  });

  it("does not restore the previous Grok picker while a recordless CLI is active", () => {
    useWorkspaceListStore.getState()._replaceWorkspaces([workspace("main", {
      agentId: "shell-starter", agentKind: "grok", agentSessionId: undefined, claudeSessionId: undefined,
      launchEnv: { MYCMUX_RESUME: "grok" },
    })]);
    applyPtyMetadata(metadata({ live_agent_kind: "hermes", agent_session_trusted: false }));
    const saved = toConfig(useWorkspaceListStore.getState().workspaces[0]);
    expect(saved.panes[0].tabs![0]).toMatchObject({ agent_kind: null, agent_session_id: null, launch_env: null });
  });

  it("keeps the eight-second restore clear guard independent of immediate display null", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    applyPtyMetadata(metadata());
    const shell = metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe" });
    applyPtyMetadata(shell);
    expect(mark()).toBeNull();
    expect(tab().agentSessionId).toBe(A);
    vi.setSystemTime(107_999); applyPtyMetadata(shell);
    expect(tab().agentSessionId).toBe(A);
    vi.setSystemTime(108_000); applyPtyMetadata(shell);
    expect(tab().agentSessionId).toBeUndefined();
    expect(tab().agentKind).toBeUndefined();
  });

  it("keeps a cut conversation through shell confirmation and saving until another conversation starts", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    applyPtyMetadata(metadata());
    const binding = liveNamingBinding(tab());
    const shell = metadata({ process_name: "bash.exe", process_status: "idle", agent_active: false,
      live_agent_kind: null, agent_kind: undefined, agent_session_id: undefined, claude_session_id: undefined });
    applyPtyMetadata(shell);
    useSessionAttentionStore.setState({ seatBySession: { "pty-main": sampleSeat("cut") } });
    try {
      for (const at of [108_000, 420_000]) {
        vi.setSystemTime(at);
        applyPtyMetadata(shell);
      }
      expect(mark()).toBeNull();
      const { workspaces } = useWorkspaceListStore.getState();
      const { metadata: known } = usePaneMetadataStore.getState();
      const saved = toConfig(workspaces[0]).panes[0];
      expect(saved.tabs![0]).toMatchObject({ agent_kind: "claude", agent_session_id: A, claude_session_id: A });
      expect(saved.agent_session_id).toBe(A);
      expect(liveNamingBinding(tab())).toBe(binding);
      expect(resolveClosedAgentSession(workspaces[0].panes[0], tab(), known)).toEqual({ agentKind: "claude", agentSessionId: A });
      expect(listSeatTabs({ workspaces, metadata: known, dormant: () => false, wroteTo: () => true })[0].agentSessionId).toBe(A);

      applyPtyMetadata(metadata({ agent_session_id: B, claude_session_id: B }));
      expect(tab()).toMatchObject({ agentSessionId: B, claudeSessionId: B });
      useSessionAttentionStore.setState({ seatBySession: { "pty-main": sampleSeat("stopped") } });
      applyPtyMetadata(shell);
      vi.setSystemTime(428_000); applyPtyMetadata(shell);
      expect(tab().agentSessionId).toBeUndefined();
    } finally {
      useSessionAttentionStore.getState().resetForTests();
    }
  });

  it("keeps a restored conversation while its CLI is slow to appear, then drops it after an exit", () => {
    vi.useFakeTimers();
    const shellAt = (at: number) => { vi.setSystemTime(at); applyPtyMetadata(metadata({
      agent_active: false, live_agent_kind: null, agent_kind: undefined, agent_session_id: undefined,
      claude_session_id: undefined, process_name: "bash.exe", observed_at: at })); };
    for (const at of [100_000, 112_000, 140_000]) shellAt(at);
    expect(tab()).toMatchObject({ agentKind: "claude", agentSessionId: A, claudeSessionId: A });
    vi.setSystemTime(141_000); applyPtyMetadata(metadata({ observed_at: 141_000 }));
    shellAt(150_000);
    expect(tab().agentSessionId).toBe(A);
    shellAt(158_000);
    expect(tab().agentSessionId).toBeUndefined();
    expect(tab().agentKind).toBeUndefined();
  });

  it("drops a restored conversation whose CLI never appears", () => {
    vi.useFakeTimers();
    for (const at of [100_000, 399_999, 400_000]) {
      vi.setSystemTime(at);
      expect(tab().agentSessionId).toBe(A);
      applyPtyMetadata(metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe", observed_at: at }));
    }
    expect(tab().agentSessionId).toBeUndefined();
  });

  it("does not count one observation twice when a save repeats it later", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    applyPtyMetadata(metadata({ observed_at: 99_000 }));
    const seen = metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe", observed_at: 100_000 });
    applyPtyMetadata(seen);
    vi.setSystemTime(111_000); applyPtyMetadata(seen);
    expect(tab().agentSessionId).toBe(A);
    applyPtyMetadata({ ...seen, observed_at: 111_000 });
    expect(tab().agentSessionId).toBeUndefined();
  });

  const agy = metadata({ process_name: "agy.exe", live_agent_kind: "antigravity", agent_session_trusted: false });
  const shell = metadata({ agent_active: false, live_agent_kind: null, process_name: "bash.exe" });

  it.each(["antigravity", "hermes", "omp"])("drops the saved conversation once %s has taken the tab over", kind => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const replaced = metadata({ live_agent_kind: kind, agent_session_trusted: false });
    applyPtyMetadata(metadata());
    // The previous CLI left less than the shell confirmation time ago.
    applyPtyMetadata(shell);
    vi.setSystemTime(102_000); applyPtyMetadata(replaced);
    expect(tab().agentSessionId).toBe(A);
    vi.setSystemTime(108_000); applyPtyMetadata(replaced);
    expect(tab()).not.toHaveProperty("agentSessionId");
    expect(tab()).not.toHaveProperty("claudeSessionId");
    expect(tab().lastProcess).toBe(kind === "antigravity" ? "agy" : undefined);
    expect(shouldShowPublishButton(tab(), usePaneMetadataStore.getState().metadata["pty-main"])).toBe(false);
  });

  it("keeps the saved conversation across one stray agy observation", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    applyPtyMetadata(agy);
    vi.setSystemTime(105_000); applyPtyMetadata(metadata());
    vi.setSystemTime(120_000); applyPtyMetadata(agy);
    expect(tab().agentSessionId).toBe(A);
  });

  it("keeps an agy tab recognizable across a restart without starting anything", () => {
    useWorkspaceListStore.getState()._replaceWorkspaces([workspace("main", {
      agentId: "shell-starter", agentKind: undefined, agentSessionId: undefined, claudeSessionId: undefined,
      launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" },
    })]);
    applyPtyMetadata(agy);
    const config = toTransferConfig(useWorkspaceListStore.getState().workspaces[0]);
    expect(config.panes[0].tabs?.[0].last_process).toBe("agy");
    expect(listAgyTabsToContinue([config])).toEqual(["main / agy · work"]);

    useWorkspaceListStore.getState()._replaceWorkspaces([]);
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    restoreWorkspaceConfigs([config]);
    expect(mark()).toMatchObject({ kind: "antigravity", source: "saved", dormant: true });
    expect(tab().launchEnv?.MYCMUX_LAUNCH_TARGET).toBeUndefined();
    expect(tab().agentSessionId).toBeUndefined();
  });

  it("drops the agy mark once another agent or a confirmed shell holds the tab", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    applyPtyMetadata(agy);
    applyPtyMetadata(metadata());
    expect(tab().lastProcess).toBeUndefined();
    applyPtyMetadata(agy);
    applyPtyMetadata(shell);
    expect(tab().lastProcess).toBe("agy");
    vi.setSystemTime(108_000); applyPtyMetadata(shell);
    expect(tab().lastProcess).toBeUndefined();
    expect(listAgyTabsToContinue([toConfig(useWorkspaceListStore.getState().workspaces[0])])).toEqual([]);
  });

  it("keeps the restored agy notice and tab label in sync until dismissal", () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    useWorkspaceListStore.getState()._replaceWorkspaces([]);
    restoreWorkspaceConfigs([toTransferConfig(workspace("restored", {
      agentId: "shell-starter", agentKind: undefined, agentSessionId: undefined, claudeSessionId: undefined,
      lastProcess: "agy",
    }))]);
    const idle: PtyMetadata = { ...shell, session_id: tab("restored").sessionId, process_status: "idle",
      agent_kind: undefined, agent_session_id: undefined, claude_session_id: undefined };
    applyPtyMetadata(idle);
    vi.setSystemTime(108_000); applyPtyMetadata(idle);
    vi.setSystemTime(140_000); applyPtyMetadata(idle);
    const config = toConfig(useWorkspaceListStore.getState().workspaces[0]);
    expect(config.panes[0].tabs?.[0].last_process).toBe("agy");
    // This shell has never run agy. Its saved mark identifies the tab until acknowledgement.
    const name = getTabDisplayLabel(tab("restored"));
    expect(name).toBe("agy · work");
    expect(listAgyTabsToContinue([config])).toEqual([`restored / ${name}`]);

    clearRestoredAgyMark(tab("restored"));
    expect(getTabDisplayLabel(tab("restored"))).toBe("bash · work");
    expect(listAgyTabsToContinue([toConfig(useWorkspaceListStore.getState().workspaces[0])])).toEqual([]);
  });

  it("keeps the agy notice through two updates, then saves its dismissal without a dormant icon", () => {
    let config = toTransferConfig(workspace("double-update", {
      agentId: "shell-starter", agentKind: undefined, agentSessionId: undefined, claudeSessionId: undefined,
      lastProcess: "agy",
    }));
    for (let update = 0; update < 2; update++) {
      useWorkspaceListStore.getState()._replaceWorkspaces([]);
      restoreWorkspaceConfigs([config]);
      expect(mark("double-update")).toMatchObject({ kind: "antigravity", dormant: true });
      config = toConfig(useWorkspaceListStore.getState().workspaces[0]);
      expect(listAgyTabsToContinue([config])).toHaveLength(1);
    }
    clearRestoredAgyMark(tab("double-update"));
    expect(mark("double-update")).toBeNull();
    config = toConfig(useWorkspaceListStore.getState().workspaces[0]);
    expect(config.panes[0].tabs?.[0].last_process).toBeNull();
    expect(listAgyTabsToContinue([config])).toEqual([]);
  });

  it("does not erase a new agy run or a resumable conversation when dismissing an old notice", () => {
    useWorkspaceListStore.getState()._replaceWorkspaces([
      workspace("running", {
        agentId: "shell-starter", agentKind: undefined, agentSessionId: undefined, claudeSessionId: undefined,
        lastProcess: "agy",
      }),
      workspace("resumable", { lastProcess: "agy" }),
    ]);
    applyPtyMetadata({ ...agy, session_id: tab("running").sessionId });
    clearRestoredAgyMark(tab("running"));
    clearRestoredAgyMark(tab("resumable"));
    expect(tab("running").lastProcess).toBe("agy");
    expect(mark("running")).toMatchObject({ kind: "antigravity", source: "live" });
    expect(tab("resumable")).toMatchObject({ lastProcess: "agy", agentSessionId: A });
  });

  it("writes live and null observations only into the volatile slice and never into data.json", () => {
    applyPtyMetadata(metadata());
    const persisted = usePaneMetadataStore.getState().metadata;
    usePaneMetadataStore.getState().setLiveAgent("pty-main", null, true);
    expect(usePaneMetadataStore.getState().metadata).toBe(persisted);
    expect(JSON.stringify(toConfig(useWorkspaceListStore.getState().workspaces[0]))).not.toMatch(/liveAgentKind|live_agent_kind|ptyAlive/);
    expect(tab().agentSessionId).toBe(A);
  });

  it("preserves the last usable CWD during an empty monitor observation", () => {
    applyPtyMetadata(metadata());
    applyPtyMetadata(metadata({ cwd: "" }));
    expect(usePaneMetadataStore.getState().metadata["pty-main"].cwd).toBe("C:/work");
    expect(mark()?.source).toBe("live");
  });

  it("disposes a late exit listener from before same-id removal and re-adoption", async () => {
    const ipc = await import("../../src/lib/ipc");
    const old = deferred<() => void>();
    const oldUnlisten = vi.fn();
    vi.spyOn(ipc, "onPtyExit").mockImplementationOnce(() => old.promise);
    mocks.snapshot.mockResolvedValue({ "pty-main": metadata() });
    stops.push(connectLiveAgentHydration(Promise.resolve()));
    await vi.waitFor(() => expect(mark()?.source).toBe("live"), { timeout: 3000 });
    useWorkspaceListStore.getState()._replaceWorkspaces([]);
    useWorkspaceListStore.getState()._replaceWorkspaces([workspace()]);
    await vi.waitFor(() => expect(mocks.snapshot).toHaveBeenCalledTimes(2), { timeout: 3000 });
    old.resolve(oldUnlisten);
    await vi.waitFor(() => expect(oldUnlisten).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(mark()?.source).toBe("live");
    mocks.exits.get("pty-main")!();
    expect(mark()?.source).toBe("saved");
  });

  it("never resurrects a newer live null from an older in-flight snapshot", async () => {
    const old = deferred<Record<string, PtyMetadata>>();
    mocks.snapshot.mockReturnValueOnce(old.promise);
    const pending = hydrateLiveAgents(["pty-main"]);
    applyPtyMetadata(metadata({ agent_active: false, live_agent_kind: null }));
    old.resolve({ "pty-main": metadata() });
    await pending;
    expect(mark()).toBeNull();
  });

  it("drops an in-flight snapshot after the session leaves this window", async () => {
    const old = deferred<Record<string, PtyMetadata>>();
    mocks.snapshot.mockReturnValueOnce(old.promise);
    const pending = hydrateLiveAgents(["pty-main"]);
    useWorkspaceListStore.getState()._replaceWorkspaces([]);
    old.resolve({ "pty-main": metadata() });
    await pending;
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"]).toBeUndefined();
  });

  it("exits to a saved dormant mark and protects the exit from an in-flight snapshot", async () => {
    applyPtyMetadata(metadata());
    const old = deferred<Record<string, PtyMetadata>>();
    mocks.snapshot.mockReturnValueOnce(old.promise);
    stops.push(connectLiveAgentHydration(Promise.resolve()));
    await vi.waitFor(() => expect(mocks.snapshot).toHaveBeenCalledTimes(1), { timeout: 3000 });
    mocks.exits.get("pty-main")!();
    old.resolve({ "pty-main": metadata() });
    await vi.waitFor(() => expect(mark()?.source).toBe("saved"), { timeout: 3000 });
    expect(mark()?.dormant).toBe(true);
    expect(usePaneMetadataStore.getState().volatileMetadata["pty-main"]).toMatchObject({ ptyAlive: false, liveAgentKind: null });
  });

  it("uses the same identity in the heading, dashboard, minimap and socket rows", () => {
    applyPtyMetadata(metadata({ live_agent_kind: "codex", agent_kind: "codex", agent_session_id: B }));
    const state = usePaneMetadataStore.getState();
    const ws = useWorkspaceListStore.getState().workspaces[0];
    const cards = buildDashboardCards([ws], { metadataBySession: state.metadata,
      volatileMetadataBySession: state.volatileMetadata, lastLogBySession: {}, lastLogAtBySession: {},
      attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {},
      now: Date.now(), hasTerminalBuffer: () => true });
    const mini = buildMinimapModel(ws, { metadataBySession: state.volatileMetadata });
    expect(cards[0].mark?.kind).toBe("codex");
    expect(cards[0].agentKind).toBe("codex");
    expect(mini.columns[0].cells[0].chips[0].mark?.kind).toBe("codex");
    expect(resolveActiveAgentLabel(tab().agentId, mark()?.kind ?? null)).toBe("Codex");
    usePaneMetadataStore.getState().setLiveAgent("pty-main", null, true);
    expect(resolveActiveAgentLabel(tab().agentId, mark()?.kind ?? null)).toBe("シェル");
  });

  it("serializes live/null/saved/preset authority for local and other-window tabs", async () => {
    const ws = useWorkspaceListStore.getState().workspaces[0];
    const process = metadata({ live_agent_kind: "codex", agent_kind: "codex" });
    const context = { activeSessionId: null, metadata: {}, processMetadata: { "pty-main": process },
      processMetadataAvailable: true, lastOutputBySession: {}, isTerminalMounted: () => false };
    expect(serializePaneForSocket(ws.panes[0], context).tabs[0]).toMatchObject({
      displayKind: "codex", liveAgentKind: "codex", markSource: "live", agentKind: "claude",
    });
    context.processMetadata["pty-main"].live_agent_kind = null;
    expect(serializePaneForSocket(ws.panes[0], context).tabs[0]).toMatchObject({
      displayKind: null, liveAgentKind: null, markSource: "live",
    });
    expect(serializePaneForSocket(ws.panes[0], { ...context, processMetadata: {} }).tabs[0]).toMatchObject({
      displayKind: "claude", liveAgentKind: null, markSource: "saved",
    });
    const peer = toTransferConfig(workspace("peer"));
    const entries = otherWindowWorkspaces([{ window_label: "mycmux-w2", workspaces: [peer] }], new Set());
    expect(serializeOtherWindowPanes(entries, { "pty-peer": metadata({ live_agent_kind: "hermes" }) })[0].tabs[0])
      .toMatchObject({ displayKind: "hermes", liveAgentKind: "hermes", markSource: "live" });
    mocks.snapshot.mockResolvedValue({ "pty-main": metadata({ live_agent_kind: "omp" }) });
    const ipc = await import("../../src/lib/ipc");
    vi.spyOn(ipc, "getWindowFragments").mockResolvedValue([]);
    vi.spyOn(ipc, "getSessionOutputSnapshot").mockResolvedValue({});
    const all = await handleSocketCommand("pane.list_all", {}) as { panes: Array<{ tabs: Array<Record<string, unknown>> }> };
    expect(all.panes[0].tabs[0]).toMatchObject({ displayKind: "omp", liveAgentKind: "omp", markSource: "live" });
    const web = workspace("web", { type: "web", presetId: "chatgpt" });
    expect(serializePaneForSocket(web.panes[0], { ...context, processMetadata: {} }).tabs[0])
      .toMatchObject({ displayKind: "codex", liveAgentKind: null, markSource: "preset" });
  });
});

it("SI display-only scans cannot rewrite saved tab or metadata fallback identities", () => {
  applyPtyMetadata(metadata({ agent_session_trusted: true }));
  applyPtyMetadata(metadata({ agent_session_trusted: false, agent_session_id: B, claude_session_id: B }));
  expect(tab()).toMatchObject({ agentSessionId: A, claudeSessionId: A });
  expect(usePaneMetadataStore.getState().metadata["pty-main"]).toMatchObject({ agentSessionId: A, claudeSessionId: A });
  const saved = toConfig(useWorkspaceListStore.getState().workspaces[0]);
  expect(saved.panes[0].tabs?.[0]).toMatchObject({ agent_session_id: A, claude_session_id: A });
});
