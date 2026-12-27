// @vitest-environment jsdom
/**
 * The first start after 0.91.4. The worker test takes these same tab lists and
 * marks and checks the seats that come back to both windows.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SeatKind } from "../../src/lib/seat";
import upgrade from "../fixtures/seat_upgrade.json";
import { sampleSeat } from "../helpers/sampleSeat";

const invoke = vi.hoisted(() => vi.fn(async (_command: string, _args?: unknown) => {}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));
vi.mock("../../src/lib/humanSent", () => ({ hasHumanSent: () => false, onHumanSentChanged: () => () => {} }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const seats = new Map(Object.entries(upgrade.seats));
const ended = 1_700_000_000_000;

type Report = (store: { applySnapshot: (list: never) => void; applyChanged: (one: never) => void }, sessions: object[]) => void;
const list = (sessions: object[]) => ({ v: 2, kind: "event", event: "status.snapshot", server_epoch: "first", seq: 1, sessions }) as never;
// 0.91.4 had counted to 98 when it put the conversation to sleep. The new app counts from 1.
const counted = structuredClone(upgrade.storage);
counted["mycmux:dormant-completions"]["w9-shut-done"].attention.sessionRevision = 98;

describe("the first start after 0.91.4", () => {
  it("adds no unread dot and no row that needs review", () => firstStart(upgrade.storage, 1, (store, sessions) => store.applySnapshot(list(sessions))));
  it("says the same when each tab reports after an empty list", () => firstStart(counted, null, (store, sessions) => {
    store.applySnapshot(list([]));
    sessions.forEach((session, index) => store.applyChanged({ ...session, v: 2, kind: "event", event: "status.changed", server_epoch: "first", seq: index + 2 } as never));
  }));

  /** `asleep`: the epoch of a tab without a process. `report`: how the states reach a window. */
  async function firstStart(storage: typeof upgrade.storage, asleep: number | null, report: Report) {
    vi.useFakeTimers();
    for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, JSON.stringify(value));

    for (const given of [upgrade.first, upgrade.late]) {
      // A second window starts with fresh stores after the first one handed over its marks.
      const publicationId = given === upgrade.first ? undefined : "late-window";
      vi.stubGlobal("__MYCMUX_LAYOUT_PUBLICATION_ID__", publicationId);
      vi.resetModules();
      invoke.mockClear();
      const attention = await import("../../src/stores/sessionAttentionStore");
      const { useWorkspaceListStore } = await import("../../src/stores/workspaceListStore");
      const { startSeatTabs } = await import("../../src/lib/seatTabs");
      const { buildDashboardCards, cardWords, needsHumanCards } = await import("../../src/components/dashboard/dashboardModel");

      const tabs = given.map(({ tabId: id, sessionId, agentSessionId }) => ({ id, sessionId, agentSessionId, agentId: "claude",
        agentKind: "claude" as const, type: "terminal" as const, label: id }));
      const workspaces = [{ id: "w", name: "ひかりスタ", gridTemplateId: "1x1" as const, status: "running" as const, createdAt: 1,
        panes: [{ id: "p", agentId: "claude", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs }] }];
      useWorkspaceListStore.setState({ workspaces, activeWorkspaceId: "w" });
      const stop = startSeatTabs();
      await vi.advanceTimersByTimeAsync(100);
      stop();

      const stored = attention.useSessionAttentionStore.getState();
      expect([...stored.seenAttentionByTab]).toEqual(storage["mycmux:seen-attention-by-tab"]);
      expect(stored.dormantCompletionsBySession).toEqual(storage["mycmux:dormant-completions"]);
      const marks = storage["mycmux:done-mark-by-tab"].flatMap(([id, at]) => {
        const tab = tabs.find(tab => tab.id === id);
        return tab ? [["seat_set_done", { sessionId: tab.sessionId, at, brought: true, tabId: tab.id }]] : [];
      });
      expect(invoke.mock.calls.filter(([command]) => command.startsWith("seat_"))).toEqual([
        ["seat_set_tabs", { tabs: given, publicationId }], ...marks,
      ]);

      const sessions = tabs.map(({ sessionId }) => {
        const { kind, ...flags } = seats.get(sessionId)!;
        const alive = kind === "ended";
        return { session_id: sessionId, session_revision: 1,
          status: { session_epoch: alive ? 1 : asleep, lifecycle: alive ? "alive" : "exited", ui_state: alive ? "done" : "idle",
            attention: { kind: alive ? "done" : "none", attention_id: alive ? `new-${sessionId}` : null, detail: null, state_since: ended },
            seat: sampleSeat(kind as SeatKind, { since: ended, turn_ended_at: ended, ...flags }) } };
      });
      report(stored, sessions);
      const state = attention.useSessionAttentionStore.getState();
      expect(attention.summarizeUnseenAttention(tabs, state.attentionBySession, state.seenAttentionByTab).count).toBe(0);
      for (const tab of tabs) {
        const known = state.attentionBySession[tab.sessionId];
        expect(attention.isAttentionUnseen(tab.id, known, state.seenAttentionByTab)).toBe(false);
        expect(attention.attentionCategory(tab.id, known, state.seenAttentionByTab)).toBeNull();
      }
      const cards = buildDashboardCards(workspaces, { metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {},
        lastLogAtBySession: {}, attentionBySession: state.attentionBySession, seenAttentionByTab: state.seenAttentionByTab,
        dormantCompletionsBySession: state.dormantCompletionsBySession, stallsBySession: {}, seatBySession: state.seatBySession,
        now: ended + 2_000, hasTerminalBuffer: id => seats.get(id)?.kind === "ended" });
      expect(cards.map(card => cardWords(card)!.label)).toEqual(given === upgrade.first
        ? ["返答終了 · 0分前", "完了", "返答終了 · 0分前", "終了済み", "完了"]
        : ["終了済み", "完了"]);
      expect(needsHumanCards(cards)).toEqual([]);
    }
    for (const [key, value] of Object.entries(storage)) expect(JSON.parse(localStorage.getItem(key)!)).toEqual(value);
  }
});
