import { beforeEach, describe, expect, it, vi } from "vitest";
import * as leftovers from "../../src/lib/paneLeftoverNotifications";
import { reopenLatestClosedTab } from "../../src/lib/closedTabRestore";
import {
  CLOSED_WORKSPACE_BULK_LIMIT,
  getClosedPaneEntries,
  peekClosedPane,
  popClosedPane,
  pushClosedPane,
  pushClosedPaneTabs,
  prepareClosedWindow,
  pushClosedTab,
  pushClosedWorkspace,
  selectClosedWorkspaceTabs,
} from "../../src/stores/closedPaneStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Pane, PaneTab, Workspace } from "../../src/types";

function drainClosedPanes(): void {
  while (popClosedPane()) {
    // Drain the module-level bounded history between tests.
  }
}

function makeTab(overrides: Partial<PaneTab> = {}): PaneTab {
  return {
    id: "tab-active",
    sessionId: "session-active",
    agentId: "shell-starter",
    type: "terminal",
    ...overrides,
  };
}

function makePane(tabs: PaneTab[], overrides: Partial<Pane> = {}): Pane {
  return {
    id: "pane-1",
    agentId: "shell-starter",
    sessionId: tabs[0]?.sessionId ?? "",
    tabs,
    activeTabId: tabs[0]?.id ?? "",
    ...overrides,
  };
}

function makeWorkspace(panes: Pane[], overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "workspace-1",
    name: "Workspace 1",
    gridTemplateId: "1x1",
    panes,
    status: "running",
    createdAt: 1,
    ...overrides,
  };
}

/** Pane whose tabs are `${paneId}-tab-N`, each with its own session id. */
function makePaneWithTabs(paneId: string, tabCount: number, activeIndex = 0): Pane {
  const tabs = Array.from({ length: tabCount }, (_, index) =>
    makeTab({ id: `${paneId}-tab-${index}`, sessionId: `${paneId}-session-${index}` }),
  );
  return makePane(tabs, { id: paneId, activeTabId: tabs[activeIndex].id, sessionId: tabs[activeIndex].sessionId });
}

/** Reopens beside a pane of another id and returns the tab that came back. */
async function reopenedTab(): Promise<PaneTab | undefined> {
  const anchor = makePane([makeTab({ id: "remaining", sessionId: "remaining-pty" })], { id: "anchor-pane" });
  useWorkspaceListStore.setState({ workspaces: [makeWorkspace([anchor])], activeWorkspaceId: "workspace-1" });
  await reopenLatestClosedTab();
  return useWorkspaceListStore.getState().workspaces[0].panes.flatMap((pane) => pane.tabs)
    .find((tab) => tab.id !== "remaining");
}

beforeEach(() => {
  drainClosedPanes();
  usePaneMetadataStore.setState({ metadata: {}, lastLog: {} });
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
});

