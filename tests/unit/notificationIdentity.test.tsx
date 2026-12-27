// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDashboardCards, resolveDisplayState } from "../../src/components/dashboard/dashboardModel";
import { LiveTailList } from "../../src/components/layout/LiveTailList";
import PaneTabBar from "../../src/components/workspace/PaneTabBar";
import { getPtyMetadataSnapshot, onSavepointPublishProgress, type PtyMetadata } from "../../src/lib/ipc";
import { applyPtyMetadata, hydrateLiveAgents } from "../../src/lib/liveAgentMetadata";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { LIVE_TAIL_TEST_NOW as now, liveTailFixtureScene } from "../fixtures/liveTailList";
import { sampleSeat } from "../helpers/sampleSeat";

vi.mock("../../src/lib/ipc");

const conversation = "12340000-0000-4000-8000-000000000123";
const other = "12340000-0000-4000-8000-000000000456";
const id = "sample-session-0";
const started = now - 1_000;
const monitor: PtyMetadata = {
  session_id: id, session_epoch: 3, cwd: "C:/work", process_name: "claude.exe",
  agent_active: true, agent_kind: "claude-codex", live_agent_kind: "claude",
  agent_session_trusted: true, agent_session_id: conversation,
  observed_at: now, agent_started_at: now - 60_000,
};

let root: Root, host: HTMLDivElement;
let scene: ReturnType<typeof liveTailFixtureScene>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.mocked(onSavepointPublishProgress).mockResolvedValue(() => {});
  scene = liveTailFixtureScene(["alive"]);
  scene.workspace.panes[0].tabs[0].agentKind = "claude-codex";
  useWorkspaceListStore.setState({ workspaces: [scene.workspace], activeWorkspaceId: scene.workspace.id });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useLiveBriefStore.getState().reset();
  useSessionAttentionStore.getState().resetForTests();
  useSessionAttentionStore.setState({
    attentionBySession: { [id]: { sessionId: id, sessionEpoch: 3, sessionRevision: 4, attentionId: "done",
      kind: "done", uiState: "done", detail: null, stateSince: now - 5_000, occurrenceOrder: 1 } },
    statusSignalsBySession: { [id]: { health: "fresh", activity: "idle", lastMonitorAt: now,
      lastOutputAt: now, lastEvidenceAt: now, processStartedAt: now - 60_000 } },
  });
  host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderStates(seat: ReturnType<typeof sampleSeat>) {
  const seatBySession = { [id]: seat };
  useSessionAttentionStore.setState({ seatBySession });
  const workspace = useWorkspaceListStore.getState().workspaces[0];
  const pane = workspace.panes[0];
  const { metadata: metadataBySession, volatileMetadata: volatileMetadataBySession } = usePaneMetadataStore.getState();
  const { attentionBySession, statusSignalsBySession } = useSessionAttentionStore.getState();
  const brief = {
    ptySessionId: id, ptyGeneration: 3, agentSessionId: conversation, agentKind: pane.tabs[0].agentKind,
    telemetryHealth: "live", operationalState: "running", lastSuccessfulReadAt: now, lastEventAt: started,
    autonomy: { turnState: "active", openToolCount: 0, armedBackgroundCount: 0,
      turnStartedAt: started, notificationTurnStartedAt: started },
  } as LiveSessionBrief;
  const briefsBySession = { [id]: brief };
  useLiveBriefStore.setState({ briefsBySession });
  const [card] = buildDashboardCards([workspace], {
    metadataBySession, volatileMetadataBySession, attentionBySession, statusSignalsBySession, briefsBySession, seatBySession,
    lastLogBySession: {}, lastLogAtBySession: {}, seenAttentionByTab: new Map(),
    stallsBySession: {}, now, hasTerminalBuffer: () => true,
  });
  await act(async () => root.render(<>
    <PaneTabBar pane={pane} workspaceId={workspace.id} hasTerminalBuffer={() => true} />
    <LiveTailList {...scene} workspace={workspace} metadataBySession={metadataBySession}
      volatileMetadataBySession={volatileMetadataBySession} />
  </>));
  const idle = host.querySelector<HTMLButtonElement>(".live-tail-idle");
  if (idle) await act(async () => idle.click());
  return {
    dashboard: resolveDisplayState(card),
    header: host.querySelector(".pane-session-state")?.getAttribute("data-session-state"),
    tail: host.querySelector(".live-tail-row")?.getAttribute("data-tone"),
  };
}

