// @vitest-environment jsdom
/**
 * Text left in an input box raises a notification once its tab has been quiet for
 * five minutes of the PC being awake. Neither a sleep nor a change of the PC's clock
 * may count as quiet, and nothing judged before a sleep confirms a notification.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDashboardCards } from "../../src/components/dashboard/dashboardModel";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";

// The page clock runs on through a sleep; the backend's awake clock does not.
const pc = vi.hoisted(() => ({
  slept: 0, drafted: true, unreadable: false, ptyOutput: 0,
  ledger: [] as DispatchEntry[], scan: vi.fn<() => void>(),
}));
vi.mock("../../src/lib/ipc", async (original) => ({ ...await original<typeof import("../../src/lib/ipc")>(),
  getAwakeMs: async () => performance.now() - pc.slept,
  dispatchClaimWatchdog: async () => true,
  dispatchScan: async () => { pc.scan(); return pc.ledger; },
  getPtyMetadataSnapshot: async () => Object.fromEntries(["pty", "pty1", "pty2", "pty3", "pty4", "pty5"]
    .map((id) => [id, { session_id: id, cwd: "example", process_status: "idle", last_output_at: pc.ptyOutput }])),
  getSessionScrollback: async () => ({ data: new Uint8Array(), startOffset: 0, endOffset: 0 }) }));
vi.mock("../../src/components/layout/tabSweep", async (original) => ({ ...await original<typeof import("../../src/components/layout/tabSweep")>(),
  readTail: async () => {
    if (pc.unreadable) throw new Error("screen not available");
    return [pc.drafted ? "❯ 送る前の下書き" : "❯"];
  } }));
vi.mock("../../src/lib/agentDormancy", async (original) => ({ ...await original<typeof import("../../src/lib/agentDormancy")>(),
  fingerprintDormancySemanticState: async (lines: string[]) => lines.join("\n") }));

import { connectDispatchWatchdog, useDispatchWatchdogStore } from "../../src/stores/dispatchWatchdogStore";
import { connectStallStore, useStallStore } from "../../src/stores/stallStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useToastStore } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import type { DispatchEntry } from "../../src/lib/ipc";
import { readSessionStatusSignals } from "../../src/lib/sessionStatusSignals";
import { sampleSeat } from "../helpers/sampleSeat";

const START = 1_798_000_000_000;
const MINUTE = 60_000;
let disconnect = () => {};
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const found = () => useStallStore.getState().entries.pty?.reason ?? null;

/** The timers stop and both clocks of the window move on. */
function sleep(ms: number) {
  pc.slept += ms;
  vi.setSystemTime(Date.now() + ms);
}

function openTabs(sessionIds: string[]) {
  useWorkspaceListStore.setState({ workspaces: [{ id: "w", name: "ひかりスタ", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "p", agentId: "claude", sessionId: "pty", activeTabId: "tab-pty",
      tabs: sessionIds.map((sessionId) => ({ id: `tab-${sessionId}`, sessionId, agentId: "claude", type: "terminal" })) }] }] as Workspace[] });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLogAt: Object.fromEntries(sessionIds.map((id) => [id, START])) });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const page = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => page() + pc.slept);
  pc.slept = 0;
  pc.drafted = true;
  pc.unreadable = false;
  pc.ptyOutput = 0;
  pc.ledger = [];
  pc.scan.mockReset();
  useDispatchWatchdogStore.getState().clear();
  useToastStore.setState({ toasts: [] });
  useSessionAttentionStore.getState().resetForTests();
  openTabs(["pty"]);
  disconnect = connectStallStore();
  await advance(0);
});
afterEach(() => { disconnect(); vi.restoreAllMocks(); vi.useRealTimers(); });

function working() {
  pc.drafted = false;
  useSessionAttentionStore.setState({
    seatBySession: { pty: sampleSeat("working", { turn_active: true }) },
    statusSignalsBySession: { pty: readSessionStatusSignals({ activity: "running_silent" }) },
  });
}

function watch() {
  useSettingsStore.setState({ notificationsEnabled: true, dispatchWatchdogEnabled: true,
    dispatchWatchdogNotify: true, dispatchWatchdogIntervalMinutes: 1, dispatchStallMinutes: 45 });
  const stopStall = disconnect;
  const stopWatchdog = connectDispatchWatchdog();
  disconnect = () => { stopWatchdog(); stopStall(); };
}

const badge = () => usePaneMetadataStore.getState().metadata.pty?.notificationCount ?? 0;
const findings = () => useDispatchWatchdogStore.getState().queue;

