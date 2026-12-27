import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Pane, PaneTab, Workspace } from "../../src/types";
import type { WindowFragment } from "../../src/lib/ipc";

const NOW = 1_800_000_000_000;

function conversation(id: string, overrides: Partial<PaneTab> = {}): PaneTab {
  return {
    id,
    sessionId: `session-${id}`,
    agentId: "shell-starter",
    type: "terminal",
    label: `会話${id}`,
    labelSource: "user",
    agentKind: "claude",
    agentSessionId: `conversation-${id}`,
    origin: { kind: "human" },
    ...overrides,
  };
}
const child = (id: string, parent: string, overrides: Partial<PaneTab> = {}) =>
  conversation(id, { origin: { kind: "agent", parentTabId: parent }, delegatedAt: NOW, ...overrides });
const launcher = (id: string): PaneTab => ({ id, sessionId: `session-${id}`, agentId: "shell-starter", type: "launcher" });
const web = (id: string): PaneTab => ({ id, sessionId: `session-${id}`, agentId: "shell-starter", type: "web", label: `頁${id}` });

function pane(id: string, tabs: PaneTab[], pinnedTabId?: string): Pane {
  return {
    id,
    agentId: tabs[0].agentId,
    sessionId: tabs[0].sessionId,
    activeTabId: tabs[0].id,
    tabs,
    label: `欄${id}`,
    ...(pinnedTabId ? { pinnedTabId } : {}),
  };
}

function workspace(id: string, name: string, panes: Pane[], more: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name,
    gridTemplateId: panes.length === 1 ? "1x1" : panes.length === 2 ? "2x1" : panes.length === 3 ? "3x1" : "4x1",
    status: "running",
    createdAt: NOW,
    color: `color-${id}`,
    pet: "clawd",
    panes,
    splitColumns: panes.map((item) => [item.id]),
    columnWidths: panes.map((_, index) => 300 + index * 100),
    rowHeightsPerCol: panes.map(() => [700]),
    ...more,
  };
}

/** Two projects spread over three workspaces, with menus, a page and a child. */
function scattered(): Workspace[] {
  return [
    workspace("ws-a", "作業 A", [
      pane("a1", [conversation("c1"), child("k1", "c1")]),
      pane("a2", [launcher("l1")]),
    ], { nameSource: "auto" }),
    workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")]), pane("b2", [web("w1")])], { nameSource: "auto" }),
    workspace("ws-c", "作業 C", [pane("c1", [conversation("c2")]), pane("c2", [conversation("d2")])], { nameSource: "auto" }),
    workspace("ws-d", "作業 D", [pane("d1", [launcher("l2")])], { nameSource: "auto" }),
  ];
}
const LABELS = new Map<string, { project: string; attribute: string }>([
  ...["c1", "c2", "c3", "c4", "k1"].map((id) => [id, { project: "ひかりスタ", attribute: "編集・制作" }] as [string, { project: string; attribute: string }]),
  ...["d1", "d2", "d3"].map((id) => [id, { project: "北斗学院", attribute: "整理・事務" }] as [string, { project: string; attribute: string }]),
]);

async function loadModules() {
  const internals = await (await import("./helpers/groupingTestEntrypoint")).loadGroupingInternalsForTests();
  return {
    ...internals,
    kind: await import("../../src/components/layout/kindGrouping"),
    kindPlan: await import("../../src/components/layout/kindGroupingPlan"),
    edit: await import("../../src/components/layout/groupingEdit"),
    drafts: await import("../../src/lib/launcherDrafts"),
    sessions: await import("../../src/lib/tearout/sessionAttachment"),
    metadata: await import("../../src/stores/paneMetadataStore"),
  };
}

let modules: Awaited<ReturnType<typeof loadModules>>;
let seed = 0;

const store = () => modules.workspaceStore.useWorkspaceListStore.getState();
const workspaces = () => store().workspaces;
const find = (tabId: string) => {
  for (const item of workspaces()) for (const itemPane of item.panes) {
    if (itemPane.tabs.some((tab) => tab.id === tabId)) return { workspace: item, pane: itemPane };
  }
  return null;
};
const activeSession = () => modules.uiStore.useUiStore.getState().activePaneId;
const allLive = () => new Set(workspaces().flatMap((item) => item.panes.flatMap((itemPane) => itemPane.tabs.map((tab) => tab.sessionId))));
const shape = () => workspaces().map((item) => ({
  id: item.id,
  name: item.name,
  nameSource: item.nameSource,
  columns: item.splitColumns!.map((column) => column.map((id) => {
    const found = item.panes.find((candidate) => candidate.id === id)!;
    return [found.pinnedTabId ?? "", ...found.tabs.map((tab) => tab.id)];
  })),
  widths: item.columnWidths,
}));

function seedStores(layout: Workspace[], activeWorkspaceId = "ws-a", activeTabSession = "session-c1") {
  modules.runtime.__resetGroupingRuntimeForTests();
  modules.persistence.__resetPersistenceCoordinatorForTests();
  modules.persistence.markPersistentSchemaSupported(1);
  modules.runtime.recordPersistentSchemaState({ loadedSchemaVersion: 1, migrationComplete: true });
  modules.workspaceStore.useWorkspaceListStore.setState({
    workspaces: structuredClone(layout),
    layoutRevision: 0,
    activeWorkspaceId,
    lastActivePaneByWorkspace: { [activeWorkspaceId]: activeTabSession },
  });
  modules.uiStore.useUiStore.setState({ activePaneId: activeTabSession, lastActivePaneId: activeTabSession, focusRevision: 0 });
}

function tabsNow() {
  return modules.kindPlan.collectKindTabs({
    workspaces: workspaces(),
    activeWorkspaceId: store().activeWorkspaceId,
    activeSessionId: activeSession(),
    metadata: {},
    labels: LABELS,
    sentAnswer: () => "not_sent",
  });
}

