// @vitest-environment jsdom
/**
 * The control API tells the state of a tab from the backend's seat alone, for this
 * window's tabs and for those of other windows. The screen, the foreground process
 * and whether a terminal is drawn decide nothing.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { serializePaneForSocket } from "../../src/components/layout/socketCommands";
import { seatForControl, type Seat, type SeatKind } from "../../src/lib/seat";
import { otherWindowWorkspaces, serializeOtherWindowPanes } from "../../src/lib/socketTabWindows";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import type { Pane } from "../../src/types";
import { sampleSeat } from "../helpers/sampleSeat";

const asked = (blocking: boolean, turn_active: boolean) => sampleSeat("needs_answer",
  { turn_active, ask: { kind: "input", since: 7, count: 1, blocking } });

const pane: Pane = { id: "p", agentId: "claude", sessionId: "pty", activeTabId: "tab",
  tabs: [{ id: "tab", sessionId: "pty", agentId: "claude", type: "terminal" }] };

/** The tab as `pane.list` tells it, while its screen says it waits and a process runs in front. */
function listed() {
  return serializePaneForSocket(pane, {
    activeSessionId: null, metadata: usePaneMetadataStore.getState().metadata, processMetadata: {},
    processMetadataAvailable: true, lastOutputBySession: {}, isTerminalMounted: () => true,
  }).tabs[0];
}

beforeEach(() => {
  useSessionAttentionStore.getState().resetForTests();
  usePaneMetadataStore.setState({ metadata: { pty: { agentStatus: "waiting", agentStatusAt: 5, processIsShell: false } } });
});

describe("agentStatus is answered as the backend answers ui_state", () => {
  const table: [string, Seat, "working" | "waiting" | "done" | "idle" | null][] = [
    ["working", sampleSeat("working"), "working"],
    ["remaining work", sampleSeat("background"), "working"],
    ["question the reply waits for", asked(true, true), "waiting"],
    ["question without details", sampleSeat("needs_answer"), "waiting"],
    ["question beside a running reply", asked(false, true), "working"],
    ["question left after the reply", asked(false, false), "done"],
    ...(["ended", "limit", "error", "cut"] as SeatKind[])
      .map((kind): [string, Seat, "done"] => [kind, sampleSeat(kind), "done"]),
    ["nothing asked yet", sampleSeat("idle"), "idle"],
    ["terminal ended", sampleSeat("stopped"), "idle"],
    ["not readable", sampleSeat("unknown"), null],
  ];
  it.each(table)("%s", (_name, seat, status) => {
    expect(seatForControl(seat).agentStatus).toBe(status);
  });
});

describe("pane.list", () => {
  it("tells the seat, when it began, and never the screen's own guess", () => {
    const seat = sampleSeat("background", { since: 1_234, work: { count: 2, shown: 2, kinds: [] } });
    useSessionAttentionStore.setState({ seatBySession: { pty: seat } });
    expect(listed()).toMatchObject({ agentStatus: "working", agentStatusAt: 1_234, agentStatusStale: false, seat,
      screenStatus: "waiting", screenObserved: true });
  });

  it("tells the seat of a tab of this window that was never drawn", () => {
    useSessionAttentionStore.setState({ seatBySession: { pty: sampleSeat("ended", { since: 9 }) } });
    const [tab] = serializePaneForSocket(pane, {
      activeSessionId: null, metadata: usePaneMetadataStore.getState().metadata, processMetadata: {},
      processMetadataAvailable: true, lastOutputBySession: {}, isTerminalMounted: () => false,
    }).tabs;
    expect(tab).toMatchObject({ agentStatus: "done", agentStatusAt: 9, agentStatusStale: false,
      screenStatus: null, screenObserved: false });
  });

  it("says it does not know while there is no seat or the seat is unknown", () => {
    expect(listed()).toMatchObject({ agentStatus: null, agentStatusAt: null, agentStatusStale: true, seat: null });
    useSessionAttentionStore.setState({ seatBySession: { pty: sampleSeat("unknown") } });
    expect(listed()).toMatchObject({ agentStatus: null, agentStatusStale: true });
  });

  it("tells the same of a tab of another window", () => {
    const seat = sampleSeat("ended", { since: 9, child_tabs: 1 });
    useSessionAttentionStore.setState({ seatBySession: { "pty-peer": seat } });
    const entries = otherWindowWorkspaces([{ window_label: "mycmux-w1", workspaces: [{ id: "w2", name: "北斗学院", panes: [
      { pane_id: "p2", agent_id: "claude", tabs: [{ tab_id: "tab-peer", session_id: "pty-peer", agent_id: "claude" }] },
    ] }] }] as unknown as Parameters<typeof otherWindowWorkspaces>[0], new Set(), "main");
    expect(serializeOtherWindowPanes(entries)[0].tabs[0])
      .toMatchObject({ agentStatus: "done", agentStatusAt: 9, agentStatusStale: false, seat: { child_tabs: 1 } });
  });
});