describe("how long a tab has been quiet", () => {
  it("shows a silent reply on the first screen check at five minutes", async () => {
    working();
    const row = () => {
      const now = Date.now();
      const [card] = buildDashboardCards(useWorkspaceListStore.getState().workspaces, {
        metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {}, lastLogAtBySession: { pty: START },
        attentionBySession: {}, seenAttentionByTab: new Map(), seatBySession: useSessionAttentionStore.getState().seatBySession,
        stallsBySession: useStallStore.getState().entries, now, hasTerminalBuffer: () => true,
      });
      return renderToStaticMarkup(createElement(DashboardCardRow, { card, now, selected: false, open: false,
        hideWorkspaceBadge: true, onSelect: () => {}, onJump: () => {} }));
    };
    await advance(5 * MINUTE - 1);
    expect(row()).not.toContain("5分 出力なし");
    await advance(1);
    expect(row()).toContain("作業中");
    expect(row()).toContain("5分 出力なし");
  });

  it.each(["status", "metadata", "snapshot"])("restarts on identical terminal output reported by %s", async (source) => {
    working();
    const output = () => {
      if (source === "snapshot") pc.ptyOutput = Date.now();
      else if (source === "metadata") usePaneMetadataStore.getState().setVolatileMetadata("pty", { backendLastOutputAt: Date.now() });
      else useSessionAttentionStore.setState({ statusSignalsBySession: {
        pty: readSessionStatusSignals({ activity: "running_silent", last_output_at: Date.now() }),
      } });
    };
    await advance(4 * MINUTE);
    output();
    await advance(4 * MINUTE);
    expect(found()).toBeNull();
    await advance(MINUTE);
    expect(found()).toBe("silent");
    output();
    if (source === "snapshot") await advance(30_000);
    expect(found()).toBeNull();
  });
  it("counts five minutes of the app running", async () => {
    await advance(4 * MINUTE);
    expect(found()).toBeNull();
    await advance(MINUTE);
    expect(found()).toBe("queued_input");
  });

  it.each([["eight hours forward", 8 * 60 * MINUTE], ["one hour back", -60 * MINUTE]])(
    "is not changed by a clock set %s", async (_name, jump) => {
      await advance(MINUTE);
      vi.setSystemTime(Date.now() + jump);
      await advance(MINUTE);
      expect(found()).toBeNull();
      await advance(3 * MINUTE);
      expect(found()).toBe("queued_input");
    });

  it("counts what was written after the clock went back from then", async () => {
    // The screen's time from before the change stays the largest of the three.
    usePaneMetadataStore.setState({ metadata: { pty: { screenStatusAt: START } } });
    await advance(MINUTE);
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    usePaneMetadataStore.setState({ lastLogAt: { pty: Date.now() } });
    await advance(4 * MINUTE);
    expect(found()).toBeNull();
    await advance(2 * MINUTE);
    expect(found()).toBe("queued_input");
  });

  it("waits the last minute after a sleep that came four minutes in", async () => {
    await advance(4 * MINUTE);
    sleep(10 * MINUTE);
    await advance(30_000);
    expect(found()).toBeNull();
    await advance(30_000);
    expect(found()).toBe("queued_input");
  });

  it("counts no more than it watched when the window is first shown late", async () => {
    disconnect();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    disconnect = connectStallStore();
    await advance(0);
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(0);
    expect(found()).toBeNull();
    await advance(5 * MINUTE);
    expect(found()).toBe("queued_input");
  });
});