describe("closed tab restore identity", () => {
  it("keeps temporary logins out of history and preserves the neighboring terminal", () => {
    const login = makeTab({ ephemeral: true });
    const other = makeTab({ id: "other", sessionId: "other-session" });
    const pane = makePane([login, other]);
    const workspace = makeWorkspace([pane]);
    pushClosedTab(pane, login);
    expect(popClosedPane()).toBeNull();

    pushClosedPaneTabs(pane, { from: "button" });
    expect(popClosedPane()?.paneSessionId).toBe(other.sessionId);
    expect(popClosedPane()).toBeNull();
    expect(selectClosedWorkspaceTabs(workspace, login.sessionId, 1).map(ref => ref.tab.id)).toEqual([other.id]);
    const record = prepareClosedWindow([workspace], workspace.id, login.sessionId);
    expect(record()).toHaveLength(1);
    expect(popClosedPane()?.paneSessionId).toBe(other.sessionId);
    expect(popClosedPane()).toBeNull();
  });

  it("does not record a pane containing only a temporary login as an empty pane", () => {
    const pane = makePane([makeTab({ ephemeral: true })]);
    pushClosedPaneTabs(pane, { from: "button" });
    expect(popClosedPane()).toBeNull();
    const workspace = makeWorkspace([pane]);
    expect(prepareClosedWindow([workspace], workspace.id, pane.sessionId)()).toEqual([]);
    expect(popClosedPane()).toBeNull();
  });

  it("keeps the original launch title when reopening a manually renamed tab", async () => {
    const closed = makeTab({
      agentId: "claude-code", agentKind: "claude", agentSessionId: "claude-thread",
      launchLabel: "movie-fix6", label: "手で付けた名前", labelSource: "user",
    });
    pushClosedTab(makePane([closed]), closed);
    expect(await reopenedTab()).toMatchObject({ launchLabel: "movie-fix6", label: closed.label, labelSource: "user" });
  });

  it("reopens an automatically named tab without borrowing its pane title as a launch label", async () => {
    const closed = makeTab({
      agentKind: "claude", agentSessionId: "claude-thread", labelSource: "launch",
      displayName: "請求書の控え探し", displayNameSource: "auto",
    });
    pushClosedTab(makePane([closed], { label: closed.displayName }), closed);
    expect(peekClosedPane()?.label).toBeNull();
    const restored = await reopenedTab();
    expect(restored).toMatchObject({ agentSessionId: closed.agentSessionId, displayName: closed.displayName, displayNameSource: "auto" });
    expect(restored?.label).toBeUndefined();
    expect(restored?.launchLabel).toBeUndefined();
  });

  it("reopens Claude by conversation ID", async () => {
    const closed = makeTab({
      agentId: "claude-code",
      agentKind: "claude",
      agentSessionId: "claude-thread",
      launchEnv: { MYCMUX_LAUNCH_CODEX_COLLAB: "1", CODEX_COLLAB: "1" },
    });
    pushClosedTab(makePane([closed]), closed);

    expect((await reopenedTab())?.launchEnv).toEqual({
      MYCMUX_RESUME: "claude", MYCMUX_SESSION_ID: "claude-thread", MYCMUX_AGENT_KIND: "claude",
    });
  });

  it("stores the closed tab's live Codex identity for Ctrl+Shift+T resume", () => {
    const tab = makeTab();
    const pane = makePane([tab]);
    usePaneMetadataStore.getState().setMetadata(tab.sessionId, {
      agentKind: "codex",
      agentSessionId: "codex-session",
      cwd: "C:\\work\\project",
    });

    pushClosedTab(pane, tab);

    expect(popClosedPane()).toMatchObject({
      paneSessionId: "session-active",
      cwd: "C:\\work\\project",
      label: null,
      agentKind: "codex",
      agentSessionId: "codex-session",
    });
  });

  it("uses saved tab identity when live metadata is unavailable", () => {
    const tab = makeTab({ agentKind: "claude-codex", agentSessionId: "hybrid-session" });
    pushClosedTab(makePane([tab]), tab);
    expect(popClosedPane()).toMatchObject({
      agentKind: "claude-codex",
      agentSessionId: "hybrid-session",
    });
  });

  it("maps a legacy Claude session id only to Claude", () => {
    const tab = makeTab({ claudeSessionId: "claude-session" });
    pushClosedTab(makePane([tab]), tab);
    expect(popClosedPane()).toMatchObject({
      agentKind: "claude",
      agentSessionId: "claude-session",
    });
  });

  it("does not copy the active pane identity into a different closed tab", () => {
    const active = makeTab({ agentKind: "claude", agentSessionId: "active-session" });
    const background = makeTab({ id: "tab-background", sessionId: "session-background" });
    const pane = makePane([active, background], {
      agentKind: "claude",
      agentSessionId: "active-session",
    });

    pushClosedTab(pane, background);

    expect(popClosedPane()).toMatchObject({ agentKind: null, agentSessionId: null });
  });

  it("uses the same resolver when an active pane is closed", () => {
    const tab = makeTab();
    const pane = makePane([tab]);
    usePaneMetadataStore.getState().setMetadata(tab.sessionId, {
      agentKind: "claude",
      agentSessionId: "shared-session",
    });

    pushClosedPane(pane);

    expect(popClosedPane()).toMatchObject({
      agentKind: "claude",
      agentSessionId: "shared-session",
    });
  });
});

