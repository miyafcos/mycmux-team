// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(async (command: string) =>
    command === "human_sent_snapshot" ? { since: 1_000, sent: { "typed-talk": 2_000 } } : undefined),
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(),
  listen: vi.fn(async () => () => {}),
}));
vi.mock("../../src/components/dashboard/DashboardCardRow", () => ({
  DashboardCardRow: ({ card }: { card: { tab: { id: string } } }) => <div tabIndex={-1} data-dashboard-row={card.tab.id} />,
  displayStateColor: () => "", displayStateLabel: () => "", stallLabel: () => "", statePillStyle: () => ({}),
}));

import { DashboardSessionList } from "../../src/components/dashboard/DashboardSessionList";
import { useDashboardTabOrder } from "../../src/components/dashboard/useDashboardTabOrder";
import { applyDashboardFilters, type DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { mountDetachedDashboardHost } from "../../src/lib/dashboardHost";
import {
  finishedRecord, foldedChildren, screenAcrossWindows, startFinishedChildWatch, type FoldSource,
} from "../../src/lib/finishedChildWatch";
import { FINISHED_CHILD_WAIT_MS } from "../../src/lib/finishedChildren";
import { loadHumanSent } from "../../src/lib/humanSent";
import { readSeat, type Seat } from "../../src/lib/seat";
import { useComposerStore } from "../../src/stores/composerStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { PaneTab, Workspace } from "../../src/types";

// Seats as the backend sends them.
const contract: { cases: { name: string; seat: unknown }[] } = JSON.parse(
  readFileSync("tests/fixtures/seat_contract.json", "utf8"),
);
const seatOf = (name: string): Seat => readSeat(contract.cases.find(item => item.name === name)!.seat)!;
const finished = seatOf("finished child, not opened");
const ended = finished.turn_ended_at!;
const later = ended + 60 * 60_000;

const nothingShown = { on: new Set<string>(), left: new Map<string, number>(), drafts: new Set<string>() };

function child(id: string, over: Partial<PaneTab> = {}): PaneTab {
  return {
    id, sessionId: `${id}-pty`, agentId: "codex", agentKind: "codex", agentSessionId: `${id}-talk`,
    type: "terminal", delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-talk",
    delegatedAt: 5_000, ...over,
  };
}

function source(id: string, seat: Seat = finished, over: Partial<PaneTab> = {}): FoldSource {
  return { tab: child(id, over), seat, agentKind: "codex" };
}

/** What the window that owns the tab writes once the reply ended with nothing left. */
function remember(id: string, endedAt = ended, startedAt: number | null = null) {
  localStorage.setItem(`mycmux.dormantFinished.v1:${id}-talk`, JSON.stringify({ endedAt, startedAt }));
}

const fold = (cards: FoldSource[], now = later, screen = nothingShown) => [...foldedChildren(cards, screen, now)].sort();

beforeEach(async () => {
  localStorage.clear();
  await loadHumanSent();
});

describe("which children are folded", () => {
  it("folds one three minutes after its reply ended", () => {
    remember("a");
    expect(fold([source("a")], ended + FINISHED_CHILD_WAIT_MS - 1)).toEqual([]);
    expect(fold([source("a")], ended + FINISHED_CHILD_WAIT_MS)).toEqual(["a"]);
  });

  it("keeps the newest three of a parent waiting and folds older ones at once", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const cards = ids.map((id, index) => {
      remember(id, ended + index);
      return source(id, { ...finished, turn_ended_at: ended + index, since: ended + index });
    });
    expect(fold(cards, ended + 10_000)).toEqual(["a", "b"]);
    expect(fold(cards, ended + FINISHED_CHILD_WAIT_MS + 10)).toEqual(ids);
  });

  it("does not fold a child until its screen was checked", () => {
    expect(fold([source("a")])).toEqual([]);
  });

  it.each([
    "working", "background", "approval", "failed reply", "cut off", "limit that needs the user",
    "limit is lifted", "finished, continues by itself", "finished, work left that is no longer shown",
    "finished, its tabs still running", "nothing asked yet", "cannot be read",
  ])("keeps a child in the list: %s", name => {
    const seat = seatOf(name);
    // The record matches this very reply, so only the state can keep the child out.
    remember("a", seat.turn_ended_at ?? ended, seat.turn_started_at);
    expect(fold([source("a", seat)])).toEqual([]);
  });

  it("counts the newest three separately for each conversation of the parent tab", () => {
    const cards = ["a", "b", "c", "d"].map((id, index) => {
      remember(id, ended + index);
      return source(id, { ...finished, turn_ended_at: ended + index, since: ended + index },
        { delegatedByAgentSessionId: index < 2 ? "parent-talk" : "parent-next-talk" });
    });
    expect(fold(cards, ended + 10_000)).toEqual([]);
  });

  it("keeps a child the user wrote to, or that is older than the record of that", () => {
    remember("typed");
    remember("old");
    remember("undated");
    expect(fold([
      source("typed"), source("old", finished, { delegatedAt: 500 }),
      source("undated", finished, { delegatedAt: undefined }),
    ])).toEqual([]);
  });

  it("keeps a child on screen, one with a draft, and one that left the screen under three minutes ago", () => {
    ["a", "b", "c", "d"].forEach(id => remember(id));
    const screen = {
      on: new Set(["a"]), drafts: new Set(["b-pty"]),
      left: new Map([["c", later - FINISHED_CHILD_WAIT_MS + 1], ["d", later - FINISHED_CHILD_WAIT_MS]]),
    };
    expect(fold(["a", "b", "c", "d"].map(id => source(id)), later, screen)).toEqual(["d"]);
  });

  it("stays folded after its CLI exited, as after dormancy or a restart", () => {
    remember("a");
    const exited = seatOf("CLI ended");
    expect(fold([source("a", exited)])).toEqual(["a"]);
    // Without the record an exit proves nothing: the reply may have failed.
    expect(fold([source("b", exited)])).toEqual([]);
    // A later reply than the recorded one was never checked.
    expect(fold([source("a", { ...exited, turn_ended_at: ended + 5 * 60_000 })])).toEqual([]);
    // Nor was one that started after it, however soon it ended.
    expect(fold([source("a", { ...exited, turn_started_at: ended + 5_000, turn_ended_at: ended + 20_000 })])).toEqual([]);
  });
});

