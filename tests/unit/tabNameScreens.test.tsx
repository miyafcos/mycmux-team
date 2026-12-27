// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import TabNameText from "../../src/components/common/TabNameText";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import { buildDashboardCards } from "../../src/components/dashboard/dashboardModel";
import { orderSource, projectHierarchy } from "../../src/components/dashboard/dashboardTabOrder";
import TabBar from "../../src/components/layout/TabBar";
import { useAutoNameRuntimeStore } from "../../src/stores/autoNameRuntimeStore";
import { usePetSettingsStore } from "../../src/stores/petSettingsStore";
import { toConfig } from "../../src/components/layout/SocketListener";
import { serializeOtherWindowPanes } from "../../src/lib/socketTabWindows";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { serializePaneForSocket } from "../../src/components/layout/socketCommands";
import { aggregateWorkspaceName } from "../../src/lib/autoWorkspaceNaming";
import { deriveAutoName } from "../../src/lib/autoNamePolicy";
import { namingBinding } from "../../src/lib/autoNameMaterial";
import type { StoredTabName } from "../../src/lib/ipc";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { applyTabNames, canRenameByAi, tabNameHint, tabNameKey } from "../../src/lib/tabNames";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import type { PaneTab, Workspace } from "../../src/types";

vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  hasTerminalBuffer: () => false, getTerminalWriteCounter: () => 0, getTerminalBufferLines: () => [],
}));

const kept = (name: string, project = "", attribute = "編集・制作", previous = ""): StoredTabName => ({
  name, number: 0, project, attribute, previous, namedAt: 1, askedAt: 1, textAt: 1, count: 1, countedTo: 1,
});
const terminal = (id: string, over: Partial<PaneTab> = {}): PaneTab =>
  ({ id, sessionId: `pty-${id}`, agentId: "claude", agentKind: "claude", type: "terminal", agentSessionId: `c-${id}`, ...over });
/** One pane for each tab, so that every tab is in front. */
const inFront = (...tabs: PaneTab[]): Workspace => ({
  id: "w1", name: "作業", nameSource: "auto", gridTemplateId: "1x1", status: "running", createdAt: 1,
  panes: tabs.map(tab => ({ id: `p-${tab.id}`, agentId: tab.agentId, sessionId: tab.sessionId, tabs: [tab], activeTabId: tab.id })),
});
const named = (workspace: Workspace) => aggregateWorkspaceName(workspace, new Map()).name;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSettingsStore.setState({ autoPaneNamingEnabled: true });
  useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useTabNameStore.setState({ names: {}, presses: {} });
});