describe("closed entry origin workspace", () => {
  it("resolves the owning workspace from the live store when no origin is passed", () => {
    const tab = makeTab();
    const pane = makePane([tab]);
    useWorkspaceListStore.setState({
      workspaces: [makeWorkspace([pane], { id: "ws-home", name: "Home" })],
      activeWorkspaceId: "ws-home",
    });

    pushClosedTab(pane, tab);
    pushClosedPane(pane);

    expect(popClosedPane()).toMatchObject({ workspaceId: "ws-home", workspaceName: "Home" });
    expect(popClosedPane()).toMatchObject({ workspaceId: "ws-home", workspaceName: "Home" });
  });

  it("keeps an explicit origin for a workspace that is already being torn down", () => {
    const tab = makeTab();
    const pane = makePane([tab]);

    pushClosedTab(pane, tab, { workspaceId: "ws-gone", workspaceName: "Gone" });

    expect(popClosedPane()).toMatchObject({ workspaceId: "ws-gone", workspaceName: "Gone" });
  });

  it("omits the origin when the pane belongs to no known workspace", () => {
    const tab = makeTab();
    pushClosedTab(makePane([tab]), tab);
    const entry = popClosedPane();
    expect(entry?.workspaceId).toBeUndefined();
    expect(entry?.workspaceName).toBeUndefined();
  });

  it("peek leaves the entry on the stack", () => {
    const tab = makeTab();
    pushClosedTab(makePane([tab]), tab);
    expect(peekClosedPane()).not.toBeNull();
    expect(peekClosedPane()).toEqual(popClosedPane());
    expect(peekClosedPane()).toBeNull();
  });
});

