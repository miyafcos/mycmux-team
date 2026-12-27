// @vitest-environment jsdom
/**
 * Every place that describes a conversation shows the words of the backend's seat: the
 * dashboard list and its headings and count, the tab header, the sidebar and the map. The seats and the words
 * come from the table the control API and the phone are held to.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contract from "../fixtures/seat_contract.json";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import { buildDashboardCards, cardWords, needsHumanCards, resolveDisplayState } from "../../src/components/dashboard/dashboardModel";
import { activitySections, orderSource } from "../../src/components/dashboard/dashboardTabOrder";
import { MinimapTabChip } from "../../src/components/dashboard/MinimapTabChip";
import { LiveTailList } from "../../src/components/layout/LiveTailList";
import PaneTabBar from "../../src/components/workspace/PaneTabBar";
import { cancelAppConfirmations } from "../../src/lib/appConfirmation";
import { onSavepointPublishProgress } from "../../src/lib/ipc";
import { confirmPaneClose } from "../../src/lib/paneCloseConfirmation";
import { __resetPtyReadGenerationsForTests, observePtyEpoch, replacePtyReadOwners } from "../../src/lib/ptyReadGeneration";
import { readSeat, type Seat } from "../../src/lib/seat";
import { restartSeatWaitForTests, seatHint, SEAT_SECTIONS, SEAT_SECTION_TITLES, SEAT_WAIT_MS } from "../../src/lib/seatPresentation";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import { liveTailFixtureScene, setLiveTailSeat } from "../fixtures/liveTailList";
import { peerIndex } from "./fixtures/peerWindowTabs";

vi.mock("../../src/lib/ipc");

const now = contract.now;
// The clock parts of the texts are written for Japan; everywhere else only the rest is compared.
const inJapan = new Date(now).getTimezoneOffset() === -540;
const clockless = (text: string) => inJapan ? text : text.replace(/(\d+\/\d+ )?\d+:\d\d/g, "時刻");

const workspace = (count: number): Workspace => ({
  id: "w", name: "ひかりスタ", gridTemplateId: "1x1", status: "running", createdAt: 1,
  panes: [{ id: "p", agentId: "claude", sessionId: "pty-0", activeTabId: "tab-0",
    tabs: Array.from({ length: count }, (_, i) => ({ id: `tab-${i}`, sessionId: `pty-${i}`, agentId: "claude",
      agentKind: "claude" as const, type: "terminal" as const, label: "北斗学院の台割" })) }],
});

function cards(seats: (Seat | undefined)[]) {
  return buildDashboardCards([workspace(seats.length)], {
    metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {},
    lastLogAtBySession: Object.fromEntries(seats.map((_, i) => [`pty-${i}`, now - 1_000])),
    attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {},
    seatBySession: Object.fromEntries(seats.map((seat, i) => [`pty-${i}`, seat])), now, hasTerminalBuffer: () => true,
  });
}

function row(seat: Seat | undefined): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<DashboardCardRow card={cards([seat])[0]} selected={false} open={false}
    now={now} hideWorkspaceBadge onSelect={() => {}} onJump={() => {}} />);
  return host.firstElementChild as HTMLElement;
}
/** The words of the row's state mark; outside the dashboard they sit on the icon inside it. */
function rowWords(element: HTMLElement): string | null {
  const mark = element.querySelector(".cmux-dash-row-status [data-dashboard-status]");
  return mark ? (mark.getAttribute("aria-label") ?? mark.querySelector("[aria-label]")!.getAttribute("aria-label")) : null;
}

const seatNamed = (name: string) => readSeat(contract.cases.find(entry => entry.name === name)!.seat)!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  restartSeatWaitForTests(now - SEAT_WAIT_MS);
  useSessionAttentionStore.getState().resetForTests();
});
afterEach(() => vi.useRealTimers());

// The words of a parent whose child tab runs are the same in the list, the tab header
// and the sidebar: the three tables below all hold this case to the contract.
const PARENT_WAITS = "返答終了 · 子のタブ 1 件が作業中";

describe("a parent whose child tab runs", () => {
  it("is described in the words of the table", () => {
    expect(contract.cases.find(entry => entry.name === "finished, its tabs still running")!.text).toBe(PARENT_WAITS);
  });

  it("is described the same when its tab is in another window", () => {
    const peer = buildDashboardCards([workspace(1)], {
      metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {}, lastLogAtBySession: {},
      attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {}, now, hasTerminalBuffer: () => true,
      seatBySession: { "peer-session": seatNamed("finished, its tabs still running") }, peerWindowTabs: peerIndex(),
    }).find(card => card.tab.sessionId === "peer-session")!;
    expect(cardWords(peer)!.label).toBe(PARENT_WAITS);
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<DashboardCardRow card={peer} selected={false} open={false}
      now={now} hideWorkspaceBadge onSelect={() => {}} onJump={() => {}} />);
    expect(rowWords(host.firstElementChild as HTMLElement)).toBe(PARENT_WAITS);
  });
});

