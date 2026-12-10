// @vitest-environment jsdom
// v0.90.19: the sidebar's last-lines peek is off by default and, when on, reads
// lightly. These tests count real readPaneTail-shaped calls over a minute.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLiveTailController, liveTailLightPolling, LIVE_TAIL_SIDEBAR_INTERVAL_MS, LIVE_TAIL_VISIBILITY_NUDGE_MS,
  type LiveTailTarget,
} from "../../src/stores/liveTailStore";
import { LiveTailSidebarConsumer } from "../../src/components/layout/LiveTailList";
import { __resetLiveBriefStoreForTests } from "../../src/stores/liveBriefStore";
import { __resetLiveTailRowVisibilityForTests, setLiveTailRowVisible } from "../../src/lib/liveTail/rowVisibility";
import { LIVE_TAIL_TEST_NOW } from "../fixtures/liveTailList";

const mocks = vi.hoisted(() => ({ acquire: vi.fn() }));
vi.mock("../../src/stores/liveTailStore", async () => ({
  ...await vi.importActual<typeof import("../../src/stores/liveTailStore")>("../../src/stores/liveTailStore"),
  acquireLiveTailConsumer: mocks.acquire,
}));
vi.mock("../../src/lib/livebrief", async () => ({
  ...await vi.importActual<typeof import("../../src/lib/livebrief")>("../../src/lib/livebrief"),
  getLiveBriefs: vi.fn(async () => []), subscribeLiveBriefs: vi.fn(async () => undefined),
  unsubscribeLiveBriefs: vi.fn(async () => undefined), onLiveBriefUpdate: vi.fn(async () => () => undefined),
}));

const TABS = 10, VISIBLE = ["tab-0", "tab-1", "tab-2"], MINUTE = 60_000;
const target = (index: number): LiveTailTarget => ({
  sessionId: `session-${index}`, workspaceId: "workspace", workspaceName: "Sample Workspace", paneId: "pane", tabId: `tab-${index}`,
  name: `Sample ${index}`, agentKind: "claude", status: "working", waitingForReply: false,
});
const all = Array.from({ length: TABS }, (_, index) => target(index));
const SCREEN = ["* Thinking… (1s · ↓ 10 tokens)"];
let controllers: Array<ReturnType<typeof createLiveTailController>>;

function build(options: { light: boolean; outputs?: () => Record<string, number | null> }) {
  const read = vi.fn(async (_sessionId: string) => SCREEN);
  const controller = createLiveTailController({
    listTargets: async () => all, readTail: read,
    loadOutputs: async () => options.outputs?.() ?? Object.fromEntries(all.map(t => [t.sessionId, Date.now()])),
    ...(options.light ? liveTailLightPolling : {}),
  });
  controllers.push(controller);
  return { controller, read };
}
async function advance(ms: number) { await act(async () => vi.advanceTimersByTimeAsync(ms)); }

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(LIVE_TAIL_TEST_NOW); vi.clearAllMocks();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  __resetLiveTailRowVisibilityForTests(); __resetLiveBriefStoreForTests(); controllers = [];
});
afterEach(() => { controllers.forEach(controller => controller.dispose()); __resetLiveTailRowVisibilityForTests(); __resetLiveBriefStoreForTests(); vi.useRealTimers(); });