describe("workspace close bulk push selection", () => {
  it("ranks the focused tab last in push order so it is restored first", () => {
    const paneA = makePaneWithTabs("pane-a", 2);
    const paneB = makePaneWithTabs("pane-b", 2, 1);
    const workspace = makeWorkspace([paneA, paneB]);

    const selection = selectClosedWorkspaceTabs(workspace, "pane-b-session-1");

    // Push order = reverse of MRU rank, so the last element lands on top of the
    // LIFO stack: focused pane's focused tab, then each pane's active tab, then
    // background tabs.
    expect(selection.map((entry) => entry.tab.id)).toEqual([
      "pane-a-tab-1",
      "pane-b-tab-0",
      "pane-a-tab-0",
      "pane-b-tab-1",
    ]);
    expect(selection.map((entry) => entry.pane.id)).toEqual([
      "pane-a",
      "pane-b",
      "pane-a",
      "pane-b",
    ]);
  });

  it("falls back to layout order when no session is focused", () => {
    const workspace = makeWorkspace([makePaneWithTabs("pane-a", 1), makePaneWithTabs("pane-b", 1)]);
    expect(selectClosedWorkspaceTabs(workspace, null).map((entry) => entry.tab.id)).toEqual([
      "pane-b-tab-0",
      "pane-a-tab-0",
    ]);
  });

  it("skips browser and online tabs because reopen relaunches a terminal", () => {
    const terminal = makeTab({ id: "tab-terminal", sessionId: "session-terminal" });
    const browser = makeTab({ id: "tab-browser", sessionId: "session-browser", type: "browser" });
    const online = makeTab({ id: "tab-online", sessionId: "session-online", type: "online" });
    const pane = makePane([terminal, browser, online]);

    expect(
      selectClosedWorkspaceTabs(makeWorkspace([pane]), null).map((entry) => entry.tab.id),
    ).toEqual(["tab-terminal"]);
  });

  it("caps one workspace close at half the history", () => {
    const workspace = makeWorkspace([makePaneWithTabs("pane-a", 35)]);
    expect(CLOSED_WORKSPACE_BULK_LIMIT).toBe(30);
    expect(selectClosedWorkspaceTabs(workspace, null)).toHaveLength(CLOSED_WORKSPACE_BULK_LIMIT);
  });

  it("leaves earlier single closes reachable after a bulk workspace close", () => {
    for (let index = 0; index < 40; index += 1) {
      const tab = makeTab({ id: `solo-tab-${index}`, sessionId: `solo-session-${index}` });
      pushClosedTab(makePane([tab], { id: `solo-pane-${index}` }), tab);
    }

    const workspace = makeWorkspace([makePaneWithTabs("pane-a", 35)], {
      id: "ws-bulk",
      name: "Bulk",
    });
    expect(pushClosedWorkspace(workspace, "pane-a-session-3")).toBe(CLOSED_WORKSPACE_BULK_LIMIT);

    const popped: string[] = [];
    for (let index = 0; index < 60; index += 1) {
      const entry = popClosedPane();
      if (!entry) break;
      popped.push(entry.label ?? entry.agentSessionId ?? entry.workspaceId ?? "?");
    }

    // 40 solo entries + 30 workspace entries, capped at 60: the workspace's
    // focused tab restores first and the 30 newest solo closes survive.
    expect(popped).toHaveLength(60);
    expect(popped.slice(0, 30)).toEqual(Array(30).fill("ws-bulk"));
    expect(popClosedPane()).toBeNull();
  });

  it("records the workspace origin and per-tab identity for every bulk entry", () => {
    const pane = makePaneWithTabs("pane-a", 2);
    usePaneMetadataStore.getState().setMetadata("pane-a-session-1", {
      agentKind: "codex",
      agentSessionId: "codex-bulk",
      cwd: "C:\\work\\bulk",
    });

    pushClosedWorkspace(makeWorkspace([pane], { id: "ws-bulk", name: "Bulk" }), "pane-a-session-1");

    expect(popClosedPane()).toMatchObject({
      workspaceId: "ws-bulk",
      workspaceName: "Bulk",
      agentKind: "codex",
      agentSessionId: "codex-bulk",
      cwd: "C:\\work\\bulk",
    });
    expect(popClosedPane()).toMatchObject({ workspaceId: "ws-bulk", agentSessionId: null });
  });
});

