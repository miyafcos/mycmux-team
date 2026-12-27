// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import { buildDashboardCards, type DashboardModelInput } from "../../src/components/dashboard/dashboardModel";
import { canonicalPeerWindowTabs } from "../../src/components/dashboard/peerWindowTabs";
import { shareSilentSessions, useStallStore } from "../../src/stores/stallStore";
import { peerIndex } from "./fixtures/peerWindowTabs";
import { sampleSeat } from "../helpers/sampleSeat";

afterEach(() => vi.unstubAllGlobals());

it("shows and clears silence on the same row in two windows without sharing drafts", () => {
  const channels = new Set<Channel>();
  const sent: unknown[] = [];
  class Channel {
    onmessage?: (event: { data: unknown }) => void;
    constructor() { channels.add(this); }
    postMessage(data: unknown) {
      sent.push(data);
      for (const other of channels) if (other !== this) other.onmessage?.({ data });
    }
    close() { channels.delete(this); }
  }
  vi.stubGlobal("BroadcastChannel", Channel);
  const owner = createStore(() => useStallStore.getInitialState());
  const viewer = createStore(() => useStallStore.getInitialState());
  const index = peerIndex();
  const workspace = canonicalPeerWindowTabs(index, [])[0].workspace;
  const id = "peer-session";
  const now = 1_798_000_000_000;
  const input: DashboardModelInput = {
    metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {}, lastLogAtBySession: {},
    attentionBySession: {}, seenAttentionByTab: new Map(), seatBySession: { [id]: sampleSeat("working", { turn_active: true }) },
    now, hasTerminalBuffer: () => true, stallsBySession: {},
  };
  const row = (local: boolean) => {
    const state = (local ? owner : viewer).getState();
    const [card] = buildDashboardCards(local ? [workspace] : [], {
      ...input, peerWindowTabs: local ? [] : index, stallsBySession: state.entries, peerSilence: state.peerSilence,
    });
    expect(card.tab.sessionId).toBe(id);
    return renderToStaticMarkup(<DashboardCardRow card={card} now={now} selected={false} open={false}
      hideWorkspaceBadge onSelect={() => {}} onJump={() => {}} />);
  };

  const stopOwner = shareSilentSessions("mycmux-w1", owner);
  owner.setState({ entries: {
    [id]: { sessionId: id, reason: "silent", since: now - 300_000 },
    draft: { sessionId: "draft", reason: "queued_input", since: now, detail: "送信前の文" },
  } });
  // The second window joins after the owner's first broadcast.
  const stopViewer = shareSilentSessions("main", viewer);
  try {
    for (const local of [true, false]) {
      expect(row(local)).toContain("作業中");
      expect(row(local)).toContain("5分 出力なし");
    }
    expect(viewer.getState().entries).toEqual({});
    expect(JSON.stringify(sent)).not.toContain("送信前の文");
    owner.setState({ entries: {} });
    for (const local of [true, false]) expect(row(local)).not.toContain("5分 出力なし");
  } finally {
    stopViewer();
    stopOwner();
  }
  expect(channels.size).toBe(0);
});