describe("a name and its project on a screen", () => {
  it("updates the workspace tooltip with the displayed name before the next naming scan", async () => {
    const tab = terminal("front", { displayName: "動画の台本作り", displayNameSource: "auto" });
    const ws = inFront(tab, ...["一", "二", "三", "四"].map(id => terminal(id, { label: "作業" + id, labelSource: "user" })));
    const { descriptions } = useAutoNameRuntimeStore.getState();
    const { petDisplayMode } = usePetSettingsStore.getState();
    usePetSettingsStore.setState({ petDisplayMode: "none" });
    useWorkspaceListStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
    useAutoNameRuntimeStore.setState({ descriptions: new Map([[ws.id, "動画の台本作り"]]) });
    const host = document.createElement("div");
    const root = createRoot(host);
    const title = () => host.querySelector<HTMLElement>('[data-dnd-workspace-target-id="w1"] span[title^="作業"]')!.title;
    try {
      await act(async () => root.render(<TabBar onNewWorkspace={() => {}} onCloseWorkspace={() => {}} />));
      expect(title()).toContain("動画の台本作り");
      await act(async () => useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept("動画の字幕直し", "ひかりスタ") } }));
      expect(title()).toContain("動画の台本作り");
      await act(async () => applyTabNames());
      expect(title()).toBe("作業\n動画の字幕直し · ひかりスタ\n作業一\n作業二\n作業三\n作業四");
    } finally {
      await act(async () => root.unmount());
      useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
      useAutoNameRuntimeStore.setState({ descriptions });
      usePetSettingsStore.setState({ petDisplayMode });
    }
  });

  it("writes the project faint after the name, and leaves out one the heading says", async () => {
    const tab = terminal("a", { displayName: "国語の動画直し · ひかりスタ", displayNameSource: "auto" });
    useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept("国語の動画直し", "ひかりスタ") } });
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<TabNameText tab={tab} label="国語の動画直し · ひかりスタ" />));
    expect(host.textContent).toBe("国語の動画直し · ひかりスタ");
    expect(host.querySelector(".tab-name-project")?.textContent).toBe(" · ひかりスタ");
    await act(async () => root.render(<TabNameText tab={tab} label="国語の動画直し · ひかりスタ" besides={["ひかりスタ"]} />));
    expect(host.textContent).toBe("国語の動画直し");
    // A rule name has the same shape and is not an AI name.
    await act(async () => root.render(<TabNameText tab={tab} label="Codex · mycmux" />));
    expect(host.querySelector(".tab-name-project")).toBeNull();
    await act(async () => root.unmount());
  });

  it("splits only the active AI name, even beside identical manual and other-account names", async () => {
    const label = "国語の動画直し · ひかりスタ";
    const ai = terminal("a", { displayName: label, displayNameSource: "auto", agentAccountId: "first" });
    const manual = terminal("b", { label, labelSource: "user", displayName: label, displayNameSource: "auto" });
    const other = { ...ai, agentAccountId: "second" };
    const same = { ...ai, label, labelSource: "user" as const };
    useTabNameStore.setState({ names: { [tabNameKey(ai)]: kept("国語の動画直し", "ひかりスタ") } });
    const host = document.createElement("div");
    const root = createRoot(host);
    const names = () => Array.from(host.children, node => node.textContent);
    await act(async () => root.render(<>{[ai, manual, other, same].map((tab, i) =>
      <strong key={i}><TabNameText tab={tab} label={label} besides={["ひかりスタ"]} /></strong>)}</>));
    expect(names()).toEqual(["国語の動画直し", label, label, label]);
    await act(async () => { useAiSettingsStore.setState({ aiEnabled: false }); });
    expect(names()).toEqual([label, label, label, label]);
    await act(async () => { useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: false }); });
    expect(names()).toEqual([label, label, label, label]);
    await act(async () => root.unmount());
  });

  it("omits the folder registration named by the dashboard heading even with different separators", async () => {
    const tab = terminal("a", {
      cwd: "D:/school/language", displayName: "動画直し · 北斗学院 国語", displayNameSource: "auto",
    });
    useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept("動画直し", "北斗学院 国語") } });
    const cards = buildDashboardCards([inFront(tab)], {
      metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {}, lastLogAtBySession: {},
      attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {}, now: 1, hasTerminalBuffer: () => false,
    });
    const registry = [{ section: "anken", label: "北斗学院/国語", path: "D:/school" }];
    const [section] = projectHierarchy(orderSource(cards), registry, new Map()).sections;
    expect(section.title).toBe("北斗学院/国語");
    expect(section.rows[0].registeredProject).toBe("北斗学院 国語");
    const host = document.createElement("div");
    const root = createRoot(host);
    const show = async (registeredProject?: string) => act(async () => root.render(
      <DashboardCardRow card={cards[0]} heading={section.title} registeredProject={registeredProject}
        selected={false} open={false} now={1} hideWorkspaceBadge onSelect={() => {}} onJump={() => {}} />));
    await show(section.rows[0].registeredProject);
    expect(host.querySelector(".cmux-dash-row-title strong")?.textContent).toBe("動画直し");
    await show();
    expect(host.querySelector(".cmux-dash-row-title strong")?.textContent).toBe(tab.displayName);
    await act(async () => root.unmount());
  });

  it("keeps the launch title through a command, automatic naming, restart and manual rename", () => {
    const layout = useWorkspaceLayoutStore.getState();
    const workspace = inFront(terminal("base"));
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    const paneId = workspace.panes[0].id;
    layout.addTabToPaneWithOptions(workspace.id, paneId, {
      agentId: "claude", agentKind: "claude", agentSessionId: "story", label: "movie-fix6", labelSource: "launch", activate: false,
    });
    const current = () => useWorkspaceListStore.getState().workspaces[0];
    const tab = () => current().panes[0].tabs[1];
    expect(tab().launchLabel).toBe("movie-fix6");
    layout.setTabLabel(workspace.id, paneId, tab().id, "動画の直し", "ai");
    expect(tabNameHint(tab(), "動画の直し")).toEqual(["起動時の名前: movie-fix6"]);
    useTabNameStore.setState({ names: { [tabNameKey(tab())]: kept("国語の動画直し", "", "編集・制作", "動画の直し") } });
    applyTabNames();
    expect(tab()).toMatchObject({ label: "動画の直し", displayName: "国語の動画直し" });
    const restart = () => {
      const config = toConfig(current());
      expect(config.panes[0].tabs![1].launch_label).toBe("movie-fix6");
      useWorkspaceListStore.setState({ workspaces: [] });
      const { panes } = layout.restorePanes(config.id, config.panes, config.split_columns ?? null, "1x1");
      useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes }] });
    };
    restart();
    expect(tabNameHint(tab(), tab().displayName!)).toEqual(["前の名前: 動画の直し", "起動時の名前: movie-fix6"]);
    layout.setTabLabel(workspace.id, current().panes[0].id, tab().id, "私の名前");
    restart();
    expect(tabNameHint(tab(), "私の名前")).toEqual(["起動時の名前: movie-fix6"]);
    expect(tabNameHint(terminal("b", { label: "動画の直し", labelSource: "ai" }), "国語の動画直し")).toEqual([]);
    useWorkspaceListStore.setState({ workspaces: [] });
    applyTabNames();
  });

  it("tells the name before this one and the name it was started with", () => {
    useTabNameStore.setState({ names: { [tabNameKey(terminal("a"))]: kept("国語の動画直し", "", "編集・制作", "動画の直し") } });
    expect(tabNameHint(terminal("a", { label: "movie-fix6", labelSource: "launch" }), "国語の動画直し"))
      .toEqual(["前の名前: 動画の直し", "起動時の名前: movie-fix6"]);
    expect(tabNameHint(terminal("a", { label: "私の名前", labelSource: "user" }), "私の名前")).toEqual([]);
  });

  it("offers a new name only where the AI can put one", () => {
    expect(canRenameByAi(terminal("a"))).toBe(true);
    expect(canRenameByAi(terminal("a", { label: "movie-fix6", labelSource: "ai" }))).toBe(true);
    expect(canRenameByAi(terminal("a", { label: "私の名前", labelSource: "user" }))).toBe(false);
    expect(canRenameByAi(terminal("a", { agentKind: undefined, agentId: "shell-starter" }))).toBe(false);
    useAiSettingsStore.setState({ tabNamingAiEnabled: false });
    expect(canRenameByAi(terminal("a"))).toBe(false);
  });
});