describe("the dashboard list says what the seat says", () => {
  it.each(contract.cases)("$name", ({ seat: raw, text, section }) => {
    const seat = readSeat(raw)!;
    expect(clockless(rowWords(row(seat))!)).toBe(clockless(text));
    expect(cardWords(cards([seat])[0])!.section).toBe(section);
  });

  it("counts beside the bulb exactly what the phone counts", () => {
    const all = cards(contract.cases.map(entry => readSeat(entry.seat)!));
    expect(needsHumanCards(all)).toHaveLength(contract.cases.filter(entry => entry.counted).length);
  });

  it("lists the headings in the table's order, each with its rows", () => {
    const all = cards(contract.cases.map(entry => readSeat(entry.seat)!));
    const sections = activitySections(orderSource(all),
      new Map(all.map(card => [card.tab.id, cardWords(card)!.section])), new Set());
    const expected = SEAT_SECTIONS.map(section => ({
      title: SEAT_SECTION_TITLES[section], count: contract.cases.filter(entry => entry.section === section).length,
    })).filter(entry => entry.count);
    expect(sections.map(section => ({ title: section.title, count: section.rows.length }))).toEqual(expected);
  });

  it("tells on hover why a reply stopped without its results", () => {
    const hint = "処理の結果を受け取れずに止まっています。文を送ると続きます";
    expect(row(seatNamed("result not taken up")).title).toContain(hint);
    expect(row(seatNamed("failed reply")).title).not.toContain(hint);
  });

  it("says nothing while the first seat may still come, then that it cannot tell", () => {
    restartSeatWaitForTests(now);
    expect(rowWords(row(undefined))).toBeNull();
    restartSeatWaitForTests(now - SEAT_WAIT_MS);
    expect(rowWords(row(undefined))).toBe("状態確認不能");
  });
});

describe("the tab header says what the seat says", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.mocked(onSavepointPublishProgress).mockResolvedValue(() => {});
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("keeps the unnamed claude-codex label across the header, sidebar, dashboard and window close dialog", async () => {
    const scene = liveTailFixtureScene(["progress"]);
    const current = scene.workspace;
    const pane = current.panes[0];
    const tab = pane.tabs[0];
    tab.label = undefined;
    tab.labelSource = undefined;
    tab.agentKind = "claude-codex";
    const metadataBySession = { [tab.sessionId]: { cwd: "/dev/mycmux", agentKind: tab.agentKind } } as const;
    const volatileMetadataBySession = { [tab.sessionId]: { ptyAlive: true, liveAgentKind: "claude", liveAgentObservationKnown: true } };
    const [card] = buildDashboardCards([current], {
      metadataBySession, volatileMetadataBySession, lastLogBySession: {}, lastLogAtBySession: {},
      attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {}, now, hasTerminalBuffer: () => true,
    });
    const previous = usePaneMetadataStore.getState();
    const layout = useWorkspaceListStore.getState();
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    usePaneMetadataStore.setState({ metadata: metadataBySession, volatileMetadata: volatileMetadataBySession });
    try {
      await act(async () => root.render(<>
        <PaneTabBar pane={pane} workspaceId={current.id} hasTerminalBuffer={() => true} />
        <LiveTailList {...scene} metadataBySession={metadataBySession} volatileMetadataBySession={volatileMetadataBySession} />
        <DashboardCardRow card={card} selected={false} open={false} now={now} hideWorkspaceBadge onSelect={() => {}} onJump={() => {}} />
      </>));
      const closing = confirmPaneClose(current.panes, "window");
      const labels = [host.querySelector(".pane-active-heading-name"), host.querySelector(".live-tail-name"),
        host.querySelector(".cmux-dash-row-title strong"), document.querySelector("[data-cmux-app-confirmation] li")];
      cancelAppConfirmations();
      await closing;
      expect(labels.map(element => element?.textContent)).toEqual(Array(4).fill("claude-codex · mycmux"));
    } finally {
      await act(async () => root.render(null));
      usePaneMetadataStore.setState(previous);
      useWorkspaceListStore.setState(layout);
    }
  });

  it.each(["working", "background", "question that does not stop the reply", "cut off", "limit that needs the user",
    "finished, not opened", "finished, its tabs still running"])("%s", async name => {
    const current = workspace(1);
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: "w" });
    useSessionAttentionStore.setState({ seatBySession: { "pty-0": seatNamed(name) } });
    await act(async () => root.render(<PaneTabBar pane={current.panes[0]} workspaceId="w" hasTerminalBuffer={() => true} />));
    const expected = contract.cases.find(entry => entry.name === name)!.text;
    expect(clockless(host.querySelector(".pane-session-state")!.textContent!)).toBe(clockless(expected));
  });
});