describe("closed tabs without a conversation to resume", () => {
  beforeEach(() => usePaneMetadataStore.setState({ volatileMetadata: {} }));

  async function reopenedLaunchEnv(): Promise<Record<string, string> | undefined> {
    const tab = await reopenedTab();
    expect(tab).toBeDefined();
    return tab?.launchEnv;
  }

  it("starts a new agy for a closed agy tab, with the same choices", async () => {
    const tab = makeTab({ launchEnv: {
      MYCMUX_LAUNCH_TARGET: "agy", MYCMUX_LAUNCH_MODEL: "gemini-4-neon-high", UNRELATED: "1",
    } });
    pushClosedTab(makePane([tab]), tab);
    expect(await reopenedLaunchEnv()).toEqual({ MYCMUX_LAUNCH_TARGET: "agy", MYCMUX_LAUNCH_MODEL: "gemini-4-neon-high" });
  });

  it("does the same when the whole pane is closed", async () => {
    const tab = makeTab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "gemini" } });
    pushClosedPane(makePane([tab]));
    expect(await reopenedLaunchEnv()).toEqual({ MYCMUX_LAUNCH_TARGET: "agy" });
  });

  it("starts the CLI observed in the tab, without another CLI's choices", async () => {
    const typed = makeTab();
    usePaneMetadataStore.getState().setLiveAgent(typed.sessionId, "antigravity", true);
    pushClosedTab(makePane([typed]), typed);
    expect(await reopenedLaunchEnv()).toEqual({ MYCMUX_LAUNCH_TARGET: "agy" });

    const switched = makeTab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "grok", MYCMUX_LAUNCH_MODEL: "grok-4.7" } });
    usePaneMetadataStore.getState().setLiveAgent(switched.sessionId, "antigravity", true);
    pushClosedTab(makePane([switched]), switched);
    expect(await reopenedLaunchEnv()).toEqual({ MYCMUX_LAUNCH_TARGET: "agy" });
  });

  it("keeps claude-codex when its screen is observed as claude", async () => {
    const tab = makeTab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "claude-codex" } });
    usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, "claude", true);
    pushClosedTab(makePane([tab]), tab);
    expect(await reopenedLaunchEnv()).toEqual({ MYCMUX_LAUNCH_TARGET: "claude-codex" });
  });

  it("opens explicit terminals and spent commands as shells in their last directory", async () => {
    for (const tab of [
      makeTab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "shell", MYCMUX_LAUNCH_COMMAND: "once" } }),
      makeTab({ agentId: "shell" }),
      makeTab({ commandArgv: ["echo", "once"] }),
      makeTab({ commandArgv: ["codex", "once"], agentKind: "codex", agentAccountId: "codex-work" }),
    ]) {
      usePaneMetadataStore.getState().setMetadata(tab.sessionId, { cwd: "/current" });
      pushClosedTab(makePane([tab]), tab);
      const restored = await reopenedTab();
      expect(restored?.launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "shell" });
      expect(restored?.cwd).toBe("/current");
      expect(restored?.commandArgv).toBeUndefined();
      expect(restored?.agentKind).toBeUndefined();
      expect(restored?.agentAccountId).toBeUndefined();
    }
  });

  it("starts the CLI again that was running in a terminal tab, but never a spent command", async () => {
    for (const [options, target] of [
      [{ launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } }, "agy"],
      [{ agentId: "shell" }, "agy"],
      [{ commandArgv: ["agy", "once"] }, "shell"],
    ] as const) {
      const tab = makeTab(options as unknown as Parameters<typeof makeTab>[0]);
      usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, "agy", true);
      pushClosedTab(makePane([tab]), tab);
      expect(await reopenedLaunchEnv()).toEqual({ MYCMUX_LAUNCH_TARGET: target });
    }
  });

  it("still resumes a known conversation started by a command", async () => {
    const tab = makeTab({ commandArgv: ["codex", "once"], agentKind: "codex", agentSessionId: "talk" });
    pushClosedTab(makePane([tab]), tab);
    expect(await reopenedLaunchEnv()).toMatchObject({ MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: "talk" });
  });

  it("leaves unchosen and web targets to the launcher", async () => {
    for (const launchEnv of [undefined, { MYCMUX_LAUNCH_TARGET: "web-gemini" }]) {
      const tab = makeTab({ launchEnv });
      pushClosedTab(makePane([tab]), tab);
      expect(await reopenedLaunchEnv()).toBeUndefined();
    }
  });
});

describe("what a closed tab record holds", () => {
  it("is this list of fields and nothing else", () => {
    const tab = makeTab({
      agentId: "claude-code", agentKind: "claude", agentSessionId: "talk", agentAccountId: "account-1",
      label: "label", labelSource: "user", displayName: "name", displayNameSource: "auto", cwd: "C:\\work",
      delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-talk", delegatedAt: 1, origin: { kind: "child" },
      initialPrompt: "do the secret thing", declaredPrompt: "secret", commandArgv: ["secret"],
      terminalSnapshot: "screen", lastProcess: "claude",
      launchEnv: { MYCMUX_LAUNCH_TARGET: "claude", CLAUDE_CODE_OAUTH_TOKEN: "secret", OTHER: "secret" },
    });
    pushClosedTab(makePane([tab]), tab, { workspaceId: "ws", workspaceName: "Home" }, { from: "sweep", batch: "batch" });
    const entry = popClosedPane()!;
    expect(Object.keys(entry).sort()).toEqual([
      "agentAccountId", "agentKind", "agentSessionId", "batch", "closedAt", "cwd", "delegatedAt",
      "delegatedByAgentSessionId", "delegatedByTabId", "displayName", "displayNameSource", "from", "id", "label",
      "labelSource", "origin", "paneId", "paneSessionId", "paneTabIds", "tabId", "wasActive", "workspaceId",
      "workspaceName",
    ]);
    expect(JSON.stringify(entry)).not.toContain("secret");
    expect(JSON.stringify(entry)).not.toContain("screen");
  });
});