function calculate(capacity: number, key: "kind" | "keep_named" = "kind", rows: 1 | 2 = 1) {
  const tabs = tabsNow();
  const names = modules.kindPlan.kindWorkspaceNames(workspaces());
  const source = modules.kind.planByCapacity(tabs, capacity, names.manual, names.all).plans.find((plan) => plan.key === key)!;
  return modules.kindPlan.toGroupingPlan(workspaces(), tabs, source, rows);
}

function prepare(plan: ReturnType<typeof calculate>["plan"]) {
  return modules.adapter.prepareGroupingAtStoreBoundary(plan, {
    baseline: modules.kindPlan.kindBaseline(workspaces()),
    activeWorkspaceId: store().activeWorkspaceId,
    activeSessionId: activeSession(),
    allocationSeed: `kind-${seed++}`,
    createdAt: NOW,
    newWorkspaceDefaults: { status: "running" },
  });
}

function apply(plan: ReturnType<typeof calculate>["plan"], live: ReadonlySet<string> | undefined = allLive()) {
  const prepared = prepare(plan);
  if (!prepared.ok) throw new Error(`prepare failed: ${prepared.errors.join(" / ")} ${JSON.stringify(prepared.stale)}`);
  return { expected: prepared.ticket.transaction.expected, result: modules.adapter.commitGroupingAtStoreBoundary(plan, prepared.ticket, live).commit };
}
const undo = () => modules.adapter.undoGroupingAtStoreBoundary();

/** Another way to arrange: these tabs go together, one pane for each list, and the rest stay. */
function gather(panes: string[][], workspaceId?: string): ReturnType<typeof calculate>["plan"] {
  const tabIds = panes.flat();
  return {
    planId: "gather", title: "稼働中だけ", rationale: "", strategy: "active_watch",
    groups: [{
      groupId: "live", title: "稼働中", disposition: "reorganize", adopted: true, tabIds,
      destination: workspaceId ? { kind: "existing_workspace", workspaceId } : { kind: "new_workspace", proposedName: "稼働中" },
      layout: { columns: panes.map((ids) => ({ panes: [{ title: "稼働中", role: "unspecified" as const, tabIds: ids }] })) },
    }],
    unassignedTabIds: workspaces().flatMap((item) => item.panes.flatMap((itemPane) => itemPane.tabs.map((tab) => tab.id)))
      .filter((id) => !tabIds.includes(id)),
    warnings: [],
  };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  modules = await loadModules();
  for (const id of [...modules.drafts.launcherDraftTabIds()]) modules.drafts.clearLauncherDraft(id);
  seedStores(scattered());
}, 120_000);

describe("kind grouping: the tabs it arranges", () => {
  it("takes every kind of tab, and counts as talked with what a person opened or wrote to", () => {
    seedStores([workspace("ws-a", "机", [
      pane("p1", [conversation("人", { origin: undefined }), child("子", "人"), child("送った子", "人"),
        child("古い子", "人"), conversation("任された", { origin: undefined, delegatedByTabId: "人" })]),
      pane("p2", [conversation("端末", { agentKind: undefined, agentSessionId: undefined }),
        conversation("奥の端末", { agentKind: undefined, agentSessionId: undefined }), launcher("起動"), web("頁")]),
      pane("p3", [conversation("予定", { lifecycle: "declared" })]),
    ])], "ws-a", "session-人");
    const answers: Record<string, "sent" | "not_sent" | "unknown"> = { "session-送った子": "sent", "session-古い子": "unknown" };
    const tabs = modules.kindPlan.collectKindTabs({
      workspaces: workspaces(), activeWorkspaceId: "ws-a", activeSessionId: "session-人", metadata: {},
      sentAnswer: (ids) => answers[ids[0]!] ?? "not_sent",
    });
    expect(tabs.map((tab) => [tab.id, tab.human, tab.type, tab.column])).toEqual([
      ["人", true, "terminal", 0], ["子", false, "terminal", 0], ["送った子", true, "terminal", 0],
      ["古い子", false, "terminal", 0], ["任された", false, "terminal", 0], ["端末", true, "terminal", 1],
      ["奥の端末", false, "terminal", 1], ["起動", false, "launcher", 1], ["頁", false, "web", 1],
      ["予定", true, "terminal", 2],
    ]);
  });

  it("counts the conversations of the other windows once", () => {
    const config = (id: string, tabs: unknown[]) => ({ id, panes: [{ tabs }] });
    const talk = { type: "terminal", agent_kind: "claude" };
    const fragments = [
      { window_label: "main", workspaces: [config("own", [talk])] },
      { window_label: "w2", workspaces: [config("x", [talk, talk, { type: "terminal" }, { type: "web" }]), config("own", [talk])] },
      { window_label: "w3", pending: true, workspaces: [config("x", [talk])] },
    ] as unknown as WindowFragment[];
    expect(modules.kindPlan.countOtherWindowConversations(fragments, "main", ["own"])).toBe(2);
  });
});