describe("the sidebar row says what the seat says", () => {
  const id = "sample-session-0";
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    __resetPtyReadGenerationsForTests();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    __resetPtyReadGenerationsForTests();
    vi.unstubAllGlobals();
  });

  /** A row whose screen and notifications all say something else than the seat. */
  async function sidebarRow(seat: Seat) {
    const scene = liveTailFixtureScene(["error"]);
    scene.targets[0].status = "waiting";
    scene.targets[0].waitingForReply = true;
    replacePtyReadOwners(Symbol("seat-on-screen"), new Set([id]));
    observePtyEpoch(id, 17);
    useSessionAttentionStore.setState({ seatBySession: { [id]: seat }, attentionBySession: { [id]: {
      sessionId: id, sessionEpoch: 17, sessionRevision: 1, attentionId: "sample-question", kind: "input",
      detail: null, uiState: "waiting", stateSince: now - 60_000, occurrenceOrder: 1,
    } } });
    await act(async () => root.render(<LiveTailList {...scene} />));
    const element = host.querySelector<HTMLButtonElement>(".live-tail-row")!;
    await act(async () => element.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    return {
      badge: element.querySelector(".live-tail-badge")?.textContent ?? null,
      lines: [...document.querySelectorAll(".live-tail-popup .live-tail-fact")].map(line => line.textContent!),
    };
  }

  it.each(contract.cases)("$name", async ({ seat: raw, text, section }) => {
    const seat = readSeat(raw)!;
    const { badge, lines } = await sidebarRow(seat);
    expect(clockless(lines[0])).toBe(clockless(text));
    expect(badge).toBe(section === "needsAnswer" || section === "limit" ? text.split(" · ")[0] : null);
    expect(lines.slice(1)).toEqual(seatHint(seat) ? [seatHint(seat)] : []);
  });

  it.each(["failed reply", "cut off", "limit that needs the user", "limit that continues by itself"])("does not fold away %s behind a quiet screen", async name => {
    const scene = liveTailFixtureScene(["idle"]);
    scene.targets[0].status = "idle";
    setLiveTailSeat(id, seatNamed(name));
    await act(async () => root.render(<LiveTailList {...scene} />));
    expect(host.querySelector(".live-tail-idle")).toBeNull();
    expect(host.querySelector(".live-tail-badge")).not.toBeNull();
  });

  it("shows the automatic limit before any screen has been read", async () => {
    const scene = liveTailFixtureScene(["idle"]);
    scene.targets[0].status = "idle";
    setLiveTailSeat(id, seatNamed("limit that continues by itself"));
    await act(async () => root.render(<LiveTailList {...scene} entries={{}} />));
    expect(host.querySelector(".live-tail-idle")).toBeNull();
    expect(host.querySelector(".live-tail-badge")?.textContent).toBe("利用上限");
  });
});

describe("the map tile says what the seat says", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function tile(seat: Seat | undefined) {
    if (seat) useSessionAttentionStore.setState({ seatBySession: { "pty-0": seat } });
    await act(async () => root.render(<MinimapTabChip chip={{ tabId: "tab-0", sessionId: "pty-0", index: 0,
      label: "北斗学院の台割", typeGlyph: "", mark: null, isActiveTab: true, isPinned: false, declared: false }}
      workspaceId="w" paneId="p" selected={false} open={false} selectedTabIds={new Set()} groupPulseTabIds={new Set()}
      displayState={resolveDisplayState(cards([seat])[0])} collapsed={false} now={now}
      onSelect={() => {}} onSelectGroup={() => {}} />));
    const element = host.querySelector("button")!;
    const line = element.querySelector<HTMLElement>(".cmux-minimap-status-line")!;
    return { element, line, mark: rowMark(element) };
  }
  const rowMark = (element: HTMLElement) => {
    const mark = element.querySelector(".cmux-minimap-status-line [data-dashboard-status]");
    return mark ? (mark.getAttribute("aria-label") ?? mark.querySelector("[aria-label]")!.getAttribute("aria-label")) : null;
  };

  it.each(contract.cases)("$name", async ({ seat: raw, text }) => {
    const seat = readSeat(raw)!;
    const { element, line, mark } = await tile(seat);
    expect(clockless(mark!)).toBe(clockless(text));
    for (const spoken of [element.title, element.getAttribute("aria-label")!, line.title]) {
      expect(clockless(spoken)).toContain(clockless(text));
      if (seatHint(seat)) expect(spoken).toContain(seatHint(seat));
    }
  });

  it("says nothing while the first seat may still come, then that it cannot tell", async () => {
    restartSeatWaitForTests(now);
    const early = await tile(undefined);
    expect(early.mark).toBeNull();
    expect(early.element.getAttribute("aria-label")).not.toContain("状態確認不能");
    expect(early.element.title).not.toContain("状態確認不能");
    restartSeatWaitForTests(now - SEAT_WAIT_MS);
    const late = await tile(undefined);
    expect(late.mark).toBe("状態確認不能");
  });
});
