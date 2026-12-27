import { describe, expect, it, vi } from "vitest";
import { controller, fetchedBytes, mocks, prepareResumedScreen, recording, recordings, resumedSizes, workspace } from "../helpers/liveTailObservation";
import { readPaneTail } from "../../src/components/layout/socketCommands";
import { __resetHeadlessBufferCacheForTests } from "../../src/components/terminal/headlessBuffer";
import { loadLiveTailTargets } from "../../src/lib/liveTail/targets";
import { LIVE_TAIL_INTERVAL_MS, LIVE_TAIL_READ_TIMEOUT_MS } from "../../src/stores/liveTailStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";

async function readInitialScreen() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  // Dynamic imports may still be pending when the observation deadline is scheduled.
  // Let xterm queue its write before flushing zero-delay work at the same instant.
  const queued = new Promise<void>(resolve => mocks.writeQueued.mockImplementationOnce(() => resolve()));
  const response = controller.getForApi();
  await Promise.race([queued, response]);
  await vi.advanceTimersByTimeAsync(0);
  return response;
}

describe("live-tail observations through real background reads and mock binary IPC", () => {
  it("recovers after cold target discovery outlives the observation deadline", async () => {
    recordings.set("cold", recording(100 * 1024, "Cold discovery answer"));
    useWorkspaceListStore.setState({ workspaces: [workspace("cold", "cold")], activeWorkspaceId: "cold" });
    const original = mocks.invoke.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "get_pty_metadata_snapshot") await gate;
      return original(command, args);
    });
    vi.useFakeTimers();
    const pending = controller.getForApi();
    try {
      await vi.advanceTimersByTimeAsync(LIVE_TAIL_READ_TIMEOUT_MS);
      expect((await pending).tabs).toEqual([]);
    } finally {
      release();
    }
    await vi.advanceTimersByTimeAsync(600);
    expect(controller.snapshot().tabs[0]).toMatchObject({ readable: true, rows: ["Resume complete", "Cold discovery answer"] });
  });
  it("keeps Hybrid live identity and does not revive a saved orange icon after an explicit shell observation", async () => {
    const current = workspace("hybrid", "hybrid-session", "claude");
    useWorkspaceListStore.setState({ workspaces: [current], activeWorkspaceId: current.id });
    usePaneMetadataStore.setState({ metadata: { "hybrid-session": { agentKind: "claude" } }, volatileMetadata: {} });
    let live: string | null = "claude-codex";
    mocks.invoke.mockImplementation(async command => command === "get_pty_metadata_snapshot"
      ? { "hybrid-session": { live_agent_kind: live, process_status: "working" } } : []);
    expect((await loadLiveTailTargets())[0].agentKind).toBe("claude-codex");
    live = null;
    expect((await loadLiveTailTargets())[0].agentKind).toBeNull();
    live = "claude";
    expect((await loadLiveTailTargets())[0].agentKind).toBe("claude");
  });
  it.each(resumedSizes)("reads an unmarked resumed screen in another workspace at %i bytes", async bytes => {
    prepareResumedScreen(bytes);
    const response = await readInitialScreen();
    expect(response.tabs.find(tab => tab.sessionId === "resumed")).toMatchObject({
      workspaceId: "other", readable: true, rows: ["Resume complete", "Final answer from resumed conversation"], fact: { kind: "alive" },
    });
    expect(mocks.lines).not.toHaveBeenCalled(); expect(fetchedBytes).toEqual([bytes]);
  });
  it("keeps a quiet resumed screen readable and fetches zero replay bytes on a later observation", async () => {
    recordings.set("resumed", recording(256 * 1024, "Final quiet answer"));
    useWorkspaceListStore.setState({ workspaces: [workspace("other", "resumed")], activeWorkspaceId: null });
    const first = await readInitialScreen();
    expect(first.tabs[0].readable).toBe(true);
    // Advance to the next scheduled poll, without also triggering a manual one.
    await vi.advanceTimersByTimeAsync(LIVE_TAIL_INTERVAL_MS + 1);
    const second = await controller.getForApi();
    expect(second.tabs[0]).toMatchObject({ readable: true, rows: ["Resume complete", "Final quiet answer"] });
    expect(fetchedBytes).toEqual([256 * 1024, 0]);
  });
  it("returns a compact unreadable observation for an actually missing session", async () => {
    const ws = workspace("missing", "missing-session");
    useWorkspaceListStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
    usePaneMetadataStore.setState({ metadata: { "missing-session": { agentStatus: "working" } } });
    expect((await controller.getForApi()).tabs[0]).toMatchObject({ readable: false, rows: [], fact: { kind: "unreadable" } });
  });
  it("accepts a background parser result past the shared deadline and keeps it on the next tick", async () => {
    // Warm dynamic module imports before fake time, while using the real parser.
    recordings.set("resumed", recording(256 * 1024, "Late resumed answer"));
    await readPaneTail("resumed", 40); __resetHeadlessBufferCacheForTests(); fetchedBytes.length = 0;
    useWorkspaceListStore.setState({ workspaces: [workspace("other", "resumed")], activeWorkspaceId: "front" });
    vi.useFakeTimers(); mocks.writeDelay = 1_600;
    const result = controller.getForApi();
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await result).tabs[0].readable).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(controller.snapshot().tabs[0]).toMatchObject({ readable: true, rows: ["Resume complete", "Late resumed answer"] });
    await vi.advanceTimersByTimeAsync(400);
    expect(controller.snapshot().tabs[0]).toMatchObject({ readable: true, rows: ["Resume complete", "Late resumed answer"] });
    expect(fetchedBytes).toEqual([256 * 1024, 0]);
  });
  it("accepts a slow binary IPC fetch after the observation deadline and retains its screen on the next tick", async () => {
    recordings.set("resumed", recording(256 * 1024, "Late IPC answer"));
    await readPaneTail("resumed", 40); __resetHeadlessBufferCacheForTests(); fetchedBytes.length = 0;
    useWorkspaceListStore.setState({ workspaces: [workspace("other", "resumed")], activeWorkspaceId: "front" });
    vi.useFakeTimers(); mocks.fetchDelay = 1_600;
    const result = controller.getForApi();
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await result).tabs[0].readable).toBe(false);
    expect(controller.store.getState().entries.resumed).toMatchObject({ readPending: true, readFailures: 0 });
    await vi.advanceTimersByTimeAsync(150);
    expect(controller.snapshot().tabs[0]).toMatchObject({ readable: true, rows: ["Resume complete", "Late IPC answer"] });
    const observedAt = controller.snapshot().tabs[0].observedAt;
    await vi.advanceTimersByTimeAsync(400);
    expect(controller.snapshot().tabs[0]).toMatchObject({ readable: true, observedAt, rows: ["Resume complete", "Late IPC answer"] });
    expect(controller.store.getState().entries.resumed).toMatchObject({ retained: true, readPending: true });
    expect(fetchedBytes).toEqual([256 * 1024]);
  });
});