describe("the name of a workspace", () => {
  const tabs = ["a", "b", "c", "d"].map(id => terminal(id));
  const keep = (...projects: string[]) => useTabNameStore.setState({
    names: Object.fromEntries(projects.map((project, index) => [tabNameKey(tabs[index]), kept(`仕事${index}`, project)])),
  });

  it("is the project of most of the conversations in front, or the two largest", () => {
    keep("ひかりスタ", "ひかりスタ", "ひかりスタ", "mycmux");
    expect(named(inFront(...tabs))).toBe("ひかりスタ");
    keep("北斗学院", "mycmux", "北斗学院", "mycmux");
    expect(named(inFront(...tabs))).toBe("北斗学院・mycmux");
  });

  it("is the attribute when the projects are scattered, without a count of the rest", () => {
    keep("ひかりスタ", "北斗学院", "mycmux", "ひかりスタ 国語");
    expect(named(inFront(...tabs))).toBe("制作");
  });

  it("is the tab's name when the only conversation in front has no project", () => {
    useTabNameStore.setState({ names: { [tabNameKey(terminal("a"))]: kept("請求書の作り直し") } });
    // The AI name is on the tab by the time the workspace is named.
    expect(named(inFront(terminal("a", { displayName: "請求書の作り直し", displayNameSource: "auto" }))))
      .toBe("請求書の作り直し");
  });

  it("keeps the current name when no conversation is in front", () => {
    keep("ひかりスタ");
    const behind = terminal("a");
    const shell: PaneTab = { id: "s", sessionId: "pty-s", agentId: "shell-starter", type: "terminal" };
    const workspace = inFront(shell);
    workspace.panes[0].tabs.push(behind);
    expect(named(workspace)).toBeNull();
  });

  it("counts only the tab each pane shows", () => {
    keep("ひかりスタ", "北斗学院");
    const workspace = inFront(tabs[0]);
    workspace.panes[0].tabs.push(tabs[1]);
    expect(named(workspace)).toBe("ひかりスタ");
  });

  it.each([true, false])("uses a manually named front conversation with an AI name behind it: %s", behind => {
    const front = terminal("a", { label: "人が付けた名前", labelSource: "user" });
    const workspace = inFront(front);
    workspace.panes[0].tabs.push(tabs[1]);
    const names = {
      [tabNameKey(front)]: kept("", "ひかりスタ"),
      [tabNameKey(tabs[1])]: kept(behind ? "後ろの仕事" : "", "北斗学院"),
    };
    useTabNameStore.setState({ names });
    expect(named(workspace)).toBe("ひかりスタ");
    useTabNameStore.setState({ names: { ...names, [tabNameKey(front)]: kept("") } });
    expect(named(workspace)).toBe("人が付けた名前");
  });

  it("counts front attributes even when people named every conversation", () => {
    const manual = tabs.map(tab => ({ ...tab, label: "自分の名前", labelSource: "user" as const }));
    useTabNameStore.setState({ names: Object.fromEntries(manual.map(tab => [tabNameKey(tab), kept("", "", "整理・事務")])) });
    expect(named(inFront(...manual))).toBe("事務");
  });

  it("leaves a single tab name or a registered project whole for the available width", () => {
    const name = "Internationalization修正";
    const tab = terminal("a", { displayName: name, displayNameSource: "auto" });
    useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept(name) } });
    expect(named(inFront(tab))).toBe(name);
    const project = "北斗学院 国語と算数の映像教材に使う資料の改訂";
    useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept(name, project) } });
    expect(named(inFront(tab))).toBe(project);
  });

  it.each([{ aiEnabled: false }, { tabNamingAiEnabled: false }])("uses the two main rule topics across front and hidden tabs with %o", off => {
    keep("ひかりスタ", "ひかりスタ", "ひかりスタ");
    const workspace = inFront(tabs[0]);
    workspace.name = "解説スライド制作・機材費見積・ほか 1";
    workspace.panes[0].tabs.push(tabs[1], tabs[2]);
    const meanings = new Map(["解説スライドを作る", "機材費の見積を作る", "動画を編集する"].map((text, index) => {
      const tab = tabs[index];
      return [tab.id, deriveAutoName({
        id: tab.id, workspaceId: workspace.id, binding: namingBinding(tab), contentKey: text, instructions: [text],
        files: [], activity: [], taskTitle: "", cwd: "", evidenceRefs: [tab.id],
      })] as const;
    }));
    expect(aggregateWorkspaceName(workspace, meanings).name).toBe("ひかりスタ");
    useAiSettingsStore.setState(off);
    expect(aggregateWorkspaceName(workspace, meanings).name).toBe("解説スライド制作・機材費見積");
  });
});

