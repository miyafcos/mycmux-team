import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pane, PaneTab, Workspace } from "../../src/types";

/** Two windows are two sets of modules; only the backend and the events are shared. */
const shared = vi.hoisted(() => ({
  label: "main",
  listeners: [] as Array<{ event: string; label?: string; handler: (event: { payload: unknown }) => void }>,
  unreachable: new Set<string>(),
  delayed: 0,
  requests: [] as string[],
  focused: [] as string[],
  /** What `get_window_fragments` answers: the last publication, which can be out of date. */
  fragments: [] as unknown[],
  entries: [] as Array<Record<string, unknown>>,
  revision: 0,
  notices: [] as string[],
}));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...await original<object>(), getCurrentWindow: () => ({ label: shared.label }),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<object>(),
  isTauri: () => true,
  invoke: async (command: string, args?: { entries?: object[]; ids?: string[] }) => {
    if (command === "closed_tabs_list") return { revision: shared.revision, entries: structuredClone(shared.entries) };
    if (command === "closed_tabs_add") {
      shared.entries.push(...structuredClone(args!.entries!) as Array<Record<string, unknown>>);
      shared.revision += 1;
      return [];
    }
    if (command === "closed_tabs_take") {
      const taken = shared.entries.filter((entry) => args!.ids!.includes(entry.id as string));
      shared.entries = shared.entries.filter((entry) => !args!.ids!.includes(entry.id as string));
      shared.revision += 1;
      return taken;
    }
    if (command === "get_window_fragments") return structuredClone(shared.fragments);
    if (command === "focus_window") shared.focused.push((args as { label: string }).label);
    return null;
  },
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<object>(),
  listen: async (event: string, handler: (event: { payload: unknown }) => void, options?: { target?: { label?: string } }) => {
    const listener = { event, handler, label: options?.target?.label };
    shared.listeners.push(listener);
    return () => { shared.listeners = shared.listeners.filter((other) => other !== listener); };
  },
  emitTo: async (label: string, event: string, payload: unknown) => {
    if (shared.unreachable.has(label)) throw new Error("no such window");
    if (event === "mycmux://closed-tab") shared.requests.push((payload as { cmd: string }).cmd);
    const delay = event === "mycmux://closed-tab-result" && shared.delayed > 0;
    if (delay) shared.delayed--;
    for (const listener of shared.listeners) {
      if (listener.event !== event || listener.label !== label) continue;
      const deliver = () => listener.handler({ payload: structuredClone(payload) });
      if (delay) setTimeout(deliver, 3_500);
      else queueMicrotask(deliver);
    }
  },
}));
vi.mock("../../src/stores/toastStore", () => ({
  TOAST_UNDO_DISMISS_MS: 20_000,
  useToastStore: { getState: () => ({ pushToast: (message: string) => { shared.notices.push(message); return "toast"; }, dismissToast: () => {} }) },
}));