describe("after a sleep, with more tabs than one check reads", () => {
  const tabs = ["pty", "pty1", "pty2", "pty3", "pty4", "pty5"];

  it("reads every screen again at once and keeps nothing judged before", async () => {
    openTabs(tabs);
    await advance(6 * MINUTE);
    expect(Object.keys(useStallStore.getState().entries)).toHaveLength(6);
    pc.drafted = false;
    sleep(10 * MINUTE);
    await advance(30_000);
    expect(useStallStore.getState().entries).toEqual({});
  });

  it("notifies only after two checks of what was read after waking", async () => {
    disconnect();
    openTabs(tabs);
    useSettingsStore.setState({ notificationsEnabled: true, dispatchWatchdogEnabled: true,
      dispatchWatchdogNotify: true, dispatchWatchdogIntervalMinutes: 1 });
    useDispatchWatchdogStore.getState().clear();
    useToastStore.setState({ toasts: [] });
    const stopWatchdog = connectDispatchWatchdog();
    const stopStall = connectStallStore();
    disconnect = () => { stopWatchdog(); stopStall(); };
    await advance(6 * MINUTE);
    expect(useDispatchWatchdogStore.getState().queue.map((item) => item.confirmations)).toEqual([1, 1, 1, 1, 1, 1]);

    sleep(10 * MINUTE);
    // The watch looks first, before any screen was read again.
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(0);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    await advance(MINUTE);
    expect(useDispatchWatchdogStore.getState().queue.map((item) => item.confirmations)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    await advance(MINUTE);
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });
});

describe("watchdog evidence across clock changes", () => {
  const old = (): DispatchEntry => ({
    slug: "child", tabSessionId: "pty", ts: new Date(START - 80 * MINUTE).toISOString(),
    hasDone: false, hasVerdict: false, hasAsk: false, liveState: "RUNNING",
    sessionLogAgeMinutes: 60, sessionLogMtimeMs: START - 60 * MINUTE,
  });

  it.each(["sleep", "forward", "back"])("requires an awake minute since the last output after %s", async (jump) => {
    working();
    usePaneMetadataStore.getState().setVolatileMetadata("pty", { backendLastOutputAt: START });
    pc.ledger = [old()];
    watch();
    await advance(0);
    expect(findings()).toEqual([]);
    if (jump === "sleep") sleep(10 * MINUTE);
    else vi.setSystemTime(Date.now() + (jump === "forward" ? 8 * 60 : -60) * MINUTE);
    pc.ledger[0].sessionLogAgeMinutes = Math.max(0, (Date.now() - pc.ledger[0].sessionLogMtimeMs!) / MINUTE);
    await advance(30_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(0);
    expect(findings()).toEqual([]);
    await advance(30_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(0);
    expect(findings().map(item => item.kind)).toEqual(["stalled"]);
  });

  it.each([8 * 60, -60])("ages the same log in awake time through a %i minute clock change", async (jump) => {
    pc.ledger = [{ ...old(), sessionLogAgeMinutes: 43, sessionLogMtimeMs: START - 43 * MINUTE }];
    watch();
    await advance(0);
    vi.setSystemTime(Date.now() + jump * MINUTE);
    pc.ledger[0].sessionLogAgeMinutes = Math.max(0, 44 + jump);
    await advance(MINUTE);
    expect(findings()).toEqual([]);
    await advance(MINUTE);
    expect(findings().map(item => item.kind)).toEqual(["stalled"]);
    pc.ledger[0].sessionLogMtimeMs = Date.now();
    await advance(MINUTE);
    expect(findings()).toEqual([]);
  });

  it.each(["ask", "done_needs_review"])("rechecks %s if the second scan sleeps", async (kind) => {
    pc.ledger = [{ ...old(), hasAsk: kind === "ask", hasVerdict: kind !== "ask", verify: "auto-fail" }];
    watch();
    await advance(0);
    expect(findings()[0]).toMatchObject({ kind, confirmations: 1 });
    pc.scan.mockImplementationOnce(() => sleep(10 * MINUTE));
    await advance(MINUTE);
    expect(badge()).toBe(0);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(pc.scan.mock.calls.length).toBeGreaterThanOrEqual(3);
    await advance(MINUTE);
    expect(badge()).toBe(0);
    await advance(MINUTE);
    expect(badge()).toBe(1);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it("does not count an unreadable screen as a second confirmation or as a cleared draft", async () => {
    await advance(5 * MINUTE);
    watch();
    await advance(0);
    expect(findings()[0].confirmations).toBe(1);
    pc.unreadable = true;
    await advance(MINUTE);
    expect(findings()[0].confirmations).toBe(0);
    expect(badge()).toBe(0);
    pc.unreadable = false;
    await advance(2 * MINUTE);
    expect(badge()).toBe(1);
  });

  it("keeps the notified draft through a failed wake read, and holds ledger notices too", async () => {
    openTabs(["pty", "pty1"]);
    await advance(5 * MINUTE);
    pc.ledger = [{ ...old(), tabSessionId: "pty1" }];
    watch();
    await advance(MINUTE);
    expect(badge()).toBe(1);
    const notified = [...useDispatchWatchdogStore.getState().notifiedKeys];
    pc.ledger[0].hasAsk = true;
    pc.unreadable = true;
    sleep(10 * MINUTE);
    await advance(2 * MINUTE);
    expect(found()).toBe("queued_input");
    expect([...useDispatchWatchdogStore.getState().notifiedKeys]).toEqual(notified);
    expect(usePaneMetadataStore.getState().metadata.pty1?.notificationCount ?? 0).toBe(0);
    pc.unreadable = false;
    await advance(3 * MINUTE);
    expect(badge()).toBe(1);
    expect(usePaneMetadataStore.getState().metadata.pty1?.notificationCount).toBe(1);
    pc.drafted = false;
    await advance(MINUTE);
    expect(found()).toBeNull();
  });

  it("drops a confirmed draft immediately when a smaller timestamp arrives before the next screen check", async () => {
    usePaneMetadataStore.setState({ metadata: { pty: { screenStatusAt: START } } });
    await advance(5 * MINUTE);
    watch();
    await advance(0);
    expect(findings()[0]).toMatchObject({ kind: "tab_queued_input", confirmations: 1 });
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    pc.drafted = false;
    usePaneMetadataStore.setState({ lastLogAt: { pty: Date.now() } });
    expect(found()).toBeNull();
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(0);
    expect(badge()).toBe(0);
    expect(findings()).toEqual([]);
  });
});