describe("kind grouping: apply and undo", () => {
  it("closes empty menus and emptied workspaces, then restores all of it and applies again", () => {
    const before = shape();
    const first = calculate(8);
    const preview = prepare(first.plan);
    expect(preview.ok && preview.ticket.transaction.expected.emptyWorkspaceIds).toEqual(["ws-a", "ws-b", "ws-d"]);
    expect(first.plan.closeTabIds).toEqual(["l1", "l2"]);

    expect(apply(first.plan).result).toMatchObject({ ok: true });
    expect(workspaces().map((item) => [item.id, item.name, item.nameSource])).toEqual([["ws-c", "ひかりスタ・北斗学院", "auto"]]);
    expect(find("l1")).toBeNull();
    // One row of equal widths, the child behind its parent; the page that was showing stays in front.
    expect(workspaces()[0].splitColumns).toHaveLength(5);
    expect(find("c1")!.pane.tabs.map((tab) => tab.id)).toEqual(["c1", "k1"]);
    expect(find("w1")!.pane.activeTabId).toBe("w1");
    expect(workspaces()[0].columnWidths).toEqual([1, 1, 1, 1, 1]);
    expect(workspaces()[0].color).toBe("color-ws-c");

    expect(undo()).toEqual({ ok: true });
    expect(shape()).toEqual(before);
    expect(find("l1")!.pane.id).toBe("a2");

    expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
    expect(workspaces()).toHaveLength(1);
  });

  it("keeps the automatic name when only a web page is in front", () => {
    seedStores([workspace("ws-a", "作業 A", [
      pane("a1", [web("w1"), child("k1", "closed")]),
    ], { nameSource: "auto" })], "ws-a", "session-w1");
    expect(apply(calculate(4).plan).result).toMatchObject({ ok: true });
    expect(workspaces()[0]).toMatchObject({ name: "作業 A", nameSource: "auto" });
  });

  it("counts only conversations when naming a mixed workspace", () => {
    seedStores([workspace("ws-a", "作業 A", [
      pane("a1", [conversation("c1")]), pane("a2", [web("w1")]),
      pane("a3", [{ ...web("w2"), type: "browser" }]),
      pane("a4", [conversation("shell", { agentKind: undefined, agentSessionId: undefined })]),
    ], { nameSource: "auto" })]);
    expect(apply(calculate(4).plan).result).toMatchObject({ ok: true });
    expect(workspaces()[0]).toMatchObject({ name: "ひかりスタ", nameSource: "auto" });
  });

  it("puts an orphan behind a conversation of its project before the page in its pane", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [web("w1"), child("k1", "closed")])], { nameSource: "auto" }),
    ]);
    expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
    expect(find("k1")!.pane.activeTabId).toBe("c1");
    expect(find("w1")!.pane.tabs.map((tab) => tab.id)).toEqual(["w1"]);
  });

  it("keeps row order and rejects a second identical arrangement despite fresh pane IDs", () => {
    seedStores([workspace("ws-a", "作業 A", ["c1", "c2", "c3", "c4"].map((id) =>
      pane(`p-${id}`, [conversation(id)])), { nameSource: "auto" })]);
    const first = apply(calculate(4, "kind", 2).plan);
    expect(first.result).toMatchObject({ ok: true });
    expect(first.expected.movedTabIds).toEqual(["c3", "c4"]);
    expect(first.expected.keptTabIds).toEqual(["c1", "c2"]);
    const previous = modules.runtime.groupingUndoRepository.get();
    const second = apply(calculate(4, "kind", 2).plan);
    expect(second.expected.movedTabIds).toEqual([]);
    expect(second.result).toMatchObject({ ok: false, kind: "invalid_input" });
    expect(modules.runtime.groupingUndoRepository.get()).toEqual(previous);
    expect(shape()[0].columns.map((column) => column.map(([, id]) => id))).toEqual([["c1", "c3"], ["c2", "c4"]]);
  });

  it("leaves a launch menu with unsent input where it is", () => {
    modules.drafts.setLauncherDraft("l2", "query", "続き");
    const { plan } = calculate(8);
    expect(plan.closeTabIds).toEqual(["l1"]);
    expect(apply(plan).result).toMatchObject({ ok: true });
    expect(find("l2")!.workspace.id).toBe("ws-d");
    expect(find("l2")!.pane.id).toBe("d1");
  });

  it("refuses to close a menu that got input after the preview", () => {
    const { plan } = calculate(8);
    const prepared = prepare(plan);
    if (!prepared.ok) throw new Error("prepare failed");
    modules.drafts.setLauncherDraft("l1", "query", "続き");
    const { commit } = modules.adapter.commitGroupingAtStoreBoundary(plan, prepared.ticket, allLive());
    expect(commit).toMatchObject({ ok: false, kind: "preview_stale" });
    expect(find("l1")).not.toBeNull();
  });

  it("stops undo when a tab other than the closed menus has gone", () => {
    expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
    modules.workspaceStore.useWorkspaceListStore.setState((state) => ({
      workspaces: state.workspaces.map((item) => ({
        ...item,
        panes: item.panes.map((itemPane) => ({ ...itemPane, tabs: itemPane.tabs.filter((tab) => tab.id !== "k1") })),
      })),
    }));
    expect(undo()).toMatchObject({ ok: false });
    expect(find("l1")).toBeNull();
  });

  it("keeps a pinned tab in its pane and makes every width equal", () => {
    const layout = scattered();
    layout[2] = workspace("ws-c", "作業 C", [pane("c1", [conversation("c2")], "c2"), pane("c2", [conversation("d2")])], { nameSource: "auto" });
    seedStores(layout);
    expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
    expect(find("c2")!.workspace.id).toBe("ws-c");
    expect(find("c2")!.pane).toMatchObject({ id: "c1", pinnedTabId: "c2" });
    for (const item of workspaces()) {
      expect(item.columnWidths).toEqual(item.splitColumns!.map(() => 1));
      expect(item.rowHeightsPerCol).toEqual(item.splitColumns!.map((column) => column.map(() => 1)));
    }
    expect(undo()).toEqual({ ok: true });
    expect(workspaces()[2].columnWidths).toEqual([300, 400]);
  });

  it("does not let an edit move a pinned tab", () => {
    const layout = scattered();
    layout[2] = workspace("ws-c", "作業 C", [pane("c1", [conversation("c2")], "c2"), pane("c2", [conversation("d2")])], { nameSource: "auto" });
    seedStores(layout);
    const { plan } = calculate(2);
    const other = plan.groups.find((group) => !group.tabIds.includes("c2"))!;
    const edited = modules.edit.applyEditCommand(modules.edit.beginGroupingEdit(plan), {
      kind: "reassign_tabs", tabIds: ["c2"], target: { kind: "group", groupId: other.groupId },
    }).plan;
    const prepared = prepare(edited);
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.errors.join(" ")).toContain("固定したタブ");
  });

  it("follows the selected tab into a workspace that is not the neighbor", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")]), pane("b2", [conversation("d2")])], { nameSource: "auto" }),
      workspace("ws-c", "作業 C", [pane("c1", [conversation("c2")]), pane("c2", [conversation("c3")])], { nameSource: "auto" }),
    ]);
    expect(apply(calculate(3).plan).result).toMatchObject({ ok: true });
    expect(workspaces().map((item) => item.id)).toEqual(["ws-b", "ws-c"]);
    expect(find("c1")!.workspace.id).toBe("ws-c");
    expect(store().activeWorkspaceId).toBe("ws-c");
    expect(activeSession()).toBe("session-c1");
  });

  it("opens the tab in front of the same workspace when the selected menu closes", () => {
    seedStores(scattered(), "ws-a", "session-l1");
    expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
    // Its workspace empties, so the selection goes with the tab that was showing there.
    expect(store().activeWorkspaceId).toBe("ws-c");
    expect(activeSession()).toBe("session-c1");
    expect(undo()).toEqual({ ok: true });
    expect(find("l1")).not.toBeNull();
  });

  describe("from the dashboard, which takes focus away", () => {
    const ui = () => modules.uiStore.useUiStore.getState();
    const openDashboard = () => ui().setActivePaneId(null);
    const look = (tabId: string) => {
      store().setActiveWorkspace(find(tabId)!.workspace.id);
      ui().setActivePaneId(`session-${tabId}`);
    };
    // The apply moves c1 into ws-c, an id that stood for c2 and c3 before it.
    const seed = () => seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")]), pane("b2", [conversation("d2")])], { nameSource: "auto" }),
      workspace("ws-c", "作業 C", [pane("c1", [conversation("c2")]), pane("c2", [conversation("c3")])], { nameSource: "auto" }),
    ]);

    it("undo goes back to the workspace that was shown", () => {
      seed();
      openDashboard();
      const before = shape();
      expect(apply(calculate(3).plan).result).toMatchObject({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-c");
      expect(ui().activePaneId).toBe("session-c1");

      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(shape()).toEqual(before);
      expect(store().activeWorkspaceId).toBe("ws-a");
      expect(store().lastActivePaneByWorkspace["ws-a"]).toBe("session-c1");
      // The dashboard is still in front.
      expect(ui()).toMatchObject({ activePaneId: null, lastActivePaneId: "session-c1" });
    });

    // The dashboard takes the focus away before the apply, and a workspace remembers a tab only when someone leaves it.
    it.each([
      ["the apply shows a neighbor", () => conversation("k1"), () => gather([["d1"], ["k1"]])],
      ["the apply closes it", () => launcher("k1"), () => calculate(3).plan],
    ])("undo goes back to the tab that was in use when %s", (_, inUse, plan) => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [conversation("d1")]), pane("a2", [inUse()])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")])], { nameSource: "auto" }),
      ], "ws-a", "session-d1");
      ui().setActivePaneId("session-k1");
      openDashboard();
      expect(apply(plan()).result).toMatchObject({ ok: true });
      expect(ui().activePaneId).not.toBe("session-k1");
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-a");
      expect(ui()).toMatchObject({ activePaneId: null, lastActivePaneId: "session-k1" });
      expect(store().lastActivePaneByWorkspace["ws-a"]).toBe("session-k1");
    });

    it("undo goes back to a launch menu that the apply closed", () => {
      seedStores(scattered(), "ws-d", "session-l2");
      openDashboard();
      expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
      expect(find("l2")).toBeNull();
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-d");
    });

    it("undo follows a tab opened after the apply", () => {
      seed();
      openDashboard();
      expect(apply(calculate(3).plan).result).toMatchObject({ ok: true });
      look("d2");
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-b");
      look("c1");
      openDashboard();

      expect(apply(calculate(3).plan).result).toMatchObject({ ok: true });
      // Another tab of the workspace the apply showed: its old place counts, not the id.
      look("c3");
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-c");
      expect(store().lastActivePaneByWorkspace["ws-c"]).toBe("session-c3");
    });

    it("undo follows a tab chosen again after another workspace", () => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [launcher("l1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("c1")])], { nameSource: "auto" }),
        workspace("ws-c", "作業 C", [pane("c1", [conversation("d1")])], { nameSource: "auto" }),
      ], "ws-a", "session-l1");
      openDashboard();
      expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
      const shown = store().activeWorkspaceId!;
      const tab = find("c1")!.workspace.id === shown ? "c1" : "d1";
      look(tab === "c1" ? "d1" : "c1");
      look(tab);
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe(find(tab)!.workspace.id);
      expect(store().activeWorkspaceId).not.toBe("ws-a");
    });

    it("undo brings a tab forward that was left through the dashboard", () => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("d2"), conversation("d1")], "d2")], { nameSource: "auto" }),
      ]);
      expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
      expect(find("d1")!.workspace.id).not.toBe("ws-b");
      look("d1");
      openDashboard();
      store().setActiveWorkspace("ws-a");
      expect(undo()).toEqual({ ok: true });
      expect(find("d1")!.pane.activeTabId).toBe("d1");
    });

    it("undo leaves the tab in front of a workspace that was not opened", () => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("d1"), conversation("d2")])], { nameSource: "auto" }),
        workspace("ws-c", "作業 C", [pane("c1", [conversation("c2")]), pane("c2", [conversation("c3")])], { nameSource: "auto" }),
      ]);
      // d2 was used there last, then d1 came to the front without anyone opening the workspace.
      modules.workspaceStore.useWorkspaceListStore.setState({
        lastActivePaneByWorkspace: { "ws-a": "session-c1", "ws-b": "session-d2" },
      });
      openDashboard();
      expect(apply(calculate(4).plan).result).toMatchObject({ ok: true });
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(find("d1")!.pane.activeTabId).toBe("d1");
    });

    it("undo puts the closed launch menu back in front of the conversation it covered", () => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [launcher("l1"), conversation("c1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")])], { nameSource: "auto" }),
      ], "ws-a", "session-l1");
      openDashboard();
      expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
      expect(ui().activePaneId).toBe("session-c1");
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(find("l1")!.pane.activeTabId).toBe("l1");
      expect(store().lastActivePaneByWorkspace["ws-a"]).toBe("session-l1");
    });

    it("the apply focuses a tab in front, and closing the dashboard on it opens nothing", () => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [launcher("l1"), web("w1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("c1")])], { nameSource: "auto" }),
      ], "ws-a", "session-l1");
      openDashboard();
      expect(apply(calculate(4).plan).result).toMatchObject({ ok: true });
      expect(find("w1")!.pane.activeTabId).toBe("c1");
      expect(ui().activePaneId).toBe("session-c1");
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-a");
      expect(find("l1")!.pane.activeTabId).toBe("l1");
    });

    it("undo remembers the tab it puts in front when two of one pane were opened", () => {
      const shared = { ...pane("b1", [conversation("c2"), conversation("c3")], "c2"), activeTabId: "c3", sessionId: "session-c3" };
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [conversation("d1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [shared], { nameSource: "auto" }),
      ], "ws-a", "session-d1");
      modules.workspaceStore.useWorkspaceListStore.setState({
        lastActivePaneByWorkspace: { "ws-a": "session-d1", "ws-b": "session-c3" },
      });
      openDashboard();
      expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
      expect(find("c2")!.workspace.id).not.toBe(find("c3")!.workspace.id);
      for (const tabId of ["c2", "c3", "d1"]) look(tabId);
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(find("c3")!.pane.activeTabId).toBe("c3");
      expect(store().lastActivePaneByWorkspace).toEqual({ "ws-a": "session-d1", "ws-b": "session-c3" });
    });

    it("undo brings a tab forward that the apply uncovered and someone then used", () => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [conversation("c1"), conversation("c2")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")])], { nameSource: "auto" }),
      ], "ws-b", "session-d1");
      openDashboard();
      expect(apply(gather([["d1"], ["c1"]])).result).toMatchObject({ ok: true });
      expect(find("c2")!.pane.activeTabId).toBe("c2");
      for (const tabId of ["d1", "c2", "d1"]) look(tabId);
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(find("c1")!.pane.id).toBe(find("c2")!.pane.id);
      expect(find("c2")!.pane.activeTabId).toBe("c2");
    });

    // The apply can be told nothing when the running terminals cannot be read. Undo looks for itself.
    it.each([true, false])("undo of any arrangement starts nothing in the workspace it brings back (told: %s)", (told) => {
      seedStores([
        workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
        workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")]), pane("b2", [conversation("d2")])], { nameSource: "auto" }),
      ]);
      const { isTearoutSessionDormant: held } = modules.sessions;
      for (const id of ["c1", "d1"]) modules.metadata.usePaneMetadataStore.getState().setVolatileMetadata(`session-${id}`, { ptyAlive: true });
      openDashboard();
      const plan = gather([["d1"]]);
      const prepared = prepare(plan);
      if (!prepared.ok) throw new Error(prepared.errors.join(" / "));
      expect(modules.adapter.commitGroupingAtStoreBoundary(plan, prepared.ticket,
        told ? new Set(["session-c1", "session-d1"]) : undefined).commit).toMatchObject({ ok: true });
      // It stays the front of its pane, out of view, where it starts when someone opens it.
      expect(held("session-d2")).toBe(false);
      look("d1");
      openDashboard();
      expect(undo()).toEqual({ ok: true });
      expect(store().activeWorkspaceId).toBe("ws-b");
      expect(["c1", "d1", "d2"].map((id) => held(`session-${id}`))).toEqual([false, false, true]);
    });
  });

  it("starts nothing after a restart, nor on undo, and lets other workspaces start when opened", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")]), pane("b2", [conversation("d1"), child("k2", "d1")])], { nameSource: "auto" }),
      workspace("ws-c", "作業 C", [pane("c1", [conversation("c3")]), pane("c2", [conversation("d2")])], { nameSource: "auto" }),
    ]);
    const { isTearoutSessionDormant: held } = modules.sessions;
    // One terminal is running; even the one on screen is not.
    expect(apply(calculate(3).plan, new Set(["session-d1"])).result).toMatchObject({ ok: true });
    expect(held("session-d1")).toBe(false);
    const front = workspaces().map((item) => item.panes.map((itemPane) => itemPane.tabs.find((tab) => tab.id === itemPane.activeTabId)!));
    const shown = front.flat().filter((tab) => tab.id !== "d1");
    expect(shown.every((tab) => held(tab.sessionId))).toBe(true);
    expect(held("session-c1")).toBe(true);
    expect(held("session-k2")).toBe(false);

    const other = workspaces().find((item) => item.id !== store().activeWorkspaceId)!;
    modules.workspaceStore.useWorkspaceListStore.setState({ activeWorkspaceId: other.id });
    expect(other.panes.some((itemPane) => held(itemPane.sessionId))).toBe(false);
    expect(held("session-c2")).toBe(true);

    const waits = shown.filter((tab) => held(tab.sessionId));
    expect(waits.length).toBeLessThan(shown.length);
    expect(undo()).toEqual({ ok: true });
    // What started keeps running, and nothing else begins until its workspace is opened.
    expect(shown.filter((tab) => held(tab.sessionId))).toEqual(waits);
    for (const id of ["ws-a", "ws-b", "ws-c"]) {
      if (id !== store().activeWorkspaceId) store().setActiveWorkspace(id);
    }
    expect(waits.filter((tab) => held(tab.sessionId)).every((tab) => find(tab.id)!.workspace.id === "ws-a")).toBe(true);
  });

  it("undo leaves a workspace that was never opened as it is, even while the apply had its id on screen", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")]), pane("b2", [conversation("c3")])], { nameSource: "auto" }),
    ]);
    const { isTearoutSessionDormant: held } = modules.sessions;
    expect(apply(calculate(3).plan, new Set(["session-c1"])).result).toMatchObject({ ok: true });
    // The three share ws-b now, and only c1 runs.
    expect(store().activeWorkspaceId).toBe("ws-b");
    expect(["c1", "c2", "c3"].map((id) => held(`session-${id}`))).toEqual([false, true, true]);
    modules.uiStore.useUiStore.getState().setActivePaneId(null);
    expect(undo()).toEqual({ ok: true });
    expect(store().activeWorkspaceId).toBe("ws-a");
    // ws-b stays mounted behind ws-a, so a tab without its mark would start there.
    expect(["c1", "c2", "c3"].map((id) => held(`session-${id}`))).toEqual([false, true, true]);
    store().setActiveWorkspace("ws-b");
    expect(["c2", "c3"].some((id) => held(`session-${id}`))).toBe(false);
  });

  it("undo starts nothing while the workspace it returns to comes on screen", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")]), pane("a2", [conversation("d1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")]), pane("b2", [conversation("c3")]), pane("b3", [conversation("d2")])], { nameSource: "auto" }),
    ]);
    const { isTearoutSessionDormant: held } = modules.sessions;
    expect(apply(calculate(3).plan, new Set(["session-c1", "session-d1"])).result).toMatchObject({ ok: true });
    const shown = store().activeWorkspaceId!;
    const unopened = workspaces().find((item) => item.id !== shown)!;
    const waits = unopened.panes.map((itemPane) => itemPane.sessionId).filter(held);
    expect(waits.length).toBeGreaterThan(0);
    // The old layout uses the id those tabs wait for, with other tabs in it.
    expect(["ws-a", "ws-b"]).toContain(unopened.id);
    modules.uiStore.useUiStore.getState().setActivePaneId(null);
    expect(undo()).toEqual({ ok: true });
    expect(waits.every(held)).toBe(true);
  });

  it("undo knows a terminal that was opened or ended since the apply", () => {
    const layout = [
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")]), pane("b2", [conversation("c3")])], { nameSource: "auto" }),
    ];
    seedStores(layout);
    const { isTearoutSessionDormant: held, startDormantTearoutSession: press } = modules.sessions;
    expect(apply(calculate(3).plan, new Set(["session-c1", "session-c3"])).result).toMatchObject({ ok: true });
    press("session-c2");
    modules.metadata.usePaneMetadataStore.getState().setVolatileMetadata("session-c3", { ptyAlive: false });
    expect(undo()).toEqual({ ok: true });
    expect(held("session-c2")).toBe(false);
    expect(held("session-c3")).toBe(true);
  });

  it("undo keeps the button of a conversation that was started and has stopped again", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")]), pane("b2", [conversation("c3")])], { nameSource: "auto" }),
    ]);
    const { isTearoutSessionDormant: held, startDormantTearoutSession: press } = modules.sessions;
    const alive = (id: string, ptyAlive: boolean) =>
      modules.metadata.usePaneMetadataStore.getState().setVolatileMetadata(id, { ptyAlive });
    expect(apply(calculate(3).plan, new Set(["session-c1"])).result).toMatchObject({ ok: true });
    for (const id of ["session-c2", "session-c3"]) {
      press(id);
      alive(id, true);
    }
    alive("session-c2", false);
    expect(undo()).toEqual({ ok: true });
    expect(["c1", "c2", "c3"].map((id) => held(`session-${id}`))).toEqual([false, true, false]);
  });

  it("ends the zoom of a pane whose tab the apply moved out", () => {
    const pinned = pane("a1", [conversation("d1"), conversation("c1")], "d1");
    seedStores([workspace("ws-a", "作業 A", [{ ...pinned, activeTabId: "c1", sessionId: "session-c1" }], { nameSource: "auto" })]);
    const zoom = () => modules.uiStore.useUiStore.getState().zoomedPaneId;
    modules.uiStore.useUiStore.getState().setZoomedPaneId("a1");
    expect(apply(calculate(2).plan).result).toMatchObject({ ok: true });
    expect(find("d1")!.pane.id).toBe("a1");
    expect(find("c1")!.pane.id).not.toBe("a1");
    expect(zoom()).toBeNull();
    // A zoomed pane that still has the tab in use stays zoomed.
    expect(undo()).toEqual({ ok: true });
    modules.uiStore.useUiStore.getState().setZoomedPaneId("a1");
    modules.uiStore.useUiStore.getState().setActivePaneId("session-d1");
    modules.workspaceStore.useWorkspaceListStore.setState({ lastActivePaneByWorkspace: { "ws-a": "session-d1" } });
    expect(apply(calculate(2).plan).result).toMatchObject({ ok: true });
    expect(zoom()).toBe("a1");
  });

  it("keeps the zoom of the pane in use, though its workspace remembers another tab", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")]), pane("a2", [conversation("c2")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")])], { nameSource: "auto" }),
    ]);
    const ui = () => modules.uiStore.useUiStore.getState();
    ui().setActivePaneId("session-c2");
    ui().setZoomedPaneId("a2");
    ui().setActivePaneId(null);
    expect(store().lastActivePaneByWorkspace["ws-a"]).toBe("session-c1");
    expect(apply(gather([["d1"]])).result).toMatchObject({ ok: true });
    expect(ui().zoomedPaneId).toBe("a2");
    ui().setActivePaneId(null);
    expect(undo()).toEqual({ ok: true });
    expect(ui().zoomedPaneId).toBe("a2");
  });

  it("remembers the tab in front of each workspace that is not on screen", () => {
    const shared = pane("b1", [conversation("d1"), child("k1", "d1")]);
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [{ ...shared, activeTabId: "k1", sessionId: "session-k1" }], { nameSource: "auto" }),
    ]);
    modules.workspaceStore.useWorkspaceListStore.setState({
      lastActivePaneByWorkspace: { "ws-a": "session-c1", "ws-b": "session-k1" },
    });
    expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
    expect(find("k1")!.pane.activeTabId).toBe("d1");
    store().setActiveWorkspace(find("d1")!.workspace.id);
    expect(activeSession()).toBe("session-d1");
  });

  it("takes a name that reads the same as automatic when the tabs the user named it for leave", () => {
    const layout = (name: string) => [
      workspace("ws-a", name, [pane("a1", [conversation("c1")]), pane("a2", [conversation("d1")])]),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")], "c2")], { nameSource: "auto" }),
    ];
    seedStores(layout("ひかりスタ"));
    expect(apply(calculate(1).plan).result).toMatchObject({ ok: true });
    expect(find("c1")!.workspace).toMatchObject({ id: "ws-a", name: "ひかりスタ", nameSource: "auto" });
    expect(undo()).toEqual({ ok: true });
    expect(find("c1")!.workspace.nameSource).toBeUndefined();

    // Typed again in the plan, the same name is the user's.
    const { plan } = calculate(1);
    const groupId = plan.groups.find((group) => group.tabIds.includes("c1"))!.groupId;
    const renamed = ["別の名", "ひかりスタ"].reduce((session, title) => (
      modules.edit.applyEditCommand(session, { kind: "rename_group", groupId, title })
    ), modules.edit.beginGroupingEdit(plan));
    expect(apply(renamed.plan).result).toMatchObject({ ok: true });
    expect(find("c1")!.workspace).toMatchObject({ name: "ひかりスタ" });
    expect(find("c1")!.workspace.nameSource).toBeUndefined();
  });

  it("keeps the user's name when an edit leaves every tab it was given for", () => {
    const layout = (name: string) => [
      workspace("ws-a", name, [pane("a1", [conversation("c1")]), pane("a2", [conversation("d1")])]),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2")], "c2")], { nameSource: "auto" }),
    ];
    const keepRight = () => modules.edit.applyEditCommand(modules.edit.beginGroupingEdit(calculate(1).plan), {
      kind: "keep_current", tabIds: ["d1"],
    }).plan;
    seedStores(layout("ひかりスタ"));
    expect(apply(keepRight()).result).toMatchObject({ ok: true });
    expect(find("d1")!.workspace.id).toBe("ws-a");
    expect(find("c1")!.workspace).toMatchObject({ id: "ws-a", name: "ひかりスタ" });
    expect(find("c1")!.workspace.nameSource).toBeUndefined();

    // A different name was shown in the plan, so it is used, and it is automatic.
    seedStores(layout("机"));
    expect(apply(keepRight()).result).toMatchObject({ ok: true });
    expect(find("c1")!.workspace).toMatchObject({ id: "ws-a", name: "ひかりスタ", nameSource: "auto" });
  });

  it("requires to know which terminals run", () => {
    const { plan } = calculate(8);
    const prepared = prepare(plan);
    if (!prepared.ok) throw new Error("prepare failed");
    expect(modules.adapter.commitGroupingAtStoreBoundary(plan, prepared.ticket).commit).toMatchObject({ ok: false });
    expect(workspaces()).toHaveLength(4);
  });

  it("applies, edits and undoes ten columns", () => {
    seedStores([
      workspace("ws-a", "作業 A", Array.from({ length: 4 }, (_, i) => pane(`a${i}`, [conversation(`m${i}`)])), { nameSource: "auto" }),
      workspace("ws-b", "作業 B", Array.from({ length: 6 }, (_, i) => pane(`b${i}`, [conversation(`n${i}`)])), { nameSource: "auto" }),
    ], "ws-a", "session-m0");
    const before = shape();
    const { plan } = calculate(10);
    const session = modules.edit.applyEditCommand(modules.edit.beginGroupingEdit(plan), {
      kind: "reassign_tabs", tabIds: ["m0"], target: { kind: "pane", groupId: plan.groups[0].groupId, columnIndex: 9, paneIndex: 0 },
    });
    expect(session.plan.groups[0].layout!.columns).toHaveLength(9);
    expect(apply(session.plan).result).toMatchObject({ ok: true });
    expect(workspaces()).toHaveLength(1);
    expect(workspaces()[0].splitColumns).toHaveLength(9);
    expect(undo()).toEqual({ ok: true });
    expect(shape()).toEqual(before);
    expect(apply(calculate(10).plan).result).toMatchObject({ ok: true });
    expect(workspaces()[0].splitColumns).toHaveLength(10);
  });

  it("says why pinned tabs alone are too wide to apply", () => {
    seedStores([workspace("ws-a", "机", Array.from({ length: 11 }, (_, i) => (
      pane(`a${i}`, [conversation(`m${i}`)], `m${i}`)
    )), { nameSource: "auto" })], "ws-a", "session-m0");
    const { plan, blocked } = calculate(10);
    expect(blocked).toContain("固定");
    expect(prepare(plan).ok).toBe(false);
  });

  it("changes nothing in a workspace whose name the plan keeps", () => {
    const layout = scattered();
    layout[1] = workspace("ws-b", "今週の納品", [pane("b1", [conversation("d1")]), pane("b2", [launcher("l3")])]);
    seedStores(layout);
    const { plan } = calculate(8, "keep_named");
    expect(apply(plan).result).toMatchObject({ ok: true });
    expect(workspaces().find((item) => item.id === "ws-b")).toMatchObject(layout[1]);
  });

  it("only closes menus when nothing has to move", () => {
    seedStores([workspace("ws-a", "今週の納品", [pane("a1", [conversation("c1")])]), workspace("ws-d", "作業 D", [pane("d1", [launcher("l2")])], { nameSource: "auto" })]);
    const { plan } = calculate(8, "keep_named");
    expect(apply(plan).result).toMatchObject({ ok: true });
    expect(workspaces().map((item) => item.id)).toEqual(["ws-a"]);
    expect(undo()).toEqual({ ok: true });
    expect(workspaces().map((item) => item.id)).toEqual(["ws-a", "ws-d"]);
  });

  it("reuses a name that a closing workspace holds", () => {
    const layout = scattered();
    layout[3] = workspace("ws-d", "ひかりスタ・北斗学院", [pane("d1", [launcher("l2")])], { nameSource: "auto" });
    seedStores(layout);
    expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
    expect(workspaces().map((item) => item.name)).toEqual(["ひかりスタ・北斗学院"]);
  });

  it("keeps a launch menu with unsent input in front of the pinned pane it shares", () => {
    const layout = scattered();
    layout[2] = workspace("ws-c", "作業 C", [
      { ...pane("c1", [conversation("c2"), launcher("l3")], "c2"), activeTabId: "l3", sessionId: "session-l3" },
      pane("c2", [conversation("d2")]),
    ], { nameSource: "auto" });
    seedStores(layout);
    modules.drafts.setLauncherDraft("l3", "query", "続き");
    expect(apply(calculate(8).plan).result).toMatchObject({ ok: true });
    expect(find("l3")!.pane).toMatchObject({ id: "c1", activeTabId: "l3", pinnedTabId: "c2" });
  });

  it("refuses two groups sent to one workspace when together they pass ten columns", () => {
    const eight = (id: string) => workspace(`ws-${id}`, `作業 ${id}`,
      Array.from({ length: 8 }, (_, i) => pane(`${id}${i}`, [conversation(`${id}-${i}`)])), { nameSource: "auto" });
    seedStores([eight("a"), eight("b")], "ws-a", "session-a-0");
    const { plan } = calculate(8);
    const [first, second] = plan.groups;
    const edited = modules.edit.applyEditCommand(modules.edit.beginGroupingEdit(plan), {
      kind: "set_group_destination", groupId: second.groupId, destination: first.destination,
    }).plan;
    expect(edited.groups[1].destination).toEqual(edited.groups[0].destination);
    const prepared = prepare(edited);
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.errors.join(" ")).toContain("横に並ぶ表示場所が上限を超えます");
  });

  it("lets a tab an earlier apply held start when the workspace it moves to is opened", () => {
    seedStores([workspace("ws-a", "作業 A",
      Array.from({ length: 6 }, (_, i) => pane(`a${i}`, [conversation(`m${i}`)])), { nameSource: "auto" })], "ws-a", "session-m0");
    const { isTearoutSessionDormant: held } = modules.sessions;
    const ids = Array.from({ length: 6 }, (_, i) => `session-m${i}`);
    expect(apply(calculate(8).plan, new Set()).result).toMatchObject({ ok: true });
    expect(ids.every(held)).toBe(true);
    expect(apply(calculate(2).plan, new Set()).result).toMatchObject({ ok: true });
    // Taking the second apply back keeps the buttons of the first.
    expect(undo()).toEqual({ ok: true });
    expect(ids.every(held)).toBe(true);

    expect(apply(calculate(2).plan, new Set()).result).toMatchObject({ ok: true });
    const others = workspaces().filter((item) => item.id !== store().activeWorkspaceId);
    expect(others).toHaveLength(2);
    for (const other of others) {
      expect(other.panes.every((itemPane) => held(itemPane.sessionId))).toBe(true);
      modules.workspaceStore.useWorkspaceListStore.setState({ activeWorkspaceId: other.id });
      expect(other.panes.some((itemPane) => held(itemPane.sessionId))).toBe(false);
    }
  });

  it("starts nothing an earlier apply held when another arrangement brings it on screen", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("d1")]), pane("b2", [conversation("d2")])], { nameSource: "auto" }),
    ]);
    const held = () => ["c1", "d1", "d2"].filter((id) => modules.sessions.isTearoutSessionDormant(`session-${id}`));
    expect(apply(calculate(1).plan, new Set(["session-c1"])).result).toMatchObject({ ok: true });
    expect(held()).toEqual(["d1", "d2"]);
    expect(store().activeWorkspaceId).toBe("ws-a");
    expect(apply(gather([["c1", "d1"], ["d2"]], "ws-a")).result).toMatchObject({ ok: true });
    expect(store().activeWorkspaceId).toBe("ws-a");
    expect([find("d1")!.pane.activeTabId, find("d2")!.pane.activeTabId]).toEqual(["c1", "d2"]);
    // Behind another tab nothing starts until that tab is opened, so it needs no button.
    expect(held()).toEqual(["d2"]);
  });

  it.each([
    ["on screen", "ws-a", ["d1"]],
    ["of the workspace it came from", "ws-b", []],
  ] as const)("another arrangement starts no conversation it uncovers %s", (_name, active, moved) => {
    // As "稼働中だけ" does: the running terminal leaves, and the conversation behind it becomes the front.
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2"), conversation("d1")]), pane("b2", [conversation("d2")])], { nameSource: "auto" }),
    ], active, active === "ws-a" ? "session-c1" : "session-c2");
    const held = () => ["c1", "c2", "d1", "d2"].filter((id) => modules.sessions.isTearoutSessionDormant(`session-${id}`));
    const live = new Set(["session-c1", "session-c2", "session-d2"]);
    const plan = moved.length ? gather([["c1"], [...moved]], "ws-a") : gather([["c2"]]);
    expect(apply(plan, live).result).toMatchObject({ ok: true });
    expect(find("d1")!.pane.activeTabId).toBe("d1");
    expect(held()).toEqual(["d1"]);
    // Out of view it starts when someone opens the workspace, as before.
    const place = find("d1")!.workspace.id;
    if (place !== store().activeWorkspaceId) {
      store().setActiveWorkspace(place);
      expect(held()).toEqual([]);
    }
  });

  it("another arrangement still applies when the running terminals cannot be read", () => {
    seedStores([
      workspace("ws-a", "作業 A", [pane("a1", [conversation("c1")])], { nameSource: "auto" }),
      workspace("ws-b", "作業 B", [pane("b1", [conversation("c2"), conversation("d1")])], { nameSource: "auto" }),
    ]);
    const plan = gather([["c2"]]);
    const prepared = prepare(plan);
    if (!prepared.ok) throw new Error(prepared.errors.join(" / "));
    expect(modules.adapter.commitGroupingAtStoreBoundary(plan, prepared.ticket).commit).toMatchObject({ ok: true });
    expect(modules.sessions.isTearoutSessionDormant("session-d1")).toBe(false);
  });

  it("leaves the most watched preset at 16 tabs", async () => {
    const { ACTIVE_WATCH_MAX } = await import("../../src/components/layout/groupingLocalPlan");
    expect(ACTIVE_WATCH_MAX).toBe(16);
  });
});