async function openWindow(label: string, ...workspaces: Workspace[]) {
  vi.resetModules();
  shared.label = label;
  const context = await import("../../src/lib/windowContext");
  context.windowLabel();
  const [store, restore, lists, requests, { useUiStore: ui }] = await Promise.all([
    import("../../src/stores/closedPaneStore"),
    import("../../src/lib/closedTabRestore"),
    import("../../src/stores/workspaceListStore"),
    import("../../src/lib/mainDashboardRequests"),
    import("../../src/stores/uiStore"),
  ]);
  const list = lists.useWorkspaceListStore;
  list.setState({ workspaces, activeWorkspaceId: workspaces[0]?.id ?? null, lastActivePaneByWorkspace: {} });
  restore.connectClosedTabRequests();
  await vi.waitFor(() => expect(shared.listeners.some((item) => item.event === "mycmux://closed-tab" && item.label === label)).toBe(true));
  const workspace = (id: string) => list.getState().workspaces.find((item) => item.id === id)!;
  const tabIds = (workspaceId: string, paneId: string) =>
    workspace(workspaceId).panes.find((item) => item.id === paneId)!.tabs.map((item) => item.id);
  const allTabIds = () => list.getState().workspaces.flatMap((item) => item.panes.flatMap((p) => p.tabs.map((t) => t.id)));
  /** Records the tab the way a close does, without removing it yet. */
  const record = (workspaceId: string, paneId: string, tabId: string, batch?: string) => {
    const owner = workspace(workspaceId);
    const source = owner.panes.find((item) => item.id === paneId)!;
    store.pushClosedTab(source, source.tabs.find((item) => item.id === tabId)!, { workspaceId, workspaceName: owner.name },
      batch ? { from: "sweep", batch } : { from: "button" });
  };
  /** Takes the tab out of the window, as the end of a close does. */
  const remove = (workspaceId: string, paneId: string, tabId: string) => {
    const owner = workspace(workspaceId);
    const panes = owner.panes
      .map((item) => item.id === paneId ? { ...item, tabs: item.tabs.filter((t) => t.id !== tabId) } : item)
      .filter((item) => item.tabs.length > 0);
    list.setState({ workspaces: list.getState().workspaces.map((item) => item.id === workspaceId
      ? { ...item, panes, splitColumns: panes.map((p) => [p.id]) } : item) });
  };
  const close = async (workspaceId: string, paneId: string, tabId: string, batch?: string) => {
    record(workspaceId, paneId, tabId, batch);
    remove(workspaceId, paneId, tabId);
    await vi.waitFor(() => expect(shared.entries.some((entry) => entry.tabId === tabId)).toBe(true));
  };
  const fragment = () => ({
    window_label: label,
    workspaces: list.getState().workspaces.map((item) => ({
      id: item.id, name: item.name,
      panes: item.panes.map((p) => ({
        pane_id: p.id,
        tabs: p.tabs.map((t) => ({ tab_id: t.id, session_id: t.sessionId, agent_kind: t.agentKind, agent_session_id: t.agentSessionId, agent_account_id: t.agentAccountId })),
      })),
    })),
  });
  return { ...store, ...restore, ...requests, list, ui, workspace, tabIds, allTabIds, record, remove, close, fragment };
}

function tab(id: string, overrides: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `pty-${id}`, agentId: "shell-starter", type: "terminal", label: id, ...overrides };
}
function pane(id: string, tabs: PaneTab[]): Pane {
  return { id, agentId: tabs[0].agentId, sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs };
}
function workspace(id: string, panes: Pane[]): Workspace {
  return { id, name: `name of ${id}`, gridTemplateId: "1x1", status: "running", createdAt: 1, panes, splitColumns: panes.map((p) => [p.id]) };
}

const talk = { agentKind: "codex" as const, agentSessionId: "talk" };
const other = () => workspace("other", [pane("o", [tab("z")])]);

