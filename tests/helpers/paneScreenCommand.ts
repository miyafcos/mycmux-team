import { afterEach, beforeEach, vi } from "vitest";
import type { Workspace } from "../../src/types";
import type { ScrollbackSnapshot } from "../../src/lib/ipc";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { __resetHeadlessBufferCacheForTests } from "../../src/components/terminal/headlessBuffer";
import { terminalSizeCache, liveTerms, termCache } from "../../src/components/terminal/terminalCache";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useThemeStore } from "../../src/stores/themeStore";
import { useSettingsStore } from "../../src/stores/settingsStore";

const mocks = vi.hoisted(() => ({
  parsed: vi.fn(), screen: vi.fn(), lines: vi.fn(), scrollback: vi.fn(), fragments: vi.fn(),
  create: vi.fn(), write: vi.fn(), kill: vi.fn(),
}));
vi.mock("../../src/lib/ipc", async original => ({
  ...await original<typeof import("../../src/lib/ipc")>(),
  getSessionScrollback: mocks.scrollback, getWindowFragments: mocks.fragments,
  createSession: mocks.create, writeToSession: mocks.write, killSession: mocks.kill,
  getPtyMetadataSnapshot: async () => ({}), getSessionOutputSnapshot: async () => ({}),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  isTerminalParsingCurrentOutput: mocks.parsed, getTerminalBufferScreen: mocks.screen,
  getTerminalBufferLines: mocks.lines,
}));
const encoder = new TextEncoder();
function snapshot(text = "  screen\r\n\r\nlast"): ScrollbackSnapshot {
  const data = encoder.encode(text);
  return { data, startOffset: 0, endOffset: data.length, sessionEpoch: 1, sizeRevision: 1, cols: 20, rows: 5 };
}
function workspace(id = "workspace"): Workspace {
  return { id, name: "Sample workspace", createdAt: 1, status: "running", gridTemplateId: "1x1",
    panes: [{ id: `pane-${id}`, sessionId: `pty-${id}`, agentId: "shell", activeTabId: `tab-${id}`,
      tabs: [{ id: `tab-${id}`, sessionId: `pty-${id}`, agentId: "shell", type: "terminal" }] }],
    splitColumns: [[`pane-${id}`]],
  };
}
beforeEach(() => {
  vi.resetAllMocks(); __resetHeadlessBufferCacheForTests(); terminalSizeCache.clear(); liveTerms.clear(); termCache.clear();
  useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "workspace" });
  useUiStore.setState({ activePaneId: "pty-workspace", zoomedPaneId: null, focusRevision: 1 });
  useThemeStore.getState().hydrateSettings({ themeId: "mayonaka", themeTweaks: undefined });
  useSettingsStore.setState({ colorAdaptCommands: [] });
  mocks.fragments.mockResolvedValue([]); mocks.scrollback.mockResolvedValue(snapshot()); mocks.parsed.mockReturnValue(false);
});
afterEach(() => { __resetHeadlessBufferCacheForTests(); vi.restoreAllMocks(); });
const read = (scrollback?: unknown) => handleSocketCommand("pane.screen", { sessionId: "pty-workspace", scrollback });

export async function withBlockedScreenPoll(
  check: (readLines: () => Promise<unknown>) => Promise<void>,
) {
  await read();
  const old = snapshot();
  let release!: (value: ScrollbackSnapshot) => void;
  const blocked = new Promise<ScrollbackSnapshot>(resolve => { release = resolve; });
  let started!: () => void;
  const fetching = new Promise<void>(resolve => { started = resolve; });
  mocks.scrollback.mockImplementationOnce(() => { started(); return blocked; });
  const screenPoll = read();
  try {
    await fetching;
    mocks.scrollback.mockResolvedValue(snapshot("  screen\r\n\r\nlast\r\nNEW"));
    await check(() => handleSocketCommand("pane.read", { sessionId: "pty-workspace" }));
  } finally {
    release(old);
    await screenPoll;
  }
  return screenPoll;
}

export { mocks, read, snapshot, workspace };
