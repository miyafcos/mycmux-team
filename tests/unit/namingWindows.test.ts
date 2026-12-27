// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toConfig } from "../../src/components/layout/SocketListener";
import { listNamingTabs } from "../../src/lib/autoNameAiRunner";
import * as ipc from "../../src/lib/ipc";
import { namingKey, tabNameKey } from "../../src/lib/tabNames";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { PaneTab, Workspace } from "../../src/types";

vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(async () => undefined),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  hasTerminalBuffer: () => false, getTerminalWriteCounter: () => 0, getTerminalBufferLines: () => [],
}));

const terminal = (id: string, fields: Partial<PaneTab> = {}): PaneTab => ({
  id, sessionId: `pty-${id}`, agentId: "shell-starter", type: "terminal", ...fields,
});

function workspace(id: string, tabs: PaneTab[]): Workspace {
  const first = tabs[0];
  return {
    id, name: id, gridTemplateId: "1x1", createdAt: 1, status: "running",
    panes: [{ id: "pane", sessionId: first.sessionId, agentId: first.agentId, activeTabId: first.id, tabs }],
  };
}

function publish(tabs: PaneTab[], snapshot: ipc.PtyMetadataSnapshot = {}) {
  // The wire format drops one-shot launch arguments and the launch target.
  const config = toConfig(workspace("peer", tabs));
  vi.spyOn(ipc, "getWindowFragments").mockResolvedValue([{ window_label: "mycmux-w2", workspaces: [config] }]);
  vi.spyOn(ipc, "getPtyMetadataSnapshot").mockResolvedValue(snapshot);
  return config.panes[0].tabs!;
}

beforeEach(() => {
  useWorkspaceListStore.setState({ workspaces: [] });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  useWorkspaceListStore.setState({ workspaces: [] });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
});

describe("tab names across windows", () => {
  it("picks up a peer's Gemini from just the live PTY or a stopped tab's saved process", async () => {
    const live = terminal("live", { launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } });
    const stopped = terminal("stopped", { lastProcess: "agy" });
    const wire = publish([live, stopped], {
      [live.sessionId]: { session_id: live.sessionId, cwd: "", agent_active: true, live_agent_kind: "agy" },
    });
    expect(wire[0]).toMatchObject({ agent_kind: null, launch_env: null, last_process: null });
    expect(wire[1]).toMatchObject({ agent_kind: null, launch_env: null, last_process: "agy" });
    const tabs = await listNamingTabs();
    expect(tabs).toMatchObject([
      { kind: "agy", live: true, tabId: "live", sessionId: live.sessionId },
      { kind: "agy", live: false, tabId: "stopped", sessionId: stopped.sessionId },
    ]);
    expect(tabs.map(namingKey)).toEqual([tabNameKey(live), tabNameKey(stopped)]);
  });

  it("keeps a real dormant conversation even when its number equals the tab number", async () => {
    const tab = terminal("same", { agentKind: "codex", agentSessionId: "same" });
    publish([tab]);
    const [read] = await listNamingTabs();
    expect(read).toMatchObject({ live: false, tabId: "same", agentSessionId: "same" });
    expect(namingKey(read)).toBe(tabNameKey(tab));
    expect(namingKey(read)).not.toBe(tabNameKey({ ...tab, agentSessionId: undefined }));
  });

  it("ignores an unconfirmed PTY number and follows the confirmed replacement on both sides", async () => {
    const tab = terminal("changing", { agentKind: "claude" });
    const pty: ipc.PtyMetadata = {
      session_id: tab.sessionId, cwd: "", agent_active: true, live_agent_kind: "claude",
      agent_kind: "claude", agent_session_id: "unconfirmed", agent_session_trusted: false,
    };
    publish([tab], { [tab.sessionId]: pty });
    const [pending] = await listNamingTabs();
    expect(pending.agentSessionId).toBeUndefined();
    expect(namingKey(pending)).toBe(tabNameKey(tab));
    pty.agent_session_trusted = true;
    pty.agent_session_id = "confirmed";
    usePaneMetadataStore.setState({ volatileMetadata: { [tab.sessionId]: {
      liveAgentObservationKnown: true, ptyAlive: true, liveAgentKind: "claude", liveAgentSessionId: "confirmed",
    } } });
    const [confirmed] = await listNamingTabs();
    expect(confirmed.agentSessionId).toBe("confirmed");
    expect(namingKey(confirmed)).toBe(tabNameKey(tab));
    expect(namingKey(confirmed)).not.toBe(namingKey(pending));
  });

  it("keeps a peer's saved conversation key through a shell reading", async () => {
    const tab = terminal("shell", { agentKind: "codex", agentSessionId: "previous" });
    publish([tab], {
      [tab.sessionId]: { session_id: tab.sessionId, cwd: "", agent_active: false, live_agent_kind: null,
        agent_kind: "codex", agent_session_id: "previous" },
    });
    const tabs = await listNamingTabs();
    expect(tabs).toMatchObject([
      { ownerWindow: "mycmux-w2", tabId: tab.id, kind: "codex", agentSessionId: "previous" },
    ]);
    expect(namingKey(tabs[0])).toBe(tabNameKey(tab));
  });

  it("ignores a stale CLI marker after the peer clears its saved conversation", async () => {
    const shell = terminal("shell", { agentKind: "codex" });
    const wire = publish([shell], {
      [shell.sessionId]: { session_id: shell.sessionId, cwd: "", agent_active: false, live_agent_kind: null,
        agent_kind: "codex", agent_session_id: "previous" },
    });
    expect(wire[0]).toMatchObject({ agent_kind: "codex", agent_session_id: null });
    expect(await listNamingTabs()).toEqual([]);
  });

  it("separates the same number by account and CLI in local and peer tabs", async () => {
    const local = terminal("local", { agentKind: "codex", agentAccountId: "A", agentSessionId: "shared" });
    const peer = terminal("other-account", {
      agentKind: "codex", agentAccountId: "B", agentSessionId: "shared",
      launchLabel: "起動時の名前", label: "改名後の名前", labelSource: "ai",
    });
    const another = terminal("other-cli", { agentKind: "claude", agentAccountId: "A", agentSessionId: "shared" });
    useWorkspaceListStore.setState({ workspaces: [workspace("own", [local])] });
    publish([peer, another]);
    const read = await listNamingTabs();
    expect(read).toMatchObject([
      { workspaceId: "own", ownerWindow: "main", kind: "codex", accountId: "A", agentSessionId: "shared" },
      { workspaceId: "peer", ownerWindow: "mycmux-w2", kind: "codex", accountId: "B", agentSessionId: "shared",
        launchLabel: "起動時の名前", label: "改名後の名前" },
      { workspaceId: "peer", kind: "claude", accountId: "A", agentSessionId: "shared" },
    ]);
    expect(read.map(namingKey)).toEqual([tabNameKey(local), tabNameKey(peer), tabNameKey(another)]);
    expect(new Set(read.map(namingKey)).size).toBe(3);
  });
});