it.each(["launch", "user"] as const)("publishes the same %s label and display name from either window", source => {
  const tab = terminal("a", {
    label: source === "launch" ? "movie-fix6" : "私の名前", labelSource: source,
    displayName: "国語の動画直し · ひかりスタ", displayNameSource: "auto",
  });
  const workspace = inFront(tab);
  const [local] = serializePaneForSocket(workspace.panes[0], {
    activeSessionId: null, metadata: {}, processMetadata: {}, processMetadataAvailable: true,
    lastOutputBySession: {}, isTerminalMounted: () => false,
  }).tabs;
  const [remote] = serializeOtherWindowPanes([{ windowLabel: "peer", workspace: toConfig(workspace) }])[0].tabs;
  expect(local).toMatchObject({ label: tab.label, labelSource: source, display_name: tab.displayName });
  expect(remote).toMatchObject({ label: local.label, labelSource: local.labelSource, display_name: local.display_name });
});

it("tells other screens who set a tab's label, so that a person's name is what they show", () => {
  const tab = terminal("a", { label: "私の名前", labelSource: "user", displayName: "前の自動の名前" });
  const [row] = serializePaneForSocket(inFront(tab).panes[0], {
    activeSessionId: null, metadata: {}, processMetadata: {}, processMetadataAvailable: true,
    lastOutputBySession: {}, isTerminalMounted: () => false,
  }).tabs;
  expect(row).toMatchObject({ label: "私の名前", labelSource: "user", display_name: "前の自動の名前" });
});