beforeEach(() => {
  shared.listeners = [];
  shared.unreachable.clear();
  shared.delayed = 0;
  shared.requests = [];
  shared.focused = [];
  shared.fragments = [];
  shared.entries = [];
  shared.revision = 0;
  shared.notices.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe("a closed tab that another window still lists", () => {
  const home = () => workspace("w", [pane("p", [tab("keep"), tab("b", talk)])]);

  it("is shown there, and its record goes only after that window says so", async () => {
    const b = await openWindow("mycmux-w2", other(), home());
    b.record("w", "p", "b");
    shared.fragments = [b.fragment()];
    const a = await openWindow("main", workspace("mine", [pane("m", [tab("m1")])]));

    await a.reopenLatestClosedTab();

    expect(b.list.getState().activeWorkspaceId).toBe("w");
    expect(b.workspace("w").panes[0].activeTabId).toBe("b");
    expect(a.allTabIds()).toEqual(["m1"]);
    expect(shared.entries).toEqual([]);
  });

  it("is reopened here when that window is closing", async () => {
    const b = await openWindow("mycmux-w2", home());
    b.setAppShellClosing(true);
    b.record("w", "p", "b");
    shared.fragments = [b.fragment()];
    const a = await openWindow("main", workspace("mine", [pane("m", [tab("m1")])]));

    await a.reopenLatestClosedTab();

    expect(a.allTabIds()).toContain("b");
    expect(shared.entries).toEqual([]);
  });

  it("is reopened here when the list is old and that window no longer has it", async () => {
    const b = await openWindow("mycmux-w2", other());
    shared.fragments = [{ ...b.fragment(), workspaces: [{ id: "gone", name: "Gone", panes: [{ pane_id: "g", tabs: [{ tab_id: "b" }] }] }] }];
    const a = await openWindow("main", home());
    await a.close("w", "p", "b");

    await a.reopenLatestClosedTab();

    expect(a.tabIds("w", "p")).toEqual(["keep", "b"]);
  });

  it.each(["cannot be sent to", "does not answer"])("keeps its record when that window %s", async (failure) => {
    shared.fragments = [{ window_label: "mycmux-w9", workspaces: [{ id: "x", name: "X", panes: [{ pane_id: "q", tabs: [{ tab_id: "b" }] }] }] }];
    if (failure === "cannot be sent to") shared.unreachable.add("mycmux-w9");
    const a = await openWindow("main", home());
    await a.close("w", "p", "b");

    vi.useFakeTimers();
    const press = a.reopenLatestClosedTab();
    await vi.advanceTimersByTimeAsync(3_000);
    await press;

    expect(a.tabIds("w", "p")).toEqual(["keep"]);
    await vi.waitFor(() => expect(shared.entries.map((entry) => entry.tabId)).toEqual(["b"]));
    expect(shared.notices).toEqual(["今は戻せません"]);
  });
});

describe("a closed tab whose place is in another window", () => {
  const home = () => workspace("w", [pane("p", [tab("keep"), tab("a"), tab("b"), tab("c")])]);

  it("asks for the result without opening a second copy when the owner replies late", async () => {
    const owner = await openWindow("mycmux-w2", home());
    await owner.close("w", "p", "b");
    shared.fragments = [owner.fragment()];
    const here = await openWindow("main", other());
    await here.loadClosedPanes();
    shared.delayed = 1;
    vi.useFakeTimers();
    const opening = here.reopenClosedEntry(here.peekClosedPane()!.id);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(await opening).toBe("opened");
    expect(shared.requests).toEqual(["closed_tab.restore", "closed_tab.show"]);
    expect(owner.tabIds("w", "p")).toEqual(["keep", "a", "b", "c"]);
    expect(here.allTabIds()).toEqual(["z"]);
    expect(shared.entries).toEqual([]);
  });

  it("keeps an unconfirmed remote restore and verifies it on retry", async () => {
    const owner = await openWindow("mycmux-w2", home());
    await owner.close("w", "p", "b");
    shared.fragments = [owner.fragment()];
    const here = await openWindow("main", other());
    await here.loadClosedPanes();
    shared.delayed = 2;
    vi.useFakeTimers();
    const id = here.peekClosedPane()!.id;
    const opening = here.reopenClosedEntry(id);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await opening).toBe("silent");
    expect(here.allTabIds()).toEqual(["z"]);
    expect(here.peekClosedPane()?.id).toBe(id);
    expect(await here.reopenClosedEntry(id)).toBe("opened");
    expect(owner.tabIds("w", "p")).toEqual(["keep", "a", "b", "c"]);
    expect(here.allTabIds()).toEqual(["z"]);
    expect(shared.entries).toEqual([]);
  });

  it("asks a regular window for a new workspace when the original one was lost", async () => {
    const main = await openWindow("main", other());
    const torn = await openWindow("mycmux-w2", home());
    await torn.close("w", "p", "b");
    torn.list.setState({ workspaces: [workspace("torn", [pane("q", [tab("visible")])])], activeWorkspaceId: "torn" });
    shared.fragments = [main.fragment(), torn.fragment()];
    expect(await torn.reopenClosedEntry(torn.peekClosedPane()!.id, { sameWorkspaces: true })).toBe("opened");
    expect(main.tabIds("w", "p")).toEqual(["b"]);
    expect(main.list.getState().activeWorkspaceId).toBe("w");
    expect(torn.allTabIds()).toEqual(["visible"]);
    expect(shared.entries).toEqual([]);
  });

  it("does not focus another account in a peer with the same conversation number", async () => {
    const peer = await openWindow("mycmux-w2", workspace("peer", [pane("q", [
      tab("visible"), tab("elsewhere", { ...talk, agentAccountId: "B" }),
    ])]));
    shared.fragments = [peer.fragment()];
    const here = await openWindow("main", workspace("w", [pane("p", [
      tab("keep"), tab("b", { ...talk, agentAccountId: "A" }),
    ])]));
    await here.close("w", "p", "b");
    await here.reopenLatestClosedTab();
    expect(shared.requests).toEqual([]);
    expect(here.workspace("w").panes[0].tabs[1]).toMatchObject({ id: "b", agentAccountId: "A" });
    expect(peer.workspace("peer").panes[0].activeTabId).toBe("visible");
  });

  it("goes back into its pane there, press after press", async () => {
    const a = await openWindow("main", home());
    for (const id of ["a", "b", "c"]) await a.close("w", "p", id);
    shared.fragments = [a.fragment()];
    const b = await openWindow("mycmux-w2", other());

    for (let press = 0; press < 3; press += 1) await b.reopenLatestClosedTab();

    expect(a.tabIds("w", "p")).toEqual(["keep", "a", "b", "c"]);
    expect(b.list.getState().workspaces.map((item) => item.id)).toEqual(["other"]);
    expect(b.allTabIds()).toEqual(["z"]);
  });

  it.each([
    ["stays behind a setup screen opened there after the press", true],
    ["takes the place of a setup screen opened there before the press", false],
  ])("%s", async (_name, later) => {
    const owner = await openWindow("main", other(), home());
    await owner.close("w", "p", "b");
    shared.fragments = [owner.fragment()];
    const here = await openWindow("mycmux-w2", workspace("torn", [pane("q", [tab("visible")])]));
    const showSetup = () => owner.ui.getState().setWorkspaceSetupVisible(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    if (!later) showSetup();
    vi.setSystemTime(Date.now() + 10);
    const press = here.reopenLatestClosedTab(undefined, { sameWorkspaces: true });
    vi.setSystemTime(Date.now() + 10);
    if (later) showSetup();
    await press;

    expect(owner.tabIds("w", "p")).toEqual(["keep", "a", "b", "c"]);
    expect(owner.ui.getState().workspaceSetupVisible).toBe(later);
    expect(owner.list.getState().activeWorkspaceId).toBe(later ? "other" : "w");
    expect(shared.focused).toEqual(later ? [] : ["main"]);
    expect(shared.entries).toEqual([]);
  });

  it("joins the current workspace, under a new pane id, when that window cannot be asked", async () => {
    const a = await openWindow("main", home());
    for (const id of ["a", "b"]) await a.close("w", "p", id);
    shared.fragments = [a.fragment()];
    shared.unreachable.add("main");
    const b = await openWindow("mycmux-w2", other());

    await b.reopenLatestClosedTab();
    await b.reopenLatestClosedTab();

    expect(b.list.getState().workspaces.map((item) => item.id)).toEqual(["other"]);
    expect(b.allTabIds().sort()).toEqual(["a", "b", "z"]);
    expect(b.workspace("other").panes.map((item) => item.id)).not.toContain("p");
  });

  it("is put back there by the undo of a sweep, without coming to the front", async () => {
    const a = await openWindow("main", workspace("w", [pane("stays", [tab("keep")]), pane("gone", [tab("a"), tab("b")])]), other());
    for (const id of ["a", "b"]) await a.close("w", "gone", id, "sweep-1");
    const moved = a.workspace("w");
    a.list.setState({ workspaces: [a.workspace("other")], activeWorkspaceId: "other" });
    const b = await openWindow("mycmux-w2", other(), moved);
    shared.fragments = [b.fragment()];

    await a.restoreClosedBatch("sweep-1");

    expect(b.tabIds("w", "gone")).toEqual(["a", "b"]);
    expect(b.workspace("w").panes.find((item) => item.id === "gone")!.activeTabId).toBe("a");
    expect(b.list.getState().activeWorkspaceId).toBe("other");
    expect(a.list.getState().workspaces.map((item) => item.id)).toEqual(["other"]);
    expect(shared.notices).toEqual(["2件のタブを戻しました"]);
  });
});
