// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import {
  collectWebPaneTabs,
  webPaneBoundsForHost,
} from "../../src/components/workspace/WebPaneController";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { updateBrowserTabTitle } from "../../src/lib/browserTabTitles";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import type { PaneTab, Workspace } from "../../src/types";

function terminalTab(): PaneTab {
  return {
    id: "terminal-tab",
    sessionId: "terminal-session",
    agentId: "shell-starter",
    type: "terminal",
    cwd: "C:\\work",
    terminalSnapshot: ["keep me"],
  };
}

function workspaceWithTerminal(): Workspace {
  const tab = terminalTab();
  return {
    id: "workspace",
    name: "Workspace",
    gridTemplateId: "1x1",
    status: "running",
    createdAt: 1,
    panes: [{
      id: "pane",
      agentId: tab.agentId,
      sessionId: tab.sessionId,
      tabs: [tab],
      activeTabId: tab.id,
    }],
    splitColumns: [["pane"]],
  };
}

describe("web pane tab state", () => {
  beforeEach(() => {
    const workspace = workspaceWithTerminal();
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  });

  it("keeps browser titles separate and never overwrites a manual label", async () => {
    const layout = useWorkspaceLayoutStore.getState();
    for (const label of ["Browser", "ブラウザ"]) {
      layout.addWebTabToPane("workspace", "pane", { presetId: "browser", label });
    }
    const tabs = () => useWorkspaceListStore.getState().workspaces[0].panes[0].tabs;
    const [terminal, first, second] = tabs();
    updateBrowserTabTitle(first.id, "操作の手引き");
    updateBrowserTabTitle(second.id, "docs.example.test");
    updateBrowserTabTitle(terminal.id, "対象外");
    expect(tabs()[0]).toEqual(terminal);
    expect(getTabDisplayLabel(tabs()[1])).toBe("操作の手引き");
    expect(getTabDisplayLabel(tabs()[2])).toBe("docs.example.test");
    expect(tabs()[1].label).toBe("Browser");
    updateBrowserTabTitle(second.id, "索引");
    expect(getTabDisplayLabel(tabs()[2])).toBe("索引");
    const revision = useWorkspaceListStore.getState().layoutRevision;
    layout.setTabLabel("workspace", "pane", first.id, "資料");
    layout.setTabLabel("workspace", "pane", second.id, "参考書", "ai");
    updateBrowserTabTitle(first.id, "目次");
    updateBrowserTabTitle(second.id, "次の章");
    expect(getTabDisplayLabel(tabs()[1])).toBe("資料");
    expect(getTabDisplayLabel(tabs()[2])).toBe("参考書");
    expect(tabs()[1]).toMatchObject({ label: "資料", labelSource: "user" });
    expect(tabs()[2]).toMatchObject({ label: "参考書", labelSource: "ai" });
    expect(useWorkspaceListStore.getState().layoutRevision).toBe(revision + 2);
  });

  it("opens and closes a web tab without changing the existing terminal tab", () => {
    const before = structuredClone(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0]);
    const layout = useWorkspaceLayoutStore.getState();

    layout.addWebTabToPane("workspace", "pane", { presetId: "chatgpt", label: "ChatGPT" });
    const openedPane = useWorkspaceListStore.getState().workspaces[0].panes[0];
    const web = openedPane.tabs.find((tab) => tab.type === "web");
    expect(web).toMatchObject({ agentId: "web", type: "web", presetId: "chatgpt", label: "ChatGPT" });
    expect(openedPane.tabs[0]).toEqual(before);
    expect(collectWebPaneTabs(useWorkspaceListStore.getState().workspaces)).toEqual([
      { tabId: web!.id, presetId: "chatgpt" },
    ]);

    layout.removeTabFromPane("workspace", "pane", web!.id);
    const closedPane = useWorkspaceListStore.getState().workspaces[0].panes[0];
    expect(closedPane.tabs).toEqual([before]);
    expect(closedPane.activeTabId).toBe(before.id);
    expect(collectWebPaneTabs(useWorkspaceListStore.getState().workspaces)).toEqual([]);
  });

  it("uses logical DOM bounds and hides zero-sized hosts", () => {
    const host = document.createElement("div");
    host.getBoundingClientRect = () => ({
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      top: 20,
      right: 810,
      bottom: 620,
      left: 10,
      toJSON: () => ({}),
    });
    expect(webPaneBoundsForHost(host)).toEqual({ x: 10, y: 20, width: 800, height: 600 });

    host.getBoundingClientRect = () => ({
      x: 10,
      y: 20,
      width: 0,
      height: 600,
      top: 20,
      right: 10,
      bottom: 620,
      left: 10,
      toJSON: () => ({}),
    });
    expect(webPaneBoundsForHost(host)).toBeNull();
  });
});