describe("F-07 conversation identity", () => {
  it.each(["claude", "claude-codex"] as const)("uses the trusted %s snapshot before metadata persistence", async agent_kind => {
    scene.workspace.panes[0].tabs[0].agentKind = agent_kind;
    vi.mocked(getPtyMetadataSnapshot).mockResolvedValue({ [id]: { ...monitor, agent_kind } });
    await hydrateLiveAgents([id]);
    expect(usePaneMetadataStore.getState().volatileMetadata[id]?.liveAgentSessionId).toBe(conversation);
    expect(usePaneMetadataStore.getState().metadata[id]?.agentSessionId).toBeUndefined();
    expect(await renderStates(sampleSeat("working", { turn_active: true }))).toEqual({ dashboard: "running", header: "running", tail: "progress" });
  });

  it("accepts a trusted claude-codex conversation observed in its Claude process", async () => {
    applyPtyMetadata(monitor);
    expect(usePaneMetadataStore.getState().volatileMetadata[id]?.liveAgentSessionId).toBe(conversation);
    expect.soft(usePaneMetadataStore.getState().metadata[id]?.agentSessionId).toBe(conversation);
    expect.soft(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].agentSessionId).toBe(conversation);
    expect(await renderStates(sampleSeat("working", { turn_active: true }))).toEqual({ dashboard: "running", header: "running", tail: "progress" });
  });

  it("keeps the established identity path when both kinds are claude-codex", async () => {
    applyPtyMetadata({ ...monitor, live_agent_kind: "claude-codex" });
    expect(usePaneMetadataStore.getState().metadata[id]?.agentSessionId).toBe(conversation);
    expect(await renderStates(sampleSeat("working", { turn_active: true }))).toEqual({ dashboard: "running", header: "running", tail: "progress" });
  });

  it("rejects the previous brief when the live conversation changed before the saved ID", async () => {
    scene.workspace.panes[0].tabs[0].agentSessionId = conversation;
    vi.mocked(getPtyMetadataSnapshot).mockResolvedValue({ [id]: { ...monitor, agent_session_id: other } });
    await hydrateLiveAgents([id]);
    expect(await renderStates(sampleSeat("unknown"))).toEqual({ dashboard: "unknown", header: "unknown", tail: "neutral" });
  });

  it("ignores an ID still cached after the process observation became unknown", async () => {
    vi.mocked(getPtyMetadataSnapshot).mockResolvedValue({ [id]: monitor });
    await hydrateLiveAgents([id]);
    applyPtyMetadata({ ...monitor, process_name: undefined, agent_active: false, live_agent_kind: null });
    expect(usePaneMetadataStore.getState().volatileMetadata[id]).toMatchObject({
      liveAgentObservationKnown: false, liveAgentSessionId: conversation,
    });
    expect(await renderStates(sampleSeat("ended", { review: true }))).toEqual({ dashboard: "done", header: "done", tail: "neutral" });
  });

  it("does not match a live ID from a different provider", async () => {
    vi.mocked(getPtyMetadataSnapshot).mockResolvedValue({
      [id]: { ...monitor, agent_kind: "codex", live_agent_kind: "codex", process_name: "codex.exe" },
    });
    await hydrateLiveAgents([id]);
    expect(await renderStates(sampleSeat("ended", { review: true }))).toEqual({ dashboard: "done", header: "done", tail: "neutral" });
  });

  it("does not treat an untrusted transcript scan as a live conversation ID", async () => {
    applyPtyMetadata({ ...monitor, agent_session_trusted: false });
    expect(usePaneMetadataStore.getState().volatileMetadata[id]?.liveAgentSessionId).toBeUndefined();
    expect(await renderStates(sampleSeat("ended", { review: true }))).toEqual({ dashboard: "done", header: "done", tail: "neutral" });
  });
});