describe("window close snapshots", () => {
  it("uses the latest directory of each terminal and excludes a declared tab behind the active tab", async () => {
    const active = makeTab({ cwd: "/initial", launchEnv: { MYCMUX_LAUNCH_TARGET: "codex" } });
    const hidden = makeTab({ id: "hidden", sessionId: "other", cwd: "/saved" });
    const declared = makeTab({ id: "declared", sessionId: "planned", lifecycle: "declared" });
    const source = makePane([active, hidden, declared], { launchEnv: active.launchEnv });
    usePaneMetadataStore.getState().setMetadata(active.sessionId, { cwd: "/current" });
    usePaneMetadataStore.getState().setMetadata(hidden.sessionId, { cwd: "/other" });
    const record = prepareClosedWindow([makeWorkspace([source])], "workspace-1", active.sessionId);
    expect(record.entries.map((entry) => [entry.tabId, entry.cwd])).toEqual([
      ["hidden", "/other"], [active.id, "/current"],
    ]);
    expect(record.entries[0].restartEnv).toBeUndefined();
    expect(getClosedPaneEntries()).toHaveLength(0);
    record();
    expect((await reopenedTab())?.cwd).toBe("/current");
    await reopenLatestClosedTab();
    const tabs = useWorkspaceListStore.getState().workspaces[0].panes.flatMap((pane) => pane.tabs);
    expect(tabs.find((tab) => tab.id === "hidden")?.cwd).toBe("/other");
    expect(tabs.some((tab) => tab.id === "declared")).toBe(false);
  });

  it("checks every terminal once, including the ones outside the window history limit", () => {
    const check = vi.spyOn(leftovers, "scheduleClosedPaneLeftoverCheck").mockImplementation(() => {});
    try {
      const pane = makePaneWithTabs("many", 35);
      const record = prepareClosedWindow([makeWorkspace([pane])], "workspace-1", pane.sessionId);
      expect(check).not.toHaveBeenCalled();
      expect(record()).toHaveLength(30);
      expect(check).toHaveBeenCalledTimes(1);
      const ids = check.mock.calls[0][0].map((target) => target.paneSessionId);
      expect(ids.sort()).toEqual(pane.tabs.map((tab) => tab.sessionId).sort());
    } finally {
      check.mockRestore();
    }
  });

  it("counts an empty pane against the same cap as the other thirty terminals", () => {
    const empty = makePane([], { id: "empty", sessionId: "legacy" });
    const record = prepareClosedWindow([makeWorkspace([empty, makePaneWithTabs("many", 30)])], null, null);
    expect(record.entries).toHaveLength(30);
    expect(record.entries.some((entry) => entry.paneSessionId === "legacy")).toBe(true);
    expect(record()).toHaveLength(30);
    expect(getClosedPaneEntries()).toHaveLength(30);
  });

  it("only replaces an older record of the same service, account and conversation", () => {
    for (const [id, account] of [["a", "A"], ["b", "B"], ["again", "A"]]) {
      const tab = makeTab({ id, sessionId: id, agentKind: "codex", agentSessionId: "same", agentAccountId: account });
      pushClosedTab(makePane([tab]), tab);
    }
    expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["b", "again"]);
  });
});