describe("reads per minute with the sidebar open (10 tabs, 3 on screen)", () => {
  it("before: the plain controller reads every tab every 2 seconds", async () => {
    const { controller, read } = build({ light: false });
    controller.acquireConsumer("sidebar"); await advance(MINUTE);
    // ticks at 0, 2, 4 ... 60 s = 31 ticks over 10 tabs.
    expect(read).toHaveBeenCalledTimes(310);
  });

  it("after, moving output: only the 3 visible tabs, every 5 seconds", async () => {
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    const { controller, read } = build({ light: true });
    controller.acquireConsumer("sidebar"); await advance(MINUTE);
    expect(LIVE_TAIL_SIDEBAR_INTERVAL_MS).toBe(5_000);
    // ticks at 0, 5 ... 60 s = 13 ticks over 3 tabs.
    expect(read).toHaveBeenCalledTimes(39);
    expect(new Set(read.mock.calls.map(call => call[0]))).toEqual(new Set(["session-0", "session-1", "session-2"]));
  });

  it("after, quiet output: a screen with no new output is not fetched again", async () => {
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    const quiet = Object.fromEntries(all.map(t => [t.sessionId, LIVE_TAIL_TEST_NOW - 90_000]));
    const { controller, read } = build({ light: true, outputs: () => quiet });
    controller.acquireConsumer("sidebar"); await advance(MINUTE);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("after, nothing on screen: no screen is read", async () => {
    const { controller, read } = build({ light: true });
    controller.acquireConsumer("sidebar"); await advance(MINUTE);
    expect(read).not.toHaveBeenCalled();
  });

  it("the setting off: the sidebar consumer never acquires a lease and nothing is read", async () => {
    const { controller, read } = build({ light: true });
    mocks.acquire.mockImplementation((name: string) => controller.acquireConsumer(name));
    const host = document.createElement("div"); document.body.append(host);
    const root: Root = createRoot(host);
    await act(async () => root.render(<LiveTailSidebarConsumer open tailEnabled={false} />));
    await advance(MINUTE);
    expect(mocks.acquire).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    // Turning it on starts the lease; turning it off again releases it.
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    await act(async () => root.render(<LiveTailSidebarConsumer open tailEnabled />));
    await advance(MINUTE); expect(mocks.acquire).toHaveBeenCalledWith("sidebar"); expect(read).toHaveBeenCalledTimes(39);
    await act(async () => root.render(<LiveTailSidebarConsumer open tailEnabled={false} />));
    await advance(MINUTE); expect(read).toHaveBeenCalledTimes(39);
    await act(async () => root.unmount()); host.remove();
  });
});

describe("light polling details", () => {
  it("reads a row promptly after it is scrolled into view, once", async () => {
    const { controller, read } = build({ light: true });
    controller.acquireConsumer("sidebar"); await advance(0);
    expect(read).not.toHaveBeenCalled();
    setLiveTailRowVisible("tab-4", true); setLiveTailRowVisible("tab-5", true);
    await advance(LIVE_TAIL_VISIBILITY_NUDGE_MS - 1); expect(read).not.toHaveBeenCalled();
    await advance(1); expect(read.mock.calls.map(call => call[0]).sort()).toEqual(["session-4", "session-5"]);
    // Scrolling away stops further reads for that row.
    setLiveTailRowVisible("tab-4", false); read.mockClear(); await advance(5_000);
    expect(read.mock.calls.map(call => call[0])).toEqual(["session-5"]);
  });

  it("keeps the 2 second cadence for every tab while another consumer (hanabi) is active", async () => {
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    const { controller, read } = build({ light: true });
    const releaseSidebar = controller.acquireConsumer("sidebar"); await advance(100);
    expect(read).toHaveBeenCalledTimes(3); read.mockClear();
    const releaseHanabi = controller.acquireConsumer("hanabi-background"); await advance(2_100);
    // Every tab is read once the second consumer is present, at the 2 s cadence.
    expect(new Set(read.mock.calls.map(call => call[0])).size).toBe(TABS);
    read.mockClear(); await advance(4_000);
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(TABS * 2 - 1);
    expect(read.mock.calls.length).toBeLessThanOrEqual(TABS * 2 + 1);
    releaseHanabi(); read.mockClear();
    await advance(10_000); // back to the sidebar's own light cadence and visible rows
    expect(read.mock.calls.every(call => ["session-0", "session-1", "session-2"].includes(call[0]))).toBe(true);
    expect(read.mock.calls.length).toBeLessThanOrEqual(6);
    releaseSidebar();
  });

  it("serves the control API for every tab on demand, independent of what is visible", async () => {
    const { controller, read } = build({ light: true });
    const response = await controller.getForApi();
    expect(response.tabs).toHaveLength(TABS);
    expect(new Set(read.mock.calls.map(call => call[0])).size).toBe(TABS);
  });

  it("does not poll at all with no demand", async () => {
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    const { read } = build({ light: true });
    await advance(MINUTE); expect(read).not.toHaveBeenCalled();
  });

  it("re-reads when the PTY produced output after the screen was read", async () => {
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    let output = LIVE_TAIL_TEST_NOW - 90_000;
    const { controller, read } = build({ light: true, outputs: () => ({ "session-0": output, "session-1": output, "session-2": output }) });
    controller.acquireConsumer("sidebar"); await advance(0);
    expect(read).toHaveBeenCalledTimes(3);
    await advance(5_000); expect(read).toHaveBeenCalledTimes(3);
    output = Date.now() + 1; // output arrives after the held screen was read
    await advance(5_000); expect(read).toHaveBeenCalledTimes(6);
  });

  it("derives the same silence fact from a skipped read as from a real one", async () => {
    VISIBLE.forEach(id => setLiveTailRowVisible(id, true));
    const quiet = { "session-0": LIVE_TAIL_TEST_NOW - 90_000 };
    const light = build({ light: true, outputs: () => quiet }), plain = build({ light: false, outputs: () => quiet });
    light.controller.acquireConsumer("sidebar"); plain.controller.acquireConsumer("sidebar");
    await advance(40_000);
    const fact = (c: ReturnType<typeof createLiveTailController>) => c.snapshot().tabs.find(tab => tab.sessionId === "session-0")!.fact.kind;
    expect(light.read.mock.calls.filter(call => call[0] === "session-0")).toHaveLength(1);
    expect(plain.read.mock.calls.filter(call => call[0] === "session-0").length).toBeGreaterThan(10);
    expect(fact(light.controller)).toBe("frozen");
    expect(fact(light.controller)).toBe(fact(plain.controller));
  });
});