const tab = (id: string, over: Partial<PaneTab> = {}): PaneTab =>
  ({ id, sessionId: `${id}-pty`, agentId: "claude", type: "terminal", ...over });

function workspaces(children: PaneTab[]): Workspace[] {
  const pane = (id: string, tabs: PaneTab[]) => ({ id, agentId: "a", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs });
  return [
    { id: "front", name: "Front", gridTemplateId: "1x1", status: "running", createdAt: 0, panes: [pane("p1", [tab("parent")])] },
    { id: "back", name: "Back", gridTemplateId: "1x1", status: "running", createdAt: 0,
      panes: children.map(item => pane(`pane-${item.id}`, [item])) },
  ];
}

describe("what each window records", () => {
  let stop: () => void;
  let screens: Record<string, string[]>;
  const readScreen = vi.fn(async (sessionId: string) => screens[sessionId] ?? []);
  const rule = "─".repeat(40);
  const idleScreen = ["• Done.", rule, "› ", rule, "Context 2% used · Ready"];
  const seats = (over: Record<string, Seat>) => useSessionAttentionStore.setState({ seatBySession: over });
  const tick = async (ms = 5_000) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  beforeEach(() => {
    vi.useFakeTimers({ now: ended + 10_000 });
    screens = { "a-pty": idleScreen };
    readScreen.mockClear();
    useWorkspaceListStore.setState({ workspaces: workspaces([child("a")]), activeWorkspaceId: "front" });
    useDashboardViewStore.setState({ open: false, chatColumnTabIds: [] });
    useUiStore.setState({ activePaneId: null });
    useComposerStore.setState({
      draftBySession: {}, dashboardImagesBySession: {}, mentionTokensBySession: {}, pendingBySession: {}, paneSendsBySession: {},
    });
    seats({});
    stop = startFinishedChildWatch(readScreen);
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("looks at the screen once and remembers a clean end, then forgets it when work starts again", async () => {
    seats({ "a-pty": finished });
    await tick();
    await tick();
    expect(finishedRecord("a-talk")).toBe(ended);
    expect(readScreen).toHaveBeenCalledTimes(1);
    act(() => seats({ "a-pty": seatOf("CLI ended") }));
    expect(finishedRecord("a-talk")).toBe(ended);
    act(() => seats({ "a-pty": seatOf("working") }));
    expect(finishedRecord("a-talk")).toBeNull();
  });

  it.each([
    ["Codex left a command running", ["• Started.", "  1 background terminal running · /ps to view", rule, "› ", rule, "Ready"]],
    ["text is waiting in the input box", ["• Done.", rule, "› run the rest", rule, "Ready"]],
    ["the screen cannot be read", []],
    ["the screen shows no input box", ["• Done.", "  and that is all"]],
    ["a draft in the input box is taller than the rows once read",
      ["• Done.", "", "› line 1", ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `  line ${n}`), "", "Context 2% used · Ready"]],
  ])("remembers nothing while %s, and looks again a minute later", async (_name, rows) => {
    screens["a-pty"] = rows;
    seats({ "a-pty": finished });
    await tick();
    expect(finishedRecord("a-talk")).toBeNull();
    expect(readScreen).toHaveBeenCalledTimes(1);
    screens["a-pty"] = idleScreen;
    await tick(65_000);
    expect(finishedRecord("a-talk")).toBe(ended);
  });

  const leftAt = () => JSON.parse(localStorage.getItem("mycmux.childScreen.v1:main")!);
  /** Whether the list would fold "a" once the wait after leaving the screen is over. */
  const foldsLater = () => fold([source("a")], Date.now() + FINISHED_CHILD_WAIT_MS, screenAcrossWindows([], []));
  const show = (workspaceId: "front" | "back") => act(() => useWorkspaceListStore.setState({ activeWorkspaceId: workspaceId }));
  const typed = ["• Done.", rule, "› run the rest", rule, "Ready"];
  const restart = () => { stop(); stop = startFinishedChildWatch(readScreen); };

  it("looks again once a tab leaves the screen, and keeps it listed while something is typed there", async () => {
    seats({ "a-pty": finished });
    await tick();
    expect(foldsLater()).toEqual(["a"]);
    show("back");
    screens["a-pty"] = typed;
    show("front");
    expect(foldsLater()).toEqual([]);
    await tick();
    expect(finishedRecord("a-talk")).toBeNull();
    expect(foldsLater()).toEqual([]);
    screens["a-pty"] = idleScreen;
    await tick(65_000);
    expect(foldsLater()).toEqual(["a"]);
  });

  it("looks again at a tab that was on screen before a reload", async () => {
    seats({ "a-pty": finished });
    await tick();
    show("back");
    screens["a-pty"] = typed;
    stop();
    useWorkspaceListStore.setState({ activeWorkspaceId: "front" });
    restart();
    expect(foldsLater()).toEqual([]);
    await tick();
    expect(finishedRecord("a-talk")).toBeNull();
  });

  it("keeps the record of a dormant child whose tab was opened and left", async () => {
    seats({ "a-pty": finished });
    await tick();
    const exited = seatOf("CLI ended");
    act(() => seats({ "a-pty": exited }));
    show("back");
    show("front");
    await tick();
    expect(fold([source("a", exited)], Date.now() + FINISHED_CHILD_WAIT_MS, screenAcrossWindows([], []))).toEqual(["a"]);
  });

  it("checks a new reply even when it ended before any working state showed", async () => {
    seats({ "a-pty": { ...finished, turn_started_at: ended - 60_000 } });
    await tick();
    expect(finishedRecord("a-talk")).toBe(ended);
    const next = { ...finished, turn_started_at: ended + 5_000, turn_ended_at: ended + 20_000, since: ended + 20_000 };
    screens["a-pty"] = ["• Started.", "  1 background terminal running · /ps to view", rule, "› ", rule, "Ready"];
    expect(fold([source("a", next)])).toEqual([]);
    act(() => seats({ "a-pty": next }));
    await tick(20_000);
    expect(finishedRecord("a-talk")).toBeNull();
    expect(readScreen).toHaveBeenCalledTimes(2);
  });

  it("counts the tab typing goes to as on screen, shown by its pane or not", () => {
    useWorkspaceListStore.setState({ workspaces: [{
      ...workspaces([])[0], panes: [{ id: "p1", agentId: "a", sessionId: "parent-pty", activeTabId: "parent", tabs: [tab("parent"), child("a")] }],
    }] });
    expect(screenAcrossWindows([], []).on.has("a")).toBe(false);
    useUiStore.setState({ activePaneId: "a-pty" });
    expect(screenAcrossWindows([], []).on.has("a")).toBe(true);
    expect(leftAt().on).toContain("a");
    useUiStore.setState({ activePaneId: "parent-pty" });
    expect(leftAt().left.a).toBe(Date.now());
  });

  it("counts a send still on its way, and one kept to be restored, as something unsent", () => {
    useComposerStore.setState({
      pendingBySession: { "a-pty": { owner: Symbol(), mode: true } },
      paneSendsBySession: { "b-pty": [{ id: "kept" } as never] },
    });
    expect([...screenAcrossWindows([], []).drafts].sort()).toEqual(["a-pty", "b-pty"]);
  });

  it("drops the columns of a detached window once its dashboard is closed", () => {
    const unmount = mountDetachedDashboardHost();
    try {
      useDashboardViewStore.setState({ open: true, chatColumnTabIds: ["a"] });
      expect(leftAt().on).toContain("a");
      useDashboardViewStore.setState({ open: false });
      expect(leftAt().on).not.toContain("a");
      expect(leftAt().left.a).toBe(Date.now());
    } finally {
      unmount();
    }
  });

  it("remembers when a tab left the screen of a window that has closed", () => {
    const at = Date.now();
    localStorage.setItem("mycmux.childScreen.v1:mycmux-w2", JSON.stringify({ on: [], left: { a: at }, drafts: [] }));
    expect(screenAcrossWindows([], []).left.get("a")).toBe(at);
    // A window closed with its column still open.
    useDashboardViewStore.setState({ open: true, chatColumnTabIds: ["a"] });
    window.dispatchEvent(new Event("pagehide"));
    expect(leftAt().left.a).toBe(at);
  });

  it.each(['{"on":{},"left":{}}', '{"on":"other","left":5,"drafts":{}}', '{"on":[5],"left":{"a":"soon"},"drafts":[{}]}', "7", "null"])(
    "reads past a stored screen of the wrong shape: %s", stored => {
      localStorage.setItem("mycmux.childScreen.v1:mycmux-w2", stored);
      const across = screenAcrossWindows([], ["mycmux-w2"]);
      expect([[...across.on], across.left.size, across.drafts.size]).toEqual([["parent"], 0, 0]);
    });

  it("keeps the record of a dormant child past a month, through the tidying at the start", () => {
    const old = Date.now() - 40 * 24 * 60 * 60_000;
    remember("a", old);
    remember("closed", old);
    localStorage.setItem("mycmux.dormantFinished.v1:broken", "{}");
    restart();
    expect([finishedRecord("a-talk"), finishedRecord("closed-talk")]).toEqual([old, old]);
    expect(localStorage.getItem("mycmux.dormantFinished.v1:broken")).toBeNull();
    expect(fold([source("a", { ...finished, kind: "stopped", turn_ended_at: null, since: null })])).toEqual(["a"]);
  });

  it("drops only the oldest records of tabs that are gone, once there are very many", () => {
    remember("a", 1);
    for (let n = 0; n <= 1_000; n += 1) remember(`gone${n}`, 1_000 + n);
    restart();
    expect([finishedRecord("a-talk"), finishedRecord("gone0-talk"), finishedRecord("gone1-talk")]).toEqual([1, null, 1_001]);
  });

  it("tells every window what is on screen and when a tab left it", async () => {
    const at = Date.now();
    useWorkspaceListStore.setState({ activeWorkspaceId: "back" });
    expect([...screenAcrossWindows([], []).on]).toEqual(["a"]);
    useWorkspaceListStore.setState({ activeWorkspaceId: "front" });
    expect(screenAcrossWindows([], []).left.get("a")).toBe(at);
    useDashboardViewStore.setState({ open: true, chatColumnTabIds: ["a"] });
    expect(screenAcrossWindows([], []).on.has("a")).toBe(false);
    expect(JSON.parse(localStorage.getItem("mycmux.childScreen.v1:main")!).on).toContain("a");
    localStorage.setItem("mycmux.childScreen.v1:mycmux-w2", JSON.stringify({ on: ["other"], left: { a: at + 5 }, drafts: ["b-pty"] }));
    const across = screenAcrossWindows([], ["mycmux-w2"]);
    expect([across.on.has("other"), across.drafts.has("b-pty"), across.left.get("a")]).toEqual([true, true, at + 5]);
    // A window that is gone says nothing.
    expect(screenAcrossWindows([], []).on.has("other")).toBe(false);
  });
});

describe("the list", () => {
  let host: HTMLDivElement, root: Root;
  let order: ReturnType<typeof useDashboardTabOrder>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    HTMLElement.prototype.scrollIntoView = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const tabs = ["parent", "a", "b"].map(id => tab(id));
  const workspace: Workspace = { id: "front", name: "Front", gridTemplateId: "1x1", status: "running", createdAt: 0,
    panes: [{ id: "p1", agentId: "a", sessionId: tabs[0].sessionId, activeTabId: "parent", tabs }] };
  const cards = tabs.map(item => ({
    tab: item, workspace, workspaceId: "front", label: item.id, neverStarted: false,
  })) as unknown as DashboardCardModel[];
  const states = new Map();

  function List({ folded, frozen = false, query = "", holdFold }: {
    folded: ReadonlySet<string>; frozen?: boolean; query?: string; holdFold?: boolean;
  }) {
    const found = applyDashboardFilters(cards, { query, workspaceId: null, needsHumanOnly: false, agentKind: null, stateFilter: null });
    order = useDashboardTabOrder(cards, found, states, frozen, folded, query !== "", holdFold);
    return <DashboardSessionList
      attentionCount={0} sections={order.sections} mode={order.mode} onModeChange={order.changeMode} hideWorkspaceBadge={false}
      selectedTabId={null} now={0} onSelect={() => {}} onJump={() => {}} onHoverChange={() => {}}
      query={query} searchInputRef={createRef<HTMLInputElement>()} onQueryChange={() => {}} onListFocusChange={() => {}}
      onClose={() => {}} clearDoneCount={0} onClearDone={() => {}} filteredSummary={null} attentionOpen={false}
      onOpenAttention={() => {}} collapsed={false} onToggleCollapsed={() => {}} onToggleFinished={order.toggleFinished}
    />;
  }

  const render = async (props: Parameters<typeof List>[0]) => { await act(async () => root.render(<List {...props} />)); };
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-dashboard-row]")].map(row => row.dataset.dashboardRow);
  const walked = () => order.stops.map(stop => stop.id ?? "line");
  const line = () => host.querySelector<HTMLButtonElement>(".cmux-dash-list-finished");

  it("puts folded children behind one line that opens and closes, and skips them with the arrows", async () => {
    await render({ folded: new Set(["a", "b"]) });
    expect(line()!.textContent).toBe("終わった子 2件");
    expect(line()!.getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toEqual(["parent"]);
    expect(walked()).toEqual(["parent", "line"]);
    expect(host.querySelector(".cmux-dash-list-heading")!.textContent).toContain("3");
    await act(async () => line()!.click());
    expect(rows()).toEqual(["parent", "a", "b"]);
    expect(walked()).toEqual(["parent", "line", "a", "b"]);
    await act(async () => line()!.click());
    expect(rows()).toEqual(["parent"]);
  });

  it("does not move rows while the list is held still, and finds a folded child by search", async () => {
    await render({ folded: new Set(["a"]) });
    await render({ folded: new Set(["b"]), frozen: true });
    expect(rows()).toEqual(["parent", "b"]);
    await render({ folded: new Set(["b"]), frozen: true, query: "b" });
    expect(rows()).toEqual(["b"]);
    expect(line()).toBeNull();
    await render({ folded: new Set(["b"]), frozen: true, query: "nowhere" });
    expect(rows()).toEqual([]);
    await render({ folded: new Set(["b"]), frozen: true });
    expect(rows()).toEqual(["parent", "b"]);
    await render({ folded: new Set(["b"]) });
    expect(rows()).toEqual(["parent", "a"]);
  });

  it("can hold the order without holding the fold, and keeps the focus on a row that comes out of it", async () => {
    await render({ folded: new Set(["a"]), frozen: true, holdFold: false });
    await act(async () => line()!.click());
    const row = host.querySelector<HTMLElement>('[data-dashboard-row="a"]')!;
    row.focus();
    await render({ folded: new Set(), frozen: true, holdFold: false });
    expect(line()).toBeNull();
    expect(rows()).toEqual(["parent", "a", "b"]);
    expect(document.activeElement).toBe(row);
  });
});
