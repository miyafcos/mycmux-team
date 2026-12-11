// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { commitPaneDragDrop } from "../../src/hooks/usePaneDragSource";
import { createWorkspaceAtCwd, resolveEmptyWorkspaceState } from "../../src/lib/workspaceBootstrap";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { serializePersistentWorkspaceSet } from "../../src/components/layout/SocketListener";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useUiStore } from "../../src/stores/uiStore";
import type { Pane, Workspace } from "../../src/types";

const killSession = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(), killSession, getWindowFragments: async () => [] }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

function pane(id: string, ...tabIds: string[]): Pane {
  const tabs = tabIds.map(id => ({ id, sessionId: `pty-${id}`, agentId: "shell", type: "terminal" as const }));
  return { id, agentId: "shell", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs };
}

function workspace(id: string, ...panes: Pane[]): Workspace {
  return useWorkspaceListStore.getState().createWorkspace(id, "1x1", panes, panes.map(p => [p.id]), { id });
}

function savedIds() {
  return serializePersistentWorkspaceSet({ sourceWorkspaces: useWorkspaceListStore.getState().workspaces, preferredSelection: {} })
    .configs.map(config => config.id);
}

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null, lastActivePaneByWorkspace: {} });
  useUiStore.setState({ activePaneId: null, zoomedPaneId: null });
});

it("removes the source when its final pane moves through the dashboard minimap", () => {
  const sourcePane = pane("source-pane", "first", "second");
  const targetPane = pane("target-pane", "resident");
  workspace("source", sourcePane);
  workspace("target", targetPane);
  useWorkspaceListStore.getState().setActiveWorkspace("source");
  const from = { workspaceId: "source", paneId: sourcePane.id, surface: "minimap", label: "Source" } as const;
  const to = { kind: "pane", workspaceId: "target", paneId: targetPane.id, zone: "center", surface: "minimap" } as const;

  commitPaneDragDrop({ ...from, kind: "tab", tabId: "first" }, to);
  expect(useWorkspaceListStore.getState().getWorkspace("source")?.panes[0].tabs).toEqual([sourcePane.tabs[1]]);
  commitPaneDragDrop({ ...from, kind: "pane", tabCount: 1 }, to);

  const state = useWorkspaceListStore.getState();
  expect(state.workspaces.map(ws => ws.id)).toEqual(["target"]);
  expect(state.activeWorkspaceId).toBe("target");
  expect(state.getWorkspace("target")?.panes[0].tabs).toEqual([...targetPane.tabs, ...sourcePane.tabs]);
  expect(savedIds()).toEqual(["target"]);
  expect(killSession).not.toHaveBeenCalled();
});

it.each(["workspace", "minimap"] as const)("selects the adjacent workspace when a %s drop targets a more distant one", surface => {
  workspace("source", pane("p", "moved"));
  workspace("neighbor", pane("q", "kept"));
  workspace("target", pane("r", "resident"));
  useWorkspaceListStore.getState().setActiveWorkspace("source");
  commitPaneDragDrop({ kind: "pane", surface, workspaceId: "source", paneId: "p", label: "Source", tabCount: 1 },
    { kind: "pane", surface, workspaceId: "target", paneId: "r", zone: "center" });
  const state = useWorkspaceListStore.getState();
  expect(state.workspaces.map(ws => ws.id)).toEqual(["neighbor", "target"]);
  expect(state.activeWorkspaceId).toBe("neighbor");
  expect(useUiStore.getState().activePaneId).toBe("pty-kept");
  expect(state.getWorkspace("target")?.panes[0].tabs.map(tab => tab.sessionId)).toEqual(["pty-resident", "pty-moved"]);
  expect(killSession).not.toHaveBeenCalled();
});

it("closes all selected tabs, removes their workspace and selects its neighbor", async () => {
  const source = workspace("source", pane("left", "one"), pane("right", "two"));
  const neighbor = workspace("neighbor", pane("neighbor-pane", "kept"));
  const other = workspace("other", pane("other-pane", "also-kept"));
  useWorkspaceListStore.getState().setActiveWorkspace(source.id);
  useUiStore.getState().setZoomedPaneId("left");

  await handleSocketCommand("pane.close_tabs", { tabIds: ["one", "two"] });

  const state = useWorkspaceListStore.getState();
  expect(state.workspaces).toEqual([neighbor, other]);
  expect(state.activeWorkspaceId).toBe(neighbor.id);
  expect(useUiStore.getState().activePaneId).toBe("pty-kept");
  expect(useUiStore.getState().zoomedPaneId).toBeNull();
  expect(state.lastActivePaneByWorkspace).not.toHaveProperty(source.id);
  expect(savedIds()).toEqual(["neighbor", "other"]);
  expect(killSession.mock.calls).toEqual([["pty-one"], ["pty-two"]]);
});

it.each(["tab", "pane"] as const)("removes the workspace when the layout drops its final %s", kind => {
  const source = workspace("source", pane("p", "one"));
  const neighbor = workspace("neighbor", pane("q", "kept"));
  useWorkspaceListStore.getState().setActiveWorkspace(source.id);
  const layout = useWorkspaceLayoutStore.getState();
  const remove = (id: string) => kind === "tab"
    ? layout.removeTabFromPane(source.id, "p", id)
    : layout.removePaneFromWorkspace(source.id, id);
  remove("missing");
  expect(useWorkspaceListStore.getState().getWorkspace(source.id)).toEqual(source);
  remove(kind === "tab" ? "one" : "p");
  const state = useWorkspaceListStore.getState();
  expect(state.workspaces).toEqual([neighbor]);
  expect(state.activeWorkspaceId).toBe(neighbor.id);
  expect(useUiStore.getState().activePaneId).toBe("pty-kept");
  expect(killSession).not.toHaveBeenCalled();
});

it("shows the returning empty state when the last workspace loses all its tabs", async () => {
  workspace("last", pane("left", "one"), pane("right", "two"));
  await handleSocketCommand("pane.close_tabs", { tabIds: ["one", "two"] });
  const state = useWorkspaceListStore.getState();
  expect(state.workspaces).toEqual([]);
  expect(state.activeWorkspaceId).toBeNull();
  expect(savedIds()).toEqual([]);
  expect(resolveEmptyWorkspaceState({ workspaceCount: state.workspaces.length, setupOpen: false, hasCreatedWorkspace: true }))
    .toBe("returning");
});

it("keeps a newly created workspace and its launch menu through unrelated layout changes", async () => {
  const pending = workspace("pending");
  const launched = createWorkspaceAtCwd("C:/fixture");
  workspace("closing", pane("left", "one"), pane("right", "two"));
  await handleSocketCommand("pane.close_tabs", { tabIds: ["one", "two"] });
  const state = useWorkspaceListStore.getState();
  expect(state.getWorkspace(pending.id)?.panes).toEqual([]);
  expect(state.getWorkspace(launched)?.panes[0].tabs).toMatchObject([{ type: "launcher" }]);
});
