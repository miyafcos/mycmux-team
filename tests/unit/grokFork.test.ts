import { afterEach, describe, expect, it } from "vitest";
import { grokForkArgv, isSpentGrokFork } from "../../src/lib/grokFork";
import { buildTerminalPaneLaunch } from "../../src/lib/terminalPaneLaunch";
import { getAgent, getDefaultAgent } from "../../src/lib/agents";
import { useWorkspaceListStore } from "../../src/stores/workspaceStore";

const SOURCE = "0198a1b2-0000-7000-8000-000000000001";
const COPY = "0198a1b2-0000-7000-8000-000000000002";

const previous = useWorkspaceListStore.getState();
afterEach(() => {
  useWorkspaceListStore.setState({ activeWorkspaceId: previous.activeWorkspaceId, workspaces: previous.workspaces });
});

function forkTab() {
  return useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0];
}

function launch() {
  const pane = useWorkspaceListStore.getState().workspaces[0].panes[0];
  return buildTerminalPaneLaunch(pane, forkTab(), { getAgent, getDefaultAgent });
}

describe("Grok fork tab", () => {
  it("is spent only once its own conversation id is bound", () => {
    const argv = grokForkArgv(SOURCE, COPY);
    expect(isSpentGrokFork(argv, undefined)).toBe(false);
    expect(isSpentGrokFork(argv, SOURCE)).toBe(false);
    expect(isSpentGrokFork(argv, COPY)).toBe(true);
    expect(isSpentGrokFork(["claude", "--resume", SOURCE, "--fork-session"], SOURCE)).toBe(false);
    expect(isSpentGrokFork(undefined, COPY)).toBe(false);
  });

  it("runs the fork once and resumes the copy afterwards", () => {
    const argv = grokForkArgv(SOURCE, COPY);
    useWorkspaceListStore.setState({
      activeWorkspaceId: "ws",
      workspaces: [{
        id: "ws", name: "fixture", createdAt: 0, status: "running", gridTemplateId: "1x1",
        panes: [{
          id: "pane", agentId: "grok", sessionId: "pty", activeTabId: "tab",
          tabs: [{ id: "tab", agentId: "grok", sessionId: "pty", type: "terminal", agentKind: "grok", commandArgv: argv }],
        }],
      }],
    });
    expect([launch().launchCommand, ...launch().launchArgs]).toEqual(argv);

    useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata("pty", { agentKind: "grok", agentSessionId: COPY });

    expect(forkTab().commandArgv).toBeUndefined();
    expect([launch().launchCommand, ...launch().launchArgs]).toEqual(["grok", "--no-alt-screen", "--permission-mode", "auto", "--resume", COPY]);
  });
});
