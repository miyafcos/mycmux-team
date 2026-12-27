import { dashboardText } from "../helpers/dashboardA11y";
// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  windowLabel: "main",
  hasTerminalBuffer: true,
  syncDashboardEvents: vi.fn(),
  stopEventPolling: vi.fn(),
  onSessionStatusChanged: vi.fn(() => Promise.resolve(() => {})),
  handleSocketCommand: vi.fn(),
  readPaneTail: vi.fn(async (): Promise<string[]> => []),
  observeActiveSession: vi.fn(),
  observeAheadSessions: vi.fn(),
  submitAskQuestionChoice: vi.fn(async () => ({ ok: true, stopReason: null, keysSent: [] })),
  submitAskQuestionReview: vi.fn(async () => ({ ok: true, stopReason: null, keysSent: [] })),
  isAskQuestionBusy: vi.fn(() => false),
  attentionCards: vi.fn(), invoke: vi.fn(), mappings: vi.fn(),
}));

vi.mock("../../src/stores/liveBriefStore", async () => {
  const actual = await vi.importActual<typeof import("../../src/stores/liveBriefStore")>("../../src/stores/liveBriefStore");
  return {
    ...actual,
    connectLiveBriefStore: () => () => {},
    syncDashboardEvents: mocks.syncDashboardEvents,
    stopEventPolling: mocks.stopEventPolling,
  };
});

vi.mock("../../src/lib/focusController", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/focusController")>("../../src/lib/focusController");
  return {
    ...actual,
    focusController: { ...actual.focusController, request: vi.fn(), focusSessionSoon: vi.fn() },
  };
});

vi.mock("../../src/lib/ipc", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/ipc")>("../../src/lib/ipc");
  return { ...actual, crsmListSessions: async () => [], onSessionStatusChanged: mocks.onSessionStatusChanged, readAgentSessionMappings:mocks.mappings, getWindowFragments:async()=>usePeerWindowTabsStore.getState().index.map(entry=>({window_label:entry.window_label,pending:entry.pending,workspaces:[]})) };
});

const panelProbe = vi.hoisted(() => ({
  on: false,
  ready: { status: "ready" as const, requestKey: "PANEL-PROBE-KEY", oneLine: "Probe summary", completionAssessment: "Probe assessment",
    nextActions: [{ label: "P1", prompt: "P1 prompt" }, { label: "P2", prompt: "P2 prompt" }, { label: "P3", prompt: "P3 prompt" }] },
}));

vi.mock("../../src/lib/backgroundAiScheduler", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/backgroundAiScheduler")>("../../src/lib/backgroundAiScheduler");
  return { ...actual, observeActiveSession: mocks.observeActiveSession,
    observeAheadSessions: mocks.observeAheadSessions.mockImplementation(actual.observeAheadSessions),
    nextActionRequestKey: (...args: Parameters<typeof actual.nextActionRequestKey>) => panelProbe.on ? "PANEL-PROBE-KEY" : actual.nextActionRequestKey(...args),
    useBackgroundAiSuggestion(sessionId: string | null) {
      // Keep hook order stable when the panel fixture changes before unmount.
      const suggestion = actual.useBackgroundAiSuggestion(sessionId);
      return panelProbe.on && sessionId === "s-first" ? panelProbe.ready : suggestion;
    },
  };
});

vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  getTerminalWriteCounter: () => 0,
  hasMountedTerminal: () => true,
  hasTerminalBuffer: () => mocks.hasTerminalBuffer,
}));

vi.mock("../../src/components/dashboard/WatchStatusRow", () => ({
  WatchStatusRow: () => <div data-watch-status="true" />,
}));

vi.mock("../../src/components/dashboard/AttentionCards", () => ({
  AttentionCards: (props: unknown) => {
    mocks.attentionCards(props);
    return <div data-attention-cards="true" />;
  },
}));

vi.mock("../../src/components/workspace/BrowserPane", () => ({
  default: () => <div data-dashboard-preview-pane="true" />,
}));

vi.mock("../../src/components/dashboard/askQuestionRouting", async () => {
  const actual = await vi.importActual<typeof import("../../src/components/dashboard/askQuestionRouting")>(
    "../../src/components/dashboard/askQuestionRouting",
  );
  return {
    ...actual,
    submitAskQuestionChoice: mocks.submitAskQuestionChoice,
    submitAskQuestionReview: mocks.submitAskQuestionReview,
    isAskQuestionBusy: mocks.isAskQuestionBusy,
  };
});

vi.mock("@tauri-apps/api/core",async original=>({...await original<typeof import("@tauri-apps/api/core")>(),invoke:mocks.invoke}));

vi.mock("../../src/lib/windowContext", async original => ({ ...await original<object>(), windowLabel: () => mocks.windowLabel }));
// Which children are finished is judged elsewhere; a test here names them.
const foldProbe = vi.hoisted(() => ({ ids: null as ReadonlySet<string> | null }));
vi.mock("../../src/components/dashboard/useDashboardTabOrder", async original => {
  const actual = await original<typeof import("../../src/components/dashboard/useDashboardTabOrder")>();
  return { ...actual, useFoldedChildren: (...args: Parameters<typeof actual.useFoldedChildren>) => {
    const real = actual.useFoldedChildren(...args);
    return foldProbe.ids ?? real;
  } };
});
import { clampDashboardChatDropIndicatorOffset, DashboardView } from "../../src/components/dashboard/DashboardView";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { ANSWER_SETTLES_MS, useInterventionFeedbackStore } from "../../src/components/dashboard/interventionRouting";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import {
  DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT,
  DASHBOARD_INBOX_COLUMN_ID,
  DASHBOARD_PREVIEW_COLUMN_ID,
  DASHBOARD_MINIMAP_COLLAPSED_STORAGE_KEY,
  DASHBOARD_MINIMAP_DEFAULT_WIDTH,
  DASHBOARD_MINIMAP_MIN_WIDTH,
  DASHBOARD_MINIMAP_STORAGE_KEY,
  DASHBOARD_SESSION_LIST_COLLAPSED_STORAGE_KEY,
  dashboardMinimapMaxWidth,
  useDashboardViewStore,
} from "../../src/stores/dashboardViewStore";
import { useThemeStore } from "../../src/stores/themeStore";
import { resolveTheme } from "../../src/lib/theme/resolveTheme";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { __resetReportInboxStoreForTests, useReportInboxStore } from "../../src/stores/reportInboxStore";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useRecentInputStore } from "../../src/stores/recentInputStore";
import { usePaneDragStore } from "../../src/stores/paneDragStore";
import { useSessionAttentionStore, type SessionAttention } from "../../src/stores/sessionAttentionStore";
import { ingestAskQuestionLines, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { classifyStallCandidate, useStallStore } from "../../src/stores/stallStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useLauncherDirsStore } from "../../src/stores/launcherDirsStore";
import { useGroupingRuntimeStore } from "../../src/stores/groupingRuntimeStore";
import type { PaneTab, Workspace } from "../../src/types";
import { usePeerWindowTabsStore } from "../../src/components/dashboard/peerWindowTabsStore";
import { peerIndex } from "./fixtures/peerWindowTabs";
import * as ownerNavigation from "../../src/lib/agentResumeOwner";
import { useToastStore, __resetToastStoreForTests } from "../../src/stores/toastStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { mountDetachedDashboardHost } from "../../src/lib/dashboardHost";
import { publishSeat } from "../helpers/followSeats";
import { sampleSeat } from "../helpers/sampleSeat";

const NOW = Date.parse("2026-08-14T12:00:00.000Z");

function tab(id: string, sessionId: string, label: string): PaneTab {
  return { id, sessionId, agentId: "codex", agentKind: "codex", label, type: "terminal" };
}

function workspace(tabs: PaneTab[], activeTabId = tabs[0].id): Workspace {
  return {
    id: "ws-a",
    name: "Workspace A",
    gridTemplateId: "1x1",
    panes: [{ id: "pane-a", agentId: "codex", sessionId: tabs[0].sessionId, activeTabId, tabs }],
    status: "running",
    createdAt: NOW,
    splitColumns: [["pane-a"]],
  };
}

function brief(overrides: Partial<LiveSessionBrief> = {}): LiveSessionBrief {
  return {
    ptySessionId: "s-ask",
    agentSessionId: "agent-ask",
    agentKind: "codex",
    ptyInstanceId: "instance-ask",
    ptyGeneration: 1,
    sourceRevision: 1,
    ptyInputRevision: 1,
    task: "Answer the question",
    latestInstruction: null,
    taskSourceEventIds: [],
    activityKind: null,
    activityText: "Waiting for an answer",
    activitySourceEventId: null,
    checkpoint: null,
    checkpointEvidenceEventIds: [],
    pendingInputKind: "yesNo",
    pendingPrompt: "Continue?",
    pendingOptions: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
    promptEventId: "prompt-ask",
    promptHash: "hash-ask",
    eventSeq: 1,
    operationalState: "needsHuman",
    telemetryHealth: "live",
    lastEventAt: NOW,
    lastSuccessfulReadAt: NOW,
    updatedAt: NOW,
    serviceEpoch: "epoch-a",
    briefRevision: 1,
    ...overrides,
  };
}

function doneAttention(sessionId: string): SessionAttention {
  return {
    sessionId,
    attentionId: `done-${sessionId}`,
    kind: "done",
    detail: null,
    sessionRevision: 1,
    uiState: "idle",
    stateSince: NOW - 60_000,
    occurrenceOrder: 1,
  };
}

function inputAttention(sessionId: string, occurrenceOrder: number): SessionAttention {
  return {
    sessionId,
    attentionId: `input-${sessionId}`,
    kind: "input",
    detail: "Needs an answer",
    sessionRevision: occurrenceOrder,
    uiState: "waiting",
    stateSince: NOW - 30_000,
    occurrenceOrder,
  };
}

function seedDashboard(input: {
  workspace: Workspace;
  selectedTabId: string;
  chatColumnTabIds?: string[];
  activeChatColumn?: number;
  attention?: Record<string, SessionAttention>;
  seats?: Record<string, ReturnType<typeof sampleSeat>>;
  briefs?: LiveSessionBrief[];
}): void {
  useWorkspaceListStore.setState({ workspaces: [input.workspace], activeWorkspaceId: input.workspace.id });
  const lastLogAt = Object.fromEntries(input.workspace.panes.flatMap((pane) => pane.tabs.map((item) => [item.sessionId, NOW])));
  usePaneMetadataStore.setState({ metadata: {}, lastLog: {}, lastLogAt });
  useSessionAttentionStore.setState({
    attentionBySession: input.attention ?? {},
    seatBySession: input.seats ?? {},
    seenAttentionByTab: new Map(),
  });
  useStallStore.getState().replaceEntries({});
  useLiveBriefStore.getState().reset();
  useLiveBriefStore.getState().applyBriefs(input.briefs ?? []);
  useDashboardViewStore.setState({
    open: true,
    query: "",
    workspaceFilter: null,
    agentFilter: null,
    stateFilter: null,
    selectedTabId: input.selectedTabId,
    chatColumnTabIds: input.chatColumnTabIds ?? [input.selectedTabId],
    activeChatColumn: input.activeChatColumn ?? 0,
    chatColumnLimit: DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT,
    pinnedChatColumnTabIds: [],
    previewColumn: null,
    highlightedEventId: null,
    highlightedEventRequest: 0,
    sessionListCollapsed: false,
  });
}

function centerBreadcrumb(container: HTMLElement): string | null {
  return container.querySelector<HTMLElement>("[data-dashboard-chat-column][data-active='true'] [data-dashboard-breadcrumb]")?.dataset.dashboardBreadcrumb ?? null;
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

function dispatchPointer(target: HTMLElement, type: string, pointerId: number, clientX: number): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    button: { value: 0 },
    clientX: { value: clientX },
    isPrimary: { value: true },
    pointerId: { value: pointerId },
  });
  target.dispatchEvent(event);
}

function pointer(type: string, pointerId: number, clientX: number, clientY: number): PointerEvent {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    button: { value: 0 },
    clientX: { value: clientX },
    clientY: { value: clientY },
    isPrimary: { value: true },
    pointerId: { value: pointerId },
    screenX: { value: clientX },
    screenY: { value: clientY },
  });
  return event as PointerEvent;
}

function stubElementFromPoint(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: vi.fn(() => element),
  });
}

function stubChatColumnGeometry(bounds: readonly { left: number; right: number }[]): HTMLElement {
  const columnsRoot = container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns")!;
  const columns = Array.from(columnsRoot.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]"));
  const right = bounds.at(-1)?.right ?? 0;
  Object.defineProperty(columnsRoot, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left: 0, top: 0, right, bottom: 120, width: right, height: 120 }),
  });
  for (const [index, column] of columns.entries()) {
    const rect = bounds[index]!;
    Object.defineProperty(column, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ ...rect, top: 0, bottom: 120, width: rect.right - rect.left, height: 120 }),
    });
  }
  stubElementFromPoint(columnsRoot);
  return columnsRoot;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mocks.windowLabel = "main";
  mocks.hasTerminalBuffer = true;
  usePeerWindowTabsStore.setState({ index: [], completedReads: 0, pollers: 0, reading: false, requestSequence: 0, handledRequestSequence: 0 });
  useSettingsStore.setState({conversationHistoryMode:"agent-wheel"});
  mocks.mappings.mockImplementation(async(ids:string[])=>Object.fromEntries(ids.map(id=>[id,{agent_kind:"codex",session_id:`exact-${id}`}])));
  mocks.invoke.mockClear().mockImplementation(async(cmd:string,args:any)=>{
    if(cmd!=="open_transcript_history")return null;
    const b=useLiveBriefStore.getState().briefsBySession[args.request.ptySessionId];if(b?.telemetryHealth==="unavailable")throw "permissionDenied";
    return {readerId:args.request.ptySessionId,sourceGeneration:"g",snapshotEnd:"0",items:[],olderCursor:null,newerCursor:"tail",latestCursor:"latest",scanContinuation:null,reachedStart:true,reachedFence:true,diagnostics:[]};
  });
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setViewportWidth(1200);
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  mocks.syncDashboardEvents.mockClear();
  mocks.stopEventPolling.mockClear();
  mocks.onSessionStatusChanged.mockClear();
  mocks.observeActiveSession.mockClear();
  mocks.observeAheadSessions.mockClear();
  mocks.attentionCards.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useDashboardViewStore.setState({
    open: false,
    selectedTabId: null,
    chatColumnTabIds: [],
    activeChatColumn: 0,
    chatColumnLimit: DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT,
    pinnedChatColumnTabIds: [],
    previewColumn: null,
    minimapWidth: null,
    minimapCollapsed: false,
    sessionListCollapsed: false,
  });
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  useSessionAttentionStore.getState().resetForTests();
  useAskQuestionStore.getState().resetForTests();
  useStallStore.getState().replaceEntries({});
  useLiveBriefStore.getState().reset();
  __resetReportInboxStoreForTests();
  useInterventionFeedbackStore.getState().reset();
  useRecentInputStore.setState({ recentBySession: {} });
  usePaneDragStore.getState().clearDrag();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderDashboard(onClose = vi.fn()): Promise<void> {
  await act(async () => {
    root.render(<DashboardView onClose={onClose} />);
    await Promise.resolve();
  });
}

describe("dashboard project and activity switch", () => {
  const first = tab("list-first", "s-list-first", "First");
  const second = tab("list-second", "s-list-second", "Second");
  const third = tab("list-third", "s-list-third", "Third");
  const row = (id: string) => container.querySelector<HTMLElement>('[data-dashboard-row="' + id + '"]')!;
  const rowButton = (id: string) => row(id).querySelector<HTMLButtonElement>(".cmux-dash-row-title")!;
  const mode = (name: "activity" | "project") => container.querySelector<HTMLButtonElement>('[data-list-mode="' + name + '"]')!;
  const toggle = (name: "activity" | "project" = "activity") => act(async () => { mode(name).click(); });
  const order = () => [...container.querySelectorAll<HTMLElement>("[data-dashboard-row]")].map(el => el.dataset.dashboardRow);
  const headings = () => [...container.querySelectorAll(".cmux-dash-list-section")].map(el => el.getAttribute("aria-label"));
  const list = () => container.querySelector<HTMLElement>(".cmux-dash-list")!;
  const region = () => container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
  function ask(...tabs: PaneTab[]) {
    useSessionAttentionStore.setState({
      seatBySession: Object.fromEntries(tabs.map(t => [t.sessionId, sampleSeat("needs_answer", { since: NOW - 30_000 })])),
      attentionBySession: Object.fromEntries(tabs.map((t, i) => [t.sessionId, inputAttention(t.sessionId, i + 1)])),
      statusSignalsBySession: Object.fromEntries(tabs.map(t => [t.sessionId,
        { activity: "idle", health: "fresh", lastMonitorAt: NOW, lastEvidenceAt: NOW, lastOutputAt: NOW, processStartedAt: NOW - 1000 }])),
    });
  }
  function withRegistry() {
    const view = { doc: { entries: [{ section: "books", label: "白樺", path: "D:/shirakaba" }] } };
    useLauncherDirsStore.setState({ view: view as NonNullable<ReturnType<typeof useLauncherDirsStore.getState>["view"]> });
  }
  afterEach(() => { useLauncherDirsStore.setState({ view: null }); foldProbe.ids = null; });

  const line = () => container.querySelector<HTMLButtonElement>(".cmux-dash-list-finished")!;
  async function press(key: string, shiftKey = false) {
    const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    return event;
  }

  it("shows where to choose a conversation only while no column is open", async () => {
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id, chatColumnTabIds: [] });
    useDashboardViewStore.setState({ selectedTabId: null });
    await renderDashboard();
    const hint = () => container.querySelector(".cmux-dashboard-chat-columns-empty");
    expect(hint()?.textContent).toBe("左の一覧から会話を選ぶと、ここに出ます");
    await act(async () => rowButton(first.id).click());
    expect(container.querySelector("[data-dashboard-chat-column]")).not.toBeNull();
    expect(hint()).toBeNull();
  });

  it("reaches the finished children line with Up and Down while an answer is waiting", async () => {
    foldProbe.ids = new Set([third.id]);
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    ask(second);
    await renderDashboard();
    await act(async () => rowButton(first.id).focus());
    await press("ArrowDown");
    expect(document.activeElement).toBe(rowButton(second.id));
    await press("ArrowDown");
    expect(document.activeElement).toBe(line());
    // Enter, Space and Tab are left to the button; jsdom does not click for them.
    for (const key of ["Enter", " ", "Tab"]) expect((await press(key)).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(line());
    await act(async () => line().click());
    await press("ArrowDown");
    expect(document.activeElement).toBe(rowButton(third.id));
    await press("ArrowUp");
    expect(document.activeElement).toBe(line());
    await press("k");
    expect(document.activeElement).toBe(rowButton(second.id));
    await press("j");
    expect(document.activeElement).toBe(line());
  });

  it("holds the fold under the mouse, not while the search field keeps the focus", async () => {
    foldProbe.ids = new Set([third.id]);
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    await renderDashboard();
    await act(async () => list().querySelector("input")!.focus());
    await act(async () => { list().dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
    foldProbe.ids = new Set();
    await act(async () => ask(second));
    expect(row(third.id)).toBeNull();
    await act(async () => { list().dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: region() })); });
    expect(row(third.id)).not.toBeNull();
    expect(line()).toBeNull();
    foldProbe.ids = new Set([second.id]);
    await act(async () => ask(third));
    expect(row(second.id)).toBeNull();
    expect(line().textContent).toBe(dashboardStrings.finishedChildren(1));
  });

  it.each(["region", "search"])("releases the activity list and live polling order after a mouse click from %s", async start => {
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    await renderDashboard();
    await toggle();
    const button = rowButton(second.id);
    await act(async () => {
      if (start === "search") list().querySelector("input")!.focus();
      button.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      button.dispatchEvent(pointer("pointerdown", 71, 5, 5));
      // jsdom does not perform the browser's focus default action on mousedown.
      if (button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))) button.focus();
      button.dispatchEvent(pointer("pointerup", 71, 5, 5));
      button.click();
    });
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    await act(async () => ask(third));
    expect(order()).toEqual([first.id, second.id, third.id]);
    await act(async () => { button.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: region() })); });
    await act(async () => ask(first, third));
    const polling = mocks.syncDashboardEvents.mock.calls.at(-1)![0].visibleIds;
    expect.soft(polling.slice(0, 2)).toEqual([first.sessionId, third.sessionId]);
    expect.soft(headings()[0]).toBe("要回答");
    expect.soft(order()).toEqual([first.id, third.id, second.id]);
    await act(async () => {
      useWorkspaceListStore.setState({ workspaces: [workspace([first, second, third, tab("new", "s-new", "New")])] });
    });
    expect(headings()).not.toContain("追加");
  });

  it.each(["Tab", "Escape", "/", "Enter"])("runs the %s shortcut from the selected row after keyboard navigation", async key => {
    const close = vi.fn();
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    ask(third);
    await renderDashboard(close);
    await act(async () => rowButton(first.id).focus());
    await act(async () => { rowButton(first.id).dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })); });
    expect(document.activeElement).toBe(rowButton(second.id));
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => { rowButton(second.id).dispatchEvent(event); });
    if (key === "Tab") {
      expect(useDashboardViewStore.getState().selectedTabId).toBe(third.id);
      expect(document.activeElement).toBe(rowButton(third.id));
    } else if (key === "/") {
      expect(document.activeElement).toBe(list().querySelector("input"));
    } else {
      expect(close).toHaveBeenCalledOnce();
      const active = useWorkspaceListStore.getState().workspaces[0].panes[0].activeTabId;
      expect(active).toBe(key === "Enter" ? second.id : first.id);
    }
    expect(event.defaultPrevented).toBe(true);
  });

  it("keeps selection and focus together when every conversation column is pinned", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    useDashboardViewStore.setState({ pinnedChatColumnTabIds: [first.id], chatColumnLimit: 1 });
    await renderDashboard();
    await act(async () => rowButton(first.id).focus());
    await act(async () => { rowButton(first.id).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
    expect(document.activeElement).toBe(rowButton(first.id));
  });

  it("keeps native activation for an unselected row and Tab when no urgent seat exists", async () => {
    const close = vi.fn();
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard(close);
    await act(async () => rowButton(second.id).focus());
    for (const key of ["Enter", "Tab", " "]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { rowButton(second.id).dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(close).not.toHaveBeenCalled();
  });

  it("leaves the selected row's work count in control of mouse focus, Enter and Tab with an urgent row", async () => {
    const worker = { ...tab("tab-ask", "s-ask", "Worker"), agentSessionId: "agent-ask" };
    seedDashboard({
      workspace: workspace([worker, second]), selectedTabId: worker.id,
      briefs: [brief({
        pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running",
        autonomy: {
          turnState: "active", openToolCount: 0, armedBackgroundCount: 1, backgroundState: "known",
          runningBackground: { command: 1, agent: 0, monitor: 0 },
        },
      })],
    });
    ask(second);
    publishSeat(worker.sessionId, sampleSeat("working", { turn_active: true,
      work: { count: 1, shown: 1, kinds: [{ kind: "command", count: 1 }] } }));
    const close = vi.fn();
    await renderDashboard(close);
    expect(row(second.id).dataset.dashboardState).toBe("needsHuman");
    const count = row(worker.id).querySelector<HTMLButtonElement>("[data-dashboard-background-work]")!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => { if (count.dispatchEvent(down)) count.focus(); });
    expect(document.activeElement).toBe(count);
    for (const key of ["Enter", "j", "ArrowDown", "Tab"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { count.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
      expect(useDashboardViewStore.getState().selectedTabId).toBe(worker.id);
    }
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps both launcher IDs together during a frozen asynchronous close without jumping to Added", async () => {
    const launcher: PaneTab = { id: "s3-launch", sessionId: "s-launch", type: "launcher", agentId: "shell-starter", cwd: "D:/working" };
    const other = { ...launcher, id: "s3-other", sessionId: "s-other" };
    seedDashboard({ workspace: workspace([first, launcher, other], launcher.id), selectedTabId: launcher.id });
    const operations = await import("../../src/lib/paneCloseOperation");
    const close = operations.closePaneOperation;
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const delayed = vi.spyOn(operations, "closePaneOperation").mockImplementationOnce(async (...args) => {
      await gate;
      return close(...args);
    });
    try {
      await renderDashboard();
      await act(async () => rowButton(first.id).focus());
      await act(async () => container.querySelector<HTMLButtonElement>('[data-dashboard-launcher] button[title="端末"]')!.click());
      const id = useDashboardViewStore.getState().selectedTabId!;
      expect(delayed).toHaveBeenCalledOnce();
      expect(id).not.toBe(launcher.id);
      expect.soft(headings()).toEqual(["Workspace A"]);
      expect.soft(order()).toEqual([first.id, launcher.id, id, other.id]);
      expect.soft(row(id).closest("section")).toBe(row(launcher.id).closest("section"));
      expect.soft(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).not.toContain(row(id));
      await act(async () => { finish(); await gate; });
      expect(order()).toEqual([first.id, id, other.id]);
      expect(row(id).dataset.dashboardActive).toBe("true");
    } finally {
      finish();
      delayed.mockRestore();
    }
  });

  it("keeps a promoted project's only evidence across a dashboard reopen and drops it for a different session", async () => {
    const elder = tab("s3-elder", "s-elder", "Elder");
    const parent = { ...tab("s3-parent", "s-parent", "青葉出版｜担当"), labelSource: "user" as const, delegatedByTabId: elder.id };
    const child = { ...tab("s3-child", "s-child", "Child"), delegatedByTabId: parent.id };
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (name, args) => {
      if (name !== "read_grouping_spawn_parents") return invoke(name, args);
      return args.tabIds.includes(parent.id) ? { [parent.id]: elder.id, [child.id]: parent.id } : { [child.id]: elder.id };
    });
    seedDashboard({ workspace: workspace([elder, parent, child]), selectedTabId: elder.id });
    await renderDashboard();
    expect(headings()).toEqual(["青葉出版"]);
    await act(async () => { useWorkspaceListStore.setState({ workspaces: [workspace([elder, child])] }); });
    expect(row(child.id).dataset.listDepth).toBe("1");
    expect(headings()).toEqual(["青葉出版"]);
    await act(async () => root.render(null));
    await renderDashboard();
    expect.soft(headings()).toEqual(["青葉出版"]);
    expect(row(child.id).dataset.listDepth).toBe("1");
    await act(async () => root.render(null));
    seedDashboard({ workspace: workspace([{ ...elder, sessionId: "new-elder" }, { ...child, sessionId: "new-child" }]), selectedTabId: elder.id });
    await renderDashboard();
    expect(headings()).toEqual(["Workspace A"]);
  });

  it.each(["online", "web"] as const)("omits the composer on a %s document", async type => {
    const doc = { ...second, type, presetId: type === "web" ? "browser" : undefined };
    seedDashboard({ workspace: workspace([first, doc], doc.id), selectedTabId: doc.id });
    await renderDashboard();
    const column = container.querySelector('[data-dashboard-chat-column="list-second"]')!;
    expect(column).not.toBeNull();
    expect(row(doc.id).textContent).toContain("資料");
    expect(column.querySelector(".cmux-dashboard-composer")).toBeNull();
  });

  it.each([false, true])("shows shell output or a neutral message without an empty information box (output: %s)", async hasOutput => {
    const shell: PaneTab = { id: "shell", sessionId: "s-shell", type: "terminal", agentId: "shell" };
    seedDashboard({ workspace: workspace([shell]), selectedTabId: shell.id,
      seats: { [shell.sessionId]: sampleSeat("working") },
      briefs: [brief({ ptySessionId: shell.sessionId, agentKind: "", agentSessionId: "", telemetryHealth: "unlinked",
        task: null, activityText: null, pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running" })] });
    mocks.readPaneTail.mockResolvedValueOnce(hasOutput ? ["echo abc", "abc"] : []);
    await renderDashboard();
    const column = container.querySelector('[data-dashboard-chat-column="shell"]')!;
    expect(column.querySelector(".cmux-dashboard-telemetry-fallback, [data-dashboard-chat-empty=unavailable]")).toBeNull();
    expect(column.textContent).toContain(hasOutput ? "echo abc" : "この端末には会話がありません");
    expect(column.querySelector(".cmux-dashboard-thinking")?.textContent).toContain("作業中");
    expect(column.querySelector("textarea")).not.toBeNull();
  });

  it("does not report a dead terminal on a launcher in a three-column dashboard", async () => {
    const launcher: PaneTab = { id: "pick", sessionId: "s-pick", type: "launcher", agentId: "shell-starter" };
    seedDashboard({ workspace: workspace([first, second, launcher]), selectedTabId: first.id,
      chatColumnTabIds: [first.id, second.id, launcher.id],
      seats: { [first.sessionId]: sampleSeat("stopped"), [launcher.sessionId]: sampleSeat("unknown") } });
    useStallStore.getState().replaceEntries({
      [launcher.sessionId]: { sessionId: launcher.sessionId, reason: "pty_dead", since: NOW },
    });
    await renderDashboard();
    expect(container.querySelectorAll("[data-dashboard-chat-column]")).toHaveLength(3);
    const header = container.querySelector('[data-dashboard-chat-column="pick"] header')!;
    expect(header.textContent).toContain("未起動");
    expect(header.querySelector(".cmux-dashboard-chat-header-stall")).toBeNull();
    expect(container.querySelector('[data-dashboard-chat-column="list-first"] header')?.textContent).toContain("終了済み");
  });

  it("keeps the interrupted state and puts the long dormancy explanation in the title", async () => {
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id,
      seats: { [first.sessionId]: sampleSeat("cut", { since: NOW - 60_000 }) } });
    usePaneMetadataStore.setState({ volatileMetadata: { [first.sessionId]: { ptyAlive: false } } });
    await renderDashboard();
    const status = row(first.id).querySelector(".cmux-dash-row-status")!;
    expect(status.textContent).toContain("途中で停止");
    const dormant = status.querySelector<HTMLElement>('[data-dashboard-status="dormant"]')!;
    expect(dormant.textContent).toBe("休止中");
    expect(dormant.title).toContain("会話は続きから再開できます");
  });

  it("keeps unopened shell and agent rows together when the backend sends unknown seats", async () => {
    const shell: PaneTab = { id: "list-shell", sessionId: "s-list-shell", agentId: "shell", type: "terminal" };
    mocks.hasTerminalBuffer = false;
    seedDashboard({ workspace: workspace([first, second, shell]), selectedTabId: first.id, seats: {
      [first.sessionId]: sampleSeat("unknown"),
      [second.sessionId]: sampleSeat("unknown"),
      [shell.sessionId]: sampleSeat("unknown"),
    } });
    usePaneMetadataStore.setState({ lastLogAt: { [first.sessionId]: NOW } });
    await renderDashboard();
    await toggle();
    expect(headings()).toEqual(["状態確認不能", "未起動"]);
    expect(rowButton(first.id).title).toContain("状態確認不能");
    for (const item of [second, shell]) {
      expect(rowButton(item.id).title).toContain("未起動");
      expect(row(item.id).closest(".cmux-dash-list-section")?.getAttribute("aria-label")).toBe("未起動");
    }
  });

  it("offers only two orders, returns by either button and reopens in project mode", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    ask(second);
    const close = vi.fn();
    await renderDashboard(close);
    expect([...container.querySelectorAll("[data-list-mode]")].map(b => b.textContent)).toEqual(["案件・役割", "作業状態"]);
    expect(mode("project").getAttribute("aria-pressed")).toBe("true");
    expect(order()).toEqual([first.id, second.id]);
    for (const back of ["activity", "project"] as const) {
      await toggle();
      expect(mode("activity").getAttribute("aria-pressed")).toBe("true");
      expect(headings()[0]).toBe("要回答");
      expect(order()).toEqual([second.id, first.id]);
      await toggle(back);
      expect(order()).toEqual([first.id, second.id]);
    }
    await toggle();
    await act(async () => { region().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(close).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    await renderDashboard();
    expect(mode("project").getAttribute("aria-pressed")).toBe("true");
  });

  it("leaves layout, undo, pins, drafts, active columns and observation requests unchanged", async () => {
    const ws = workspace([first, second, third], second.id);
    ws.panes[0].pinnedTabId = first.id;
    ws.columnWidths = [1];
    ws.rowHeightsPerCol = [[1]];
    seedDashboard({ workspace: ws, selectedTabId: second.id, chatColumnTabIds: [first.id, second.id], activeChatColumn: 1 });
    useDashboardViewStore.setState({ pinnedChatColumnTabIds: [first.id], query: "Workspace A" });
    useComposerStore.getState().setDraft(second.sessionId, "確認中の下書き");
    await renderDashboard();
    const actual = structuredClone(useWorkspaceListStore.getState().workspaces);
    const grouping = useGroupingRuntimeStore.getState();
    const active = useDashboardViewStore.getState();
    const reads = mocks.syncDashboardEvents.mock.calls.length;
    const column = container.querySelector('[data-dashboard-chat-column="list-second"]');
    const before = order();
    await toggle();
    await toggle();
    expect(order()).toEqual(before);
    expect(useWorkspaceListStore.getState().workspaces).toEqual(actual);
    expect(useGroupingRuntimeStore.getState()).toBe(grouping);
    expect(useDashboardViewStore.getState()).toBe(active);
    expect(mocks.syncDashboardEvents.mock.calls).toHaveLength(reads);
    expect(container.querySelector('[data-dashboard-chat-column="list-second"]')).toBe(column);
    expect(column?.querySelector("textarea")?.value).toBe("確認中の下書き");
  });

  it("matches a control run after the same manual reorder with and without the activity detour", async () => {
    async function scenario(detour: boolean) {
      const ws = workspace([first, second, third], second.id);
      ws.panes[0].pinnedTabId = first.id;
      ws.panes.push({ ...ws.panes[0], id: "pane-b", sessionId: "side-s", activeTabId: "side", pinnedTabId: undefined,
        tabs: [tab("side", "side-s", "Side")] });
      ws.splitColumns = [["pane-a"], ["pane-b"]];
      ws.columnWidths = [0.4, 0.6];
      ws.rowHeightsPerCol = [[1], [1]];
      seedDashboard({ workspace: ws, selectedTabId: second.id, chatColumnTabIds: [first.id, second.id], activeChatColumn: 1 });
      useDashboardViewStore.setState({ pinnedChatColumnTabIds: [first.id] });
      useComposerStore.getState().setDraft(second.sessionId, "原稿の続き");
      ask(third);
      await renderDashboard();
      if (detour) await toggle();
      await act(async () => { useWorkspaceLayoutStore.getState().reorderPaneTab(ws.id, "pane-a", third.id, 0); });
      if (detour) await toggle();
      const { selectedTabId, chatColumnTabIds, pinnedChatColumnTabIds, activeChatColumn } = useDashboardViewStore.getState();
      const result = structuredClone({ layout: useWorkspaceListStore.getState().workspaces, selectedTabId,
        chatColumnTabIds, pinnedChatColumnTabIds, activeChatColumn, rows: order(),
        draft: useComposerStore.getState().draftBySession[second.sessionId] });
      await act(async () => root.render(null));
      return result;
    }
    const control = await scenario(false);
    expect(control.rows).toEqual([first.id, third.id, second.id, "side"]);
    expect(control.draft).toBe("原稿の続き");
    expect(await scenario(true)).toEqual(control);
  });

  it("navigates past a launcher in both directions and focuses its search on click", async () => {
    const launcher: PaneTab = { id: "launch", sessionId: "s-launch", type: "launcher", agentId: "shell-starter" };
    const workspaces = [first, launcher, second].map(tab => {
      const place = workspace([tab]);
      const paneId = "pane-" + tab.id;
      return { ...place, id: "ws-" + tab.id, name: tab.label ?? "Launcher",
        panes: [{ ...place.panes[0], id: paneId }], splitColumns: [[paneId]] };
    });
    seedDashboard({ workspace: workspaces[0], selectedTabId: first.id });
    useWorkspaceListStore.setState({ workspaces });
    await renderDashboard();
    expect(order()).toEqual([first.id, launcher.id, second.id]);
    const clickRow = async (id: string) => {
      await act(async () => {
        const button = rowButton(id);
        button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        button.click();
      });
    };
    const search = () => container.querySelector<HTMLInputElement>("[data-dashboard-launcher] input");
    await clickRow(first.id);
    await press("ArrowDown");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(launcher.id);
    expect(search()).not.toBeNull();
    expect(document.activeElement).toBe(region());
    await press("ArrowDown");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    await act(async () => rowButton(second.id).focus());
    await press("ArrowUp");
    expect(document.activeElement).toBe(rowButton(launcher.id));
    await press("ArrowUp");
    expect(document.activeElement).toBe(rowButton(first.id));
    await clickRow(launcher.id);
    expect(document.activeElement).toBe(search());
  });

  it("moves keyboard focus through the updated activity rows without changing the selection on reorder", async () => {
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    ask(third);
    await renderDashboard();
    await toggle();
    expect(order()).toEqual([third.id, first.id, second.id]);
    await act(async () => rowButton(first.id).focus());
    await act(async () => ask(second));
    expect(order()).toEqual([second.id, first.id, third.id]);
    expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
    expect(document.activeElement).toBe(rowButton(first.id));
    await act(async () => { rowButton(first.id).dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })); });
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    expect(document.activeElement).toBe(rowButton(second.id));
    await act(async () => { rowButton(second.id).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(useDashboardViewStore.getState().selectedTabId).toBe(third.id);
    expect(document.activeElement).toBe(rowButton(third.id));
  });

  it("restores the top row by ID and offset after a manual insertion, or follows the newly selected seat", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    const scroll = container.querySelector<HTMLElement>(".cmux-dash-list-scroll")!;
    scroll.scrollTop = 90;
    const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.dashboardRow;
      const y = id ? order().indexOf(id) * 70 - scroll.scrollTop : 0;
      return { top: y, bottom: y + 70, left: 0, right: 100, width: 100, height: 70 } as DOMRect;
    });
    try {
      await toggle();
      expect(scroll.scrollTop).toBe(0);
      await act(async () => { useWorkspaceListStore.setState({ workspaces: [workspace([third, first, second])] }); });
      await toggle();
      expect(scroll.scrollTop).toBe(160);
      await toggle();
      await act(async () => row(third.id).click());
      await toggle();
      expect(row(third.id).dataset.dashboardActive).toBe("true");
      expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1)).toBe(row(third.id));
    } finally { geometry.mockRestore(); }
  });

  it.each(["pointer", "row drag"])("holds sections during %s while the answer mark updates", async gesture => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    await toggle();
    const previous = headings();
    const node = row(second.id);
    await act(async () => {
      if (gesture === "pointer") list().dispatchEvent(new Event("pointerover", { bubbles: true }));
      if (gesture === "row drag") {
        stubElementFromPoint(null);
        node.dispatchEvent(pointer("pointerdown", 77, 10, 10));
        window.dispatchEvent(pointer("pointermove", 77, 140, 10));
      }
    });
    await act(async () => ask(second));
    expect(row(second.id)).toBe(node);
    expect(node.dataset.dashboardState).toBe("needsHuman");
    expect(order()).toEqual([first.id, second.id]);
    expect(headings()).toEqual(previous);
    await act(async () => {
      if (gesture === "pointer") list().dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
      if (gesture === "row drag") window.dispatchEvent(pointer("pointercancel", 77, 140, 10));
      region().focus();
    });
    expect(headings()[0]).toBe("要回答");
    expect(order()).toEqual([second.id, first.id]);
  });

  it.each(["row", "search"])("moves the selected tab on pointer leave while keeping %s focus", async target => {
    seedDashboard({ workspace: workspace([first, second], second.id), selectedTabId: second.id });
    await renderDashboard();
    await toggle();
    const focused = () => target === "row" ? rowButton(second.id) : list().querySelector("input")!;
    await act(async () => {
      list().dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      focused().focus();
    });
    await act(async () => ask(second));
    expect(order()).toEqual([first.id, second.id]);
    expect(row(second.id).dataset.dashboardState).toBe("needsHuman");
    expect(list().querySelector("[data-attention-nav] span")?.textContent).toBe("1");
    await act(async () => { list().dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: region() })); });
    expect(headings()[0]).toBe("要回答");
    expect(order()).toEqual([second.id, first.id]);
    expect(row(second.id).dataset.dashboardActive).toBe("true");
    expect(document.activeElement).toBe(focused());
  });

  it("drops a closed tab, appends newcomers and uses exactly those rows for arrow navigation", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    await act(async () => { list().dispatchEvent(new Event("pointerover", { bubbles: true })); });
    await act(async () => { useWorkspaceListStore.setState({ workspaces: [workspace([third, first])] }); });
    expect(order()).toEqual([first.id, third.id]);
    expect(headings()).toEqual(["Workspace A", "追加"]);
    await act(async () => { region().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(useDashboardViewStore.getState().selectedTabId).toBe(third.id);
    await act(async () => { list().dispatchEvent(new MouseEvent("pointerout", { bubbles: true })); });
    expect(order()).toEqual([third.id, first.id]);
    expect(headings()).toEqual(["Workspace A"]);
  });

  it("keeps the full family for a filtered child and counts only unanswered children on the parent", async () => {
    const parent = { ...first, labelSource: "user" as const, label: "業務基盤｜親の席" };
    const child = { ...second, labelSource: "user" as const, label: "見直し担当", delegatedByTabId: first.id };
    seedDashboard({ workspace: workspace([third, parent, child]), selectedTabId: first.id });
    ask(second, third);
    await renderDashboard();
    expect(order()).toEqual([first.id, second.id, third.id]);
    expect(row(first.id).querySelector(".cmux-dash-child-answers")?.textContent).toBe("要回答 1");
    expect(row(second.id).dataset.listDepth).toBe("1");
    await act(async () => { list().querySelector("input")!.focus(); });
    await act(async () => useDashboardViewStore.getState().setQuery("見直し担当"));
    expect(order()).toEqual([second.id]);
    expect(headings()).toEqual(["業務基盤"]);
    expect(row(second.id).textContent).toContain("依頼元: 業務基盤｜親の席");
    await toggle();
    expect(headings()).toEqual(["要回答"]);
    expect(useDashboardViewStore.getState().query).toBe("見直し担当");
    await toggle();
    await act(async () => useDashboardViewStore.getState().setQuery(""));
    expect(order()).toEqual([first.id, second.id, third.id]);
  });

  it("limits indentation to three levels and names the deeper parent", async () => {
    const family = [1, 2, 3, 4, 5].map(n => ({ ...tab("t" + n, "deep" + n, "担当" + n),
      labelSource: "user" as const, delegatedByTabId: n > 1 ? "t" + (n - 1) : undefined }));
    seedDashboard({ workspace: workspace(family), selectedTabId: "t1" });
    await renderDashboard();
    expect(order().map(id => row(id!).dataset.listDepth)).toEqual(["0", "1", "2", "3", "3"]);
    expect(row("t5").textContent).toContain("依頼元: 担当4");
  });

  it("loads the registry once, defers late cwd regrouping during interaction and never rereads the log on output", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    const load = vi.spyOn(useLauncherDirsStore.getState(), "load");
    mocks.invoke.mockClear();
    const reads = () => mocks.invoke.mock.calls.filter(([name]) => name === "read_grouping_spawn_parents");
    try {
      await renderDashboard();
      expect(load).toHaveBeenCalledOnce();
      expect(reads()).toHaveLength(1);
      await act(async () => { rowButton(first.id).focus(); });
      await act(async () => {
        withRegistry();
        usePaneMetadataStore.getState().setMetadata(second.sessionId, { cwd: "D:/shirakaba/files" });
      });
      expect(headings()).toEqual(["Workspace A"]);
      expect(order()).toEqual([first.id, second.id]);
      await act(async () => { region().focus(); });
      expect(headings()).toEqual(["白樺", "Workspace A"]);
      expect(order()).toEqual([second.id, first.id]);
      await act(async () => { usePaneMetadataStore.setState({ lastLog: { [first.sessionId]: "working" } }); });
      await toggle();
      await toggle();
      expect(reads()).toHaveLength(1);
      expect(load).toHaveBeenCalledOnce();
    } finally { load.mockRestore(); }
  });

  it("discards a late parent response for the previous ID set and preserves all rows after a read failure", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    let finish!: (links: Record<string, string>) => void;
    const delayed = new Promise<Record<string, string>>(resolve => { finish = resolve; });
    const invoke = mocks.invoke.getMockImplementation()!;
    let count = 0;
    mocks.invoke.mockImplementation(async (name, args) => {
      if (name !== "read_grouping_spawn_parents") return invoke(name, args);
      if (++count === 1) return delayed;
      if (count === 2) return { [third.id]: second.id };
      throw new Error("missing log");
    });
    await renderDashboard();
    await act(async () => { useWorkspaceListStore.setState({ workspaces: [workspace([first, second, third])] }); });
    expect(order()).toEqual([second.id, third.id, first.id]);
    await act(async () => { finish({ [second.id]: first.id }); });
    expect(order()).toEqual([second.id, third.id, first.id]);
    expect(row(third.id).dataset.listDepth).toBe("1");
    await act(async () => { useWorkspaceListStore.setState({ workspaces: [workspace([first, third])] }); });
    expect(order()).toEqual([first.id, third.id]);
    expect(row(third.id).dataset.listDepth).toBe("0");
  });

  it.each(["project", "activity"] as const)("hands the launcher slot to the new tab in %s mode", async name => {
    const doc = { ...second, type: "browser" as const, htmlPath: "D:/doc.html" };
    const launcher: PaneTab = { id: "launch", sessionId: "s-launch", type: "launcher", agentId: "shell-starter", cwd: "D:/working" };
    seedDashboard({ workspace: workspace([first, doc, launcher], launcher.id), selectedTabId: launcher.id });
    await renderDashboard();
    if (name === "activity") await toggle();
    const original = order();
    const titles = headings();
    const before = row(launcher.id).closest("section")!.getAttribute("aria-label");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-dashboard-launcher] button[title="端末"]')!.click());
    const id = useDashboardViewStore.getState().selectedTabId!;
    expect(id).not.toBe(launcher.id);
    expect(headings()).toEqual(titles);
    expect(order()).toEqual(original.map(old => old === launcher.id ? id : old));
    expect(row(id).closest("section")!.getAttribute("aria-label")).toBe(before);
    expect(row(id).dataset.dashboardActive).toBe("true");
    await toggle();
    await toggle();
    expect(order()).toEqual(original.map(old => old === launcher.id ? id : old));
    expect(headings()).toEqual(titles);
    await act(async () => ask(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.find(t => t.id === id)!));
    if (name === "project") await toggle();
    expect(headings()[0]).toBe("要回答");
    expect(order()[0]).toBe(id);
  });

  it("keeps the launch position across a frozen removal, then applies a confirmed project", async () => {
    const doc = { ...second, type: "browser" as const, htmlPath: "D:/doc.html" };
    const launcher: PaneTab = { id: "launch", sessionId: "s-launch", type: "launcher", agentId: "shell-starter", cwd: "D:/working" };
    const other = { ...launcher, id: "other", sessionId: "s-other" };
    seedDashboard({ workspace: workspace([first, doc, launcher, other], launcher.id), selectedTabId: launcher.id });
    await renderDashboard();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-dashboard-launcher] button[title="端末"]')!.click());
    const id = useDashboardViewStore.getState().selectedTabId!;
    expect(order()).toEqual([first.id, doc.id, id, other.id]);
    const active = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.find(t => t.id === id)!;
    await act(async () => { rowButton(doc.id).focus(); });
    await act(async () => { useWorkspaceListStore.setState({ workspaces: [workspace([doc, other, active], id)] }); });
    expect(order()).toEqual([doc.id, id, other.id]);
    await act(async () => {
      withRegistry();
      usePaneMetadataStore.getState().setMetadata(active.sessionId, { cwd: "D:/shirakaba" });
    });
    expect(order()).toEqual([doc.id, id, other.id]);
    await act(async () => region().focus());
    expect(headings()).toEqual(["白樺", "Workspace A"]);
    expect(order()).toEqual([id, doc.id, other.id]);
  });

  it("highlights the selected seat in the unmoved map and jumps to the real tab by double click", async () => {
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    ask(second);
    const close = vi.fn();
    await renderDashboard(close);
    const chips = () => [...container.querySelectorAll<HTMLElement>("[data-minimap-tab]")].map(el => el.dataset.minimapTab);
    const original = chips();
    await toggle();
    expect(order()).toEqual([second.id, first.id]);
    await act(async () => row(second.id).click());
    expect(chips()).toEqual(original);
    expect(container.querySelector('[data-minimap-tab="list-second"]')?.classList.contains("is-selected")).toBe(true);
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].activeTabId).toBe(first.id);
    await act(async () => { row(second.id).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].activeTabId).toBe(second.id);
    expect(close).toHaveBeenCalledOnce();
  });

  it("shows no composer on a document and restores the conversation draft", async () => {
    const doc = { ...second, type: "browser" as const, htmlPath: "D:/doc.html" };
    seedDashboard({ workspace: workspace([doc, first], first.id), selectedTabId: first.id });
    useComposerStore.getState().setDraft(first.sessionId, "続きの原稿");
    await renderDashboard();
    expect(order()).toEqual([first.id, second.id]);
    await act(async () => row(doc.id).click());
    expect(row(doc.id).textContent).toContain("資料");
    expect(container.querySelector('[data-dashboard-chat-column="list-second"]')).not.toBeNull();
    expect(container.querySelector('[data-dashboard-chat-column="list-second"] .cmux-dashboard-composer')).toBeNull();
    await act(async () => row(first.id).click());
    expect(container.querySelector<HTMLTextAreaElement>('[data-dashboard-chat-column="list-first"] textarea')?.value).toBe("続きの原稿");
  });

  it("respects a peer window during both switches and routes to its owner", async () => {
    const navigate = vi.spyOn(ownerNavigation, "openSessionInWindow").mockResolvedValue(undefined);
    try {
      seedDashboard({ workspace: workspace([first]), selectedTabId: first.id });
      usePeerWindowTabsStore.getState().acceptIndex(peerIndex("mycmux-w2", true));
      await renderDashboard();
      const before = useWorkspaceListStore.getState();
      await toggle();
      await act(async () => row("peer-tab").click());
      await toggle();
      expect(order()).toEqual([first.id, "peer-tab"]);
      expect(row("peer-tab").dataset.dashboardActive).toBe("true");
      expect(container.querySelector('[data-minimap-tab="peer-tab"]')).toBeNull();
      await act(async () => { row("peer-tab").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
      expect(navigate).toHaveBeenCalledWith("mycmux-w2", "peer-session");
      expect(useWorkspaceListStore.getState()).toBe(before);
    } finally { navigate.mockRestore(); }
  });
});

describe("terminal activity timestamps", () => {
  const now = Date.parse("2026-12-22T11:16:59+09:00");
  afterEach(() => usePaneMetadataStore.setState({ volatileMetadata: {} }));
  async function open(kind: "shell" | "codex", at: number, live = false) {
    vi.setSystemTime(now);
    const item = { ...tab("new-tab", "new-pty", "New"), agentId: kind, agentKind: kind === "codex" ? kind : undefined };
    const sid = item.sessionId;
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id,
      seats: live ? { [sid]: sampleSeat("needs_answer") } : {},
      briefs: live ? [brief({ ptySessionId: sid, lastEventAt: at, lastSuccessfulReadAt: at, updatedAt: at })] : [] });
    usePaneMetadataStore.setState({ lastLogAt: { [sid]: at }, volatileMetadata: {
      [sid]: { ptyAlive: true, liveAgentKind: item.agentKind ?? null, backendLastOutputAt: at },
    } });
    useDashboardViewStore.setState({ minimapCollapsed: false });
    useStallStore.getState().replaceEntries({ [sid]: { sessionId: sid, reason: "silent", since: at } });
    await renderDashboard();
    const row = container.querySelector<HTMLElement>("[data-dashboard-row='new-tab']")!;
    const column = container.querySelector<HTMLElement>("[data-dashboard-chat-column='new-tab']")!;
    const heading = column.querySelector<HTMLElement>("[data-dashboard-breadcrumb]")!;
    const chip = container.querySelector<HTMLElement>("[data-minimap-tab='new-tab']")!;
    return { row, column, heading, chip };
  }

  it.each(["shell", "codex"] as const)("omits the missing stall time for a new %s but keeps its status", async kind => {
    const { row, column, heading } = await open(kind, 0);
    expect(column.querySelector(".cmux-dashboard-chat-header-stall")).not.toBeNull();
    expect(row.querySelector(".cmux-dash-row-elapsed")).toBeNull();
    expect(heading.title).not.toMatch(/\d+分/);
    expect(column.textContent).not.toContain("最後の動きから");
    expect(column.querySelector(".cmux-dashboard-chat-header-stall")?.textContent).toBe(dashboardStrings.stateNoUpdate);
  });

  it.each([0, -1])("omits missing live activity in the list and column (%i)", async at => {
    const { row, heading } = await open("codex", at, true);
    expect(row.querySelector(".cmux-dash-row-elapsed")).toBeNull();
    expect(heading.title).not.toContain("最後の動きから");
  });

  it("omits a missing minimap age from the chip, tooltip and accessible name", async () => {
    const { chip } = await open("codex", 0);
    expect(chip.querySelector(".cmux-minimap-age")).toBeNull();
    expect(chip.title).not.toContain("最終出力");
    expect(chip.getAttribute("aria-label")).not.toContain("最終出力");
  });

  it.each([0, 5])("keeps a known activity time even when the elapsed value is %i minutes", async minutes => {
    const { row, column, heading, chip } = await open("shell", now - minutes * 60_000);
    expect(row.querySelector(".cmux-dash-row-elapsed")?.textContent).toBe(dashboardStrings.elapsed(minutes));
    expect(heading.title).toContain(dashboardStrings.elapsed(minutes));
    expect(column.textContent).toContain(dashboardStrings.stallSince(minutes));
    expect(column.querySelector(".cmux-dashboard-telemetry-fallback, [data-dashboard-chat-empty=unavailable]")).toBeNull();
    expect(column.querySelector(".cmux-dashboard-chat-header-stall")?.textContent).toBe(dashboardStrings.stallNoOutput);
    expect(chip.querySelector(".cmux-minimap-age")?.textContent).toBe(minutes === 0 ? "0秒" : "5分");
  });
});

describe("dashboard before the first instruction", () => {
  const item = { ...tab("tab-new", "s-new", "New"), agentKind: "claude" as const, agentId: "claude" };
  const sid = item.sessionId;
  const started = NOW - 5 * 60_000;
  beforeEach(() => {
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id, seats: { [sid]: sampleSeat("idle") }, briefs: [brief({
      ptySessionId: sid, agentKind: "claude", task: null, activityText: null,
      pendingInputKind: null, pendingPrompt: null, pendingOptions: [], promptEventId: null, promptHash: null,
      operationalState: "running", telemetryHealth: "unavailable", telemetryDetail: "recordNotFound",
      eventSeq: 0, lastEventAt: null, lastSuccessfulReadAt: null, updatedAt: started,
    })] });
    usePaneMetadataStore.setState({ lastLogAt: { [sid]: started }, lastLog: { [sid]: "Welcome" },
      volatileMetadata: { [sid]: { ptyAlive: true, liveAgentKind: "claude", liveAgentStartedAt: started } } });
    useDashboardViewStore.setState({ minimapCollapsed: false });
    mocks.mappings.mockResolvedValue({ [sid]: { agent_kind: "claude", session_id: "agent-ask" } });
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "open_transcript_history") throw "recordMissing";
      return null;
    });
  });

  it.each(["❯ ", '❯ Try "explain this example"'])("does not flag a startup prompt or its footer as a draft: %s", async prompt => {
    const entry = classifyStallCandidate({ sessionId: sid, since: started, ptyDead: false, processActivity: "idle" },
      ["Welcome", "─────────", prompt, "─────────", "Example status line"]);
    useStallStore.getState().replaceEntries(entry ? { [sid]: entry } : {});
    await renderDashboard();
    expect(container.querySelector("[data-dashboard-row='tab-new']")?.getAttribute("data-dashboard-state")).toBe("idle");
    expect(container.querySelector("[data-minimap-tab='tab-new']")?.getAttribute("title")).toContain("待機");
    expect(container.querySelector(".cmux-dashboard-chat-header-stall")).toBeNull();
  });

  it.each(["silent", "no_output"] as const)("keeps an untouched session idle despite %s", async reason => {
    useStallStore.getState().replaceEntries({ [sid]: { sessionId: sid, reason, since: started } });
    await renderDashboard();
    const row = container.querySelector("[data-dashboard-row='tab-new']");
    expect(row?.getAttribute("data-dashboard-state")).toBe("idle");
    expect(row?.classList.contains("is-error")).toBe(false);
    expect(container.querySelector(".cmux-dashboard-chat-header-stall")).toBeNull();
    expect(container.textContent).not.toContain("出力なし");
    await act(async () => container.querySelector<HTMLButtonElement>("[data-attention-nav='true']")?.click());
    expect(mocks.attentionCards.mock.calls.at(-1)?.[0].sessions).toContainEqual(
      expect.objectContaining({ sessionId: sid, noUpdateMinutes: null }));
  });

  function expectMissingRecord() {
    const empty = container.querySelector('.cmux-dashboard-chat-empty[data-dashboard-chat-empty="unavailable"]');
    expect(empty?.getAttribute("role")).toBe("status");
    expect(empty?.querySelector("span")?.textContent).toBe("この会話の記録はまだ見つかりません");
    const reopen = empty?.querySelector("button");
    expect(reopen?.textContent).toBe("もう一度開く");
    expect(reopen?.disabled).toBe(false);
    expect(container.querySelector(".cmux-conversation-notice")).toBeNull();
  }

  it("keeps the column quiet until a terminal submission and still reports a missing record", async () => {
    await renderDashboard();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(container.querySelector('[data-dashboard-chat-empty="empty"]')?.textContent).toBe("");
    expect(container.querySelector("[data-dashboard-chat-empty] button")).toBeNull();
    expect(container.querySelector(".cmux-dashboard-telemetry-fallback")).toBeNull();
    expect(container.querySelector(".cmux-archive-boundary")).toBeNull();
    await act(async () => useRecentInputStore.getState().recordCommittedText(sid, "見本の指示"));
    expectMissingRecord();
    expect(container.querySelector(".cmux-archive-boundary")).toBeNull();
  });

  it("keeps a hook submission and the first instruction distinct from a new conversation", async () => {
    publishSeat(sid, sampleSeat("working", { turn_active: true, turn_started_at: NOW }));
    useSessionAttentionStore.setState({ statusSignalsBySession: {
      [sid]: { activity: "idle", health: "fresh", lastMonitorAt: NOW, lastOutputAt: started, lastEvidenceAt: NOW,
        hookTurnActiveAt: NOW, processStartedAt: started },
    } });
    await renderDashboard();
    expect(container.querySelector("[data-dashboard-row='tab-new']")?.getAttribute("data-dashboard-state")).toBe("running");
    expect(container.textContent).toContain("この会話の記録はまだ見つかりません");
    await act(async () => {
      useLiveBriefStore.getState().applyEvents(sid, [{
        eventId: "example", sourceRevision: 1, occurredAt: NOW, sourceByteStart: 0, sourceByteEnd: 1,
        kind: { type: "userMessage", text: "見本の依頼" },
      }], NOW);
      useSessionAttentionStore.setState({ statusSignalsBySession: {} });
    });
    expect(container.textContent).toContain("この会話の記録はまだ見つかりません");
  });

  it("preserves a dashboard submission before a record exists, even after the running indicator expires", async () => {
    useComposerStore.setState({ dashboardSentAtBySession: { [sid]: started } });
    useStallStore.getState().replaceEntries({ [sid]: { sessionId: sid, reason: "silent", since: started } });
    try {
      await renderDashboard();
      expect(container.querySelector("[data-dashboard-row='tab-new']")?.getAttribute("data-dashboard-state")).toBe("idle");
      expect(container.querySelector(".cmux-dashboard-chat-header-stall")).not.toBeNull();
      expectMissingRecord();
    } finally {
      await act(async () => useComposerStore.setState({ dashboardSentAtBySession: {} }));
    }
  });

  it.each([["queued_input", "idle"], ["pty_dead", "stopped"]] as const)("retains %s without history", async (reason, state) => {
    useStallStore.getState().replaceEntries({ [sid]: { sessionId: sid, reason, since: started, detail: "見本の下書き" } });
    await renderDashboard();
    if (state === "stopped") await act(async () => useSessionAttentionStore.setState({ seatBySession: { [sid]: sampleSeat("stopped") } }));
    expect(container.querySelector("[data-dashboard-row='tab-new']")?.getAttribute("data-dashboard-state")).toBe(state);
    expect(container.querySelector(".cmux-dashboard-chat-header-stall")).not.toBeNull();
  });
});

describe("main dashboard peer windows", () => {
  it("keeps the selected compact conversation visible when a preceding peer column arrives late", async () => {
    mocks.windowLabel = "mycmux-w1";
    setViewportWidth(640);
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      if (!this.hasAttribute("data-dashboard-chat-column")) return 0;
      const siblings = Array.from(this.parentElement!.querySelectorAll("[data-dashboard-chat-column]"));
      return siblings.indexOf(this) * 640;
    });
    const release = mountDetachedDashboardHost();
    try {
      seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "local",
        chatColumnTabIds: ["peer-tab", "local"], activeChatColumn: 1 });
      await renderDashboard();
      const columns = container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns")!;
      expect(columns.querySelectorAll("[data-dashboard-chat-column]")).toHaveLength(1);
      expect(columns.scrollLeft).toBe(0);
      await act(async () => usePeerWindowTabsStore.getState().acceptIndex(peerIndex("main")));
      expect(columns.querySelectorAll("[data-dashboard-chat-column]")).toHaveLength(2);
      expect(useDashboardViewStore.getState().selectedTabId).toBe("local");
      expect(columns.scrollLeft).toBe(640);
      await act(async () => root.render(null));
    } finally { release(); }
  });
  it.each(["main", "mycmux-w2"])("a detached dashboard badges, opens, answers and jumps to %s without closing", async owner => {
    mocks.windowLabel = "mycmux-w1";
    const navigate = vi.spyOn(ownerNavigation, "openSessionInWindow").mockResolvedValue(undefined);
    try {
      seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "peer-tab",
        chatColumnTabIds: ["peer-tab", DASHBOARD_INBOX_COLUMN_ID] });
      usePeerWindowTabsStore.getState().acceptIndex(peerIndex(owner));
      await renderDashboard();
      expect(container.querySelector("[data-dashboard-row='local'] .cmux-dashboard-peer-window")).toBeNull();
      expect(container.querySelector("[data-dashboard-row='peer-tab'] .cmux-dashboard-peer-window")?.getAttribute("aria-label")).toBe(dashboardStrings.peerWindow);
      expect(container.querySelector("[data-dashboard-chat-column='peer-tab'] .cmux-dashboard-peer-window")?.getAttribute("aria-label")).toBe(dashboardStrings.peerWindow);
      const before = useWorkspaceListStore.getState();
      await act(async () => container.querySelector("[data-dashboard-row='peer-tab']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      expect(navigate).toHaveBeenCalledWith(owner, "peer-session");
      expect(useWorkspaceListStore.getState()).toBe(before);
      expect(useDashboardViewStore.getState().open).toBe(true);
      const actions = mocks.attentionCards.mock.calls.at(-1)![0] as { openSession: (target: unknown) => Promise<unknown>; answerQuestion: (target: unknown) => Promise<unknown> };
      await act(async () => useDashboardViewStore.getState().setSelectedTabId("local"));
      await act(async () => actions.openSession({ type: "logical", logical_session_id: "peer-conversation" }));
      expect(useDashboardViewStore.getState().selectedTabId).toBe("peer-tab");
      await act(async () => useDashboardViewStore.getState().setSelectedTabId("local"));
      useComposerStore.getState().setCommandKind("peer-session", "plain");
      await act(async () => actions.answerQuestion({ type: "pty", pty_session_id: "peer-session" }));
      expect(useDashboardViewStore.getState().selectedTabId).toBe("peer-tab");
      expect(useComposerStore.getState().commandKindBySession["peer-session"]).toBe("answer-forward");
      expect(mocks.invoke.mock.calls.some(([command]) => command === "open_main_dashboard")).toBe(false);
    } finally { navigate.mockRestore(); }
  });
  it.each(["enter", "list", "column"])("jumps from %s using the indexed owner, preserving main selection and the dashboard", async entry => {
    const navigate = vi.spyOn(ownerNavigation, "openSessionInWindow").mockResolvedValue(undefined);
    try {
      seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "peer-tab" });
      usePeerWindowTabsStore.getState().acceptIndex(peerIndex("mycmux-w2", true));
      await renderDashboard();
      const before = useWorkspaceListStore.getState();
      if (entry === "enter") await act(async () => container.querySelector(".cmux-dashboard-view")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      else if (entry === "list") await act(async () => container.querySelector("[data-dashboard-row='peer-tab']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      else await act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-chat-column='peer-tab'] button[aria-label='別ウィンドウでこのタブを開く']`)!.click());
      expect(navigate).toHaveBeenCalledWith("mycmux-w2", "peer-session");
      expect(useWorkspaceListStore.getState()).toBe(before);
      expect(useDashboardViewStore.getState().open).toBe(true);
      expect(container.querySelector("[data-minimap-tab='peer-tab']")).toBeNull();
      expect(container.querySelector("[data-dashboard-row='peer-tab'] .cmux-dashboard-peer-window")?.getAttribute("aria-label")).toBe(dashboardStrings.peerWindow);
    } finally { navigate.mockRestore(); }
  });
  it("reports navigation failure and opens/answers peer attention cards through the shared card list", async () => {
    __resetToastStoreForTests();
    const navigate = vi.spyOn(ownerNavigation, "openSessionInWindow").mockRejectedValue(new Error("focus failed"));
    try {
      seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "peer-tab",
        chatColumnTabIds: ["peer-tab", DASHBOARD_INBOX_COLUMN_ID] });
      usePeerWindowTabsStore.getState().acceptIndex(peerIndex()); await renderDashboard();
      await act(async () => container.querySelector("[data-dashboard-row='peer-tab']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe(dashboardStrings.attentionActionFailed);
      const actions = mocks.attentionCards.mock.calls.at(-1)![0];
      await act(async () => useDashboardViewStore.getState().setSelectedTabId("local"));
      await act(async () => actions.openSession({ type: "logical", logical_session_id: "peer-conversation" }));
      expect(useDashboardViewStore.getState().selectedTabId).toBe("peer-tab");
      await act(async () => useDashboardViewStore.getState().setSelectedTabId("local"));
      useComposerStore.getState().setCommandKind("peer-session", "plain");
      await act(async () => actions.answerQuestion({ type: "pty", pty_session_id: "peer-session" }));
      expect(useDashboardViewStore.getState().selectedTabId).toBe("peer-tab");
      expect(useComposerStore.getState().commandKindBySession["peer-session"]).toBe("answer-forward");
    } finally { navigate.mockRestore(); __resetToastStoreForTests(); }
  });
  it("keeps peer columns, pins and special columns when reopening before an index arrives and after its read fails", async () => {
    seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "peer-tab",
      chatColumnTabIds: ["peer-tab", DASHBOARD_INBOX_COLUMN_ID, "__mycmux_preview__"] });
    useDashboardViewStore.setState({ pinnedChatColumnTabIds: ["peer-tab"] });
    localStorage.setItem("mycmux:dashboard-chat-column-pins", '["peer-tab"]');
    await renderDashboard();
    const columns = useDashboardViewStore.getState().chatColumnTabIds;
    const pins = useDashboardViewStore.getState().pinnedChatColumnTabIds;
    expect(columns).toEqual(["peer-tab", DASHBOARD_INBOX_COLUMN_ID, "__mycmux_preview__"]);
    expect(pins).toEqual(["peer-tab"]);
    await act(async () => { useDashboardViewStore.getState().close(); root.render(null); });
    let fail!: (error: Error) => void;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "get_window_tab_index"
      ? new Promise((_resolve, reject) => { fail = reject; }) : original(command, args));
    await act(async () => useDashboardViewStore.getState().openView());
    await renderDashboard();
    expect(usePeerWindowTabsStore.getState().index).toEqual([]);
    expect(usePeerWindowTabsStore.getState().reading).toBe(true);
    expect(useDashboardViewStore.getState().chatColumnTabIds).toBe(columns);
    expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toBe(pins);
    expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["peer-tab"]');
    const completed = usePeerWindowTabsStore.getState().completedReads;
    await act(async () => fail(new Error("offline")));
    expect(usePeerWindowTabsStore.getState().completedReads).toBe(completed + 1);
    expect(useDashboardViewStore.getState().chatColumnTabIds).toBe(columns);
    expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toBe(pins);
    expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["peer-tab"]');
  });
  it("keeps returning-main cards unbadged and leaves their jump inactive", async () => {
    const navigate = vi.spyOn(ownerNavigation, "openSessionInWindow").mockResolvedValue(undefined);
    try {
      seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "peer-tab" });
      usePeerWindowTabsStore.getState().acceptIndex(peerIndex("main", true)); await renderDashboard();
      expect(container.querySelector(".cmux-dashboard-peer-window")).toBeNull();
      const before = useWorkspaceListStore.getState();
      await act(async () => container.querySelector("[data-dashboard-row='peer-tab']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      expect(navigate).not.toHaveBeenCalled(); expect(useWorkspaceListStore.getState()).toBe(before);
    } finally { navigate.mockRestore(); }
  });
  it("renders the peer Web restriction without loading, refresh or a Web read", async () => {
    seedDashboard({ workspace: workspace([tab("local", "local-session", "Local")]), selectedTabId: "peer-tab" });
    const index = peerIndex(); Object.assign(index[0].workspaces[0].panes[0].tabs[0], { type: "web", preset_id: "chatgpt" });
    usePeerWindowTabsStore.getState().acceptIndex(index); await renderDashboard();
    const column = container.querySelector("[data-dashboard-chat-column='peer-tab']")!;
    expect(dashboardText(column)).toContain("別ウィンドウのダッシュボードからは読めません");
    expect(dashboardText(column)).not.toContain(dashboardStrings.webTranscriptLoading);
    expect(column.querySelector("[data-dashboard-web-transcript-refresh]")).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "webpane_read")).toEqual([]);
  });
});

it("INTEG-4 subscribes to a delegated seat's retained dormant completion", async () => {
  const parent = tab("parent", "parent-session", "Parent");
  const child = { ...tab("worker", "worker-session", "Worker"), delegatedByTabId: parent.id,
    delegatedByAgentSessionId: "parent-conversation", delegatedAt: NOW - 1000 };
  const attention = { ...doneAttention(child.sessionId), sessionEpoch: 7 };
  seedDashboard({ workspace: workspace([parent, child]), selectedTabId: parent.id, chatColumnTabIds: [],
    attention: { [child.sessionId]: attention } });
  usePaneMetadataStore.setState({ volatileMetadata: {
    [parent.sessionId]: { ptyAlive: false, liveAgentKind: null, liveAgentObservationKnown: true, liveAgentObservedAt: NOW },
    [child.sessionId]: { ptyAlive: false },
  } });
  await renderDashboard();
  await act(async () => useSessionAttentionStore.setState({ seatBySession: { [child.sessionId]: sampleSeat("stopped") } }));
  const row = () => container.querySelector<HTMLElement>(`[data-dashboard-row="${child.id}"]`)!;
  expect(row().dataset.dashboardState).toBe("stopped");
  await act(async () => {
    expect(useSessionAttentionStore.getState().preserveDormantCompletion(child.sessionId, [child.id], {
      ptySessionId: child.sessionId, agentKind: "codex", agentSessionId: "11111111-1111-4111-8111-111111111111",
      ptyGeneration: 7, savedAt: NOW, bytes: 256,
    }, attention.attentionId)).toBe(true);
    publishSeat(child.sessionId, sampleSeat("ended", { child: true, dormant: true, unread: true }));
  });
  expect(row().querySelector('[data-dashboard-status="dormant"]')?.getAttribute("aria-label")).toBe("休止");
});

describe("clampDashboardChatDropIndicatorOffset", () => {
  it("keeps a three-pixel indicator fully inside the root at either edge", () => {
    expect(clampDashboardChatDropIndicatorOffset(0, 100)).toBe(1.5);
    expect(clampDashboardChatDropIndicatorOffset(50, 100)).toBe(50);
    expect(clampDashboardChatDropIndicatorOffset(100, 100)).toBe(98.5);
    expect(clampDashboardChatDropIndicatorOffset(0, 0)).toBe(0);
  });
});

describe("DashboardView page layout contract", () => {
  it("keeps the workspace hidden and covers every area below the title bar", () => {
    const workspaceView = readFileSync("src/components/workspace/WorkspaceView.tsx", "utf8");
    const dashboardCss = readFileSync("src/components/dashboard/DashboardView.css", "utf8");
    const dashboardView = readFileSync("src/components/dashboard/DashboardView.tsx", "utf8");
    const appShell = readFileSync("src/components/layout/AppShell.tsx", "utf8");

    expect(workspaceView).toContain('visibility: isActive ? "inherit" : "hidden",');
    expect(workspaceView).toContain('pointerEvents: isActive ? "inherit" : "none",');
    expect(dashboardCss).toContain("position: fixed;");
    expect(dashboardCss).toContain("top: 36px;");
    expect(dashboardCss).toContain("right: 0;");
    expect(dashboardCss).toContain("bottom: 0;");
    expect(dashboardCss).toContain("left: 0;");
    expect(dashboardCss).toContain("z-index: 200;");
    expect(appShell).toContain("<GroupingStatusBar />");
    expect(dashboardView).not.toContain("<GroupingStatusBar />");
  });
  it("stacks the pinned question overlay above dashboard children below outer modals", async () => {
    const saved = tab("saved-overlay", "s-saved-overlay", "Saved");
    const question = tab("overlay-question", "s-overlay-question", "Question");
    seedDashboard({ workspace: workspace([saved, question]), selectedTabId: saved.id,
      seats: { [question.sessionId]: sampleSeat("needs_answer") },
      briefs: [brief({ ptySessionId: question.sessionId, agentSessionId: "exact-s-overlay-question" })] });
    useDashboardViewStore.setState({ pinnedChatColumnTabIds: [saved.id], yourTurnTabId: question.id });
    const styles = document.createElement("style");
    styles.textContent = readFileSync("src/components/dashboard/DashboardView.css", "utf8")
      + "\n" + readFileSync("src/components/dashboard/MinimapPanel.css", "utf8");
    document.head.appendChild(styles);
    try {
      await renderDashboard();
      const dashboard = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
      const overlay = dashboard.querySelector<HTMLElement>(".cmux-your-turn-overlay")!;
      expect(overlay.parentElement).toBe(dashboard);
      expect(overlay.querySelector(".cmux-dashboard-composer-input")).not.toBeNull();
      expect(overlay.querySelector("[data-dashboard-question]")).not.toBeNull();
      expect(dashboard.querySelector(".cmux-dashboard-chat-column.is-active")).not.toBeNull();
      expect(dashboard.querySelector(".cmux-minimap-chip")).not.toBeNull();
      const childLayers = Array.from(styles.sheet!.cssRules)
        .filter((rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE)
        .filter(rule => ![".cmux-your-turn-overlay", ".cmux-dashboard-view"].includes(rule.selectorText))
        .map(rule => Number(rule.style.getPropertyValue("z-index"))).filter(Number.isFinite);
      expect(Number(getComputedStyle(overlay).zIndex)).toBeGreaterThan(Math.max(...childLayers));
      expect(getComputedStyle(dashboard).position).toBe("fixed");
      const modalLayer = Number(readFileSync("src/global.css", "utf8").match(/--cmux-overlay-z:\s*(\d+)/)![1]);
      expect(Number(getComputedStyle(dashboard).zIndex)).toBeLessThan(modalLayer);
      expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([saved.id]);
    } finally { styles.remove(); }
  });

});

describe("DashboardView active AI target", () => {
  it("observes the open active chat column", async () => {
    const item = tab("tab-active-ai", "s-active-ai", "Active AI target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();
    expect(mocks.observeActiveSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: item.sessionId }));
  });
});

describe("DashboardView split3 selection", () => {
  it("keeps an accessible destination and an independent field under each chat", async () => {
    const first = tab("tab-target-first", "s-target-first", "First target");
    const second = tab("tab-target-second", "s-target-second", "Second target");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    const input = (id: string) => container.querySelector<HTMLTextAreaElement>(`[data-dashboard-chat-column="${id}"] .cmux-dashboard-composer textarea`)!;
    expect(container.querySelector(".cmux-dashboard-composer-destination")).toBeNull();
    expect(container.querySelector(".cmux-dashboard-composer-target")).toBeNull();
    expect(input(first.id).getAttribute("aria-description")).toBe("送信先：First target");
    await act(async () => useDashboardViewStore.setState({ chatColumnTabIds: [first.id, second.id], activeChatColumn: 1 }));
    expect(container.querySelectorAll(".cmux-dashboard-composer")).toHaveLength(2);
    expect(container.querySelector(".cmux-dashboard-composer-destination")).toBeNull();
    expect(input(second.id).getAttribute("aria-description")).toBe("送信先：Second target");
    expect(container.querySelector(".cmux-dashboard-composer-target")).toBeNull();
    await act(async () => input(first.id).focus());
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(0);
    expect(input(first.id).getAttribute("aria-description")).toBe("送信先：First target");
    expect(input(second.id).getAttribute("aria-description")).toBe("送信先：Second target");
  });

  it("tells the backend about the per-card done mark and shows what comes back", async () => {
    const target = tab("tab-manual-done", "s-manual-done", "Manual done target");
    const attention = inputAttention(target.sessionId, 1);
    seedDashboard({
      workspace: workspace([target]),
      selectedTabId: target.id,
      seats: { [target.sessionId]: sampleSeat("needs_answer") },
      attention: { [target.sessionId]: attention },
    });
    await renderDashboard();

    const markButton = container.querySelector<HTMLButtonElement>(`[data-dashboard-manual-done-toggle='${target.id}']`);
    expect(markButton?.getAttribute("aria-label")).toBe(dashboardStrings.markDoneButton);
    await act(async () => markButton?.click());

    expect(useSessionAttentionStore.getState().doneMarkByTab.get(target.id)).toBe(NOW);
    expect(useSessionAttentionStore.getState().seenAttentionByTab.get(target.id)).toBe(attention.attentionId);
    expect(mocks.invoke).toHaveBeenCalledWith("seat_set_done", { sessionId: target.sessionId, at: NOW, brought: false, tabId: target.id });
    await act(async () => useSessionAttentionStore.setState({ seatBySession: { [target.sessionId]: sampleSeat("ended", { done_marked: true }) } }));
    expect(container.querySelector(`[data-dashboard-chat-column='${target.id}'] .cmux-dashboard-chat-header`)?.textContent).toContain("完了");
    expect(container.querySelector<HTMLButtonElement>(`[data-dashboard-manual-done-toggle='${target.id}']`)?.getAttribute("aria-label"))
      .toBe(dashboardStrings.unmarkDoneButton);

    await act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-manual-done-toggle='${target.id}']`)?.click());
    expect(useSessionAttentionStore.getState().doneMarkByTab.has(target.id)).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith("seat_set_done", { sessionId: target.sessionId, at: null, brought: false, tabId: target.id });
  });

  it("keeps j/k navigation in the frozen rendered project order when attention changes", async () => {
    const cardA = tab("tab-a", "s-a", "A");
    const cardB = tab("tab-b", "s-b", "B");
    const cardC = tab("tab-c", "s-c", "C");
    seedDashboard({
      workspace: workspace([cardA, cardB, cardC], cardB.id),
      selectedTabId: cardB.id,
    });
    await renderDashboard();

    const list = container.querySelector<HTMLElement>("[aria-label='セッション一覧']");
    expect(list).not.toBeNull();
    await act(async () => {
      list?.dispatchEvent(new Event("pointerover", { bubbles: true }));
    });
    await act(async () => {
      useSessionAttentionStore.setState({
        seatBySession: { [cardB.sessionId]: sampleSeat("needs_answer") },
        attentionBySession: { [cardB.sessionId]: inputAttention(cardB.sessionId, 2) },
        statusSignalsBySession: { [cardB.sessionId]: { activity: "idle", health: "fresh", lastMonitorAt: NOW,
          lastEvidenceAt: NOW, lastOutputAt: NOW, processStartedAt: NOW - 1000 } },
      });
    });
    await act(async () => {
      useSessionAttentionStore.setState({
        seatBySession: { [cardA.sessionId]: sampleSeat("needs_answer"), [cardB.sessionId]: sampleSeat("needs_answer") },
        attentionBySession: {
          [cardB.sessionId]: inputAttention(cardB.sessionId, 2),
          [cardA.sessionId]: inputAttention(cardA.sessionId, 1),
        },
        statusSignalsBySession: Object.fromEntries([cardA, cardB].map((card) => [card.sessionId,
          { activity: "idle", health: "fresh", lastMonitorAt: NOW, lastEvidenceAt: NOW, lastOutputAt: NOW, processStartedAt: NOW - 1000 }])),
      });
    });

    const renderedOrder = Array.from(container.querySelectorAll<HTMLElement>("[data-dashboard-row]"))
      .map((row) => row.dataset.dashboardRow);
    expect(renderedOrder).toEqual([cardA.id, cardB.id, cardC.id]);
    expect(container.querySelector(".cmux-dash-list-section")?.getAttribute("aria-label")).toBe("Workspace A");
    expect(container.querySelector("[data-dashboard-row='tab-b']")?.getAttribute("data-dashboard-state")).toBe("needsHuman");
    const region = container.querySelector<HTMLElement>("[role='region']");
    await act(async () => region?.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(cardC.id);
    await act(async () => region?.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(cardA.id);
    await act(async () => region?.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(cardC.id);
    await act(async () => region?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
    expect([cardA.id, cardB.id]).toContain(useDashboardViewStore.getState().selectedTabId);
  });

  it("keeps a completed card authoritative for click and j/k center navigation", async () => {
    const active = tab("tab-active", "s-active", "Active");
    const done = tab("tab-done", "s-done", "Done");
    seedDashboard({
      workspace: workspace([active, done], active.id),
      selectedTabId: active.id,
      seats: { [done.sessionId]: sampleSeat("ended", { review: true }) },
      attention: { [done.sessionId]: doneAttention(done.sessionId) },
    });
    await renderDashboard();

    expect(centerBreadcrumb(container)).toBe("Workspace A › タブ1-1");
    const doneRow = container.querySelector<HTMLElement>(`[data-dashboard-row="${done.id}"]`);
    expect(doneRow).not.toBeNull();

    await act(async () => doneRow?.click());
    expect(useDashboardViewStore.getState().selectedTabId).toBe(done.id);
    expect(centerBreadcrumb(container)).toBe("Workspace A › タブ1-2");

    const region = container.querySelector<HTMLElement>("[role='region']");
    expect(region).not.toBeNull();
    await act(async () => region?.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(active.id);
    expect(centerBreadcrumb(container)).toBe("Workspace A › タブ1-1");

    await act(async () => region?.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(done.id);
    expect(centerBreadcrumb(container)).toBe("Workspace A › タブ1-2");
  });

  it("keeps the split3 center as the only question anchor", async () => {
    const asking = tab("tab-ask", "s-ask", "Asking");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id,
      seats: { [asking.sessionId]: sampleSeat("needs_answer") }, briefs: [brief()] });
    await renderDashboard();

    const anchors = container.querySelectorAll("#dashboard-question-s-ask");
    expect(anchors).toHaveLength(1);
    expect(anchors[0].closest("[data-dashboard-center='true']")).not.toBeNull();
  });

  it("switches a single conversation without closing it on a second click and preserves its draft", async () => {
    const first = tab("talk-a", "session-a", "First");
    const second = tab("talk-b", "session-b", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    useDashboardViewStore.setState({ minimapCollapsed: true });
    useComposerStore.getState().setDraft(first.sessionId, "続き");
    await renderDashboard();
    const select = (id: string) => act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-row="${id}"]`)!.click());
    await select(second.id);
    await select(second.id);
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([second.id]);
    await select(first.id);
    expect(container.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer textarea")?.value).toBe("続き");
    await act(async () => useDashboardViewStore.getState().toggleChatColumnPin(first.id));
    await select(second.id);
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id,second.id]);
  });

  it("selects the same tab from the minimap and the left session list", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();

    const chip = container.querySelector<HTMLElement>(`[data-minimap-tab="${second.id}"]`);
    expect(chip).not.toBeNull();
    await act(async () => chip?.click());
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    const selectedRow = container.querySelector<HTMLElement>(`[data-dashboard-row="${second.id}"]`);
    expect(selectedRow?.style.boxShadow).toContain("var(--cmux-accent)");
    expect(centerBreadcrumb(container)).toBe("Workspace A › タブ1-2");
    expect(chip?.classList.contains("is-selected")).toBe(true);
  });

  it("keeps the minimap group when Ctrl-click closes the primary chat column", async () => {
    const tabs = ["a", "b", "c"].map(id => tab(id, `session-${id}`, id));
    seedDashboard({ workspace: workspace(tabs), selectedTabId: "a" });
    await renderDashboard();
    for (const id of ["b", "c", "c"]) {
      const chip = container.querySelector<HTMLElement>(`[data-minimap-tab='${id}']`)!;
      await act(async () => chip.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
    }
    expect(useDashboardViewStore.getState().selectedTabId).toBe("b");
    expect([...container.querySelectorAll<HTMLElement>("[data-minimap-tab][aria-pressed='true']")]
      .map(chip => chip.dataset.minimapTab)).toEqual(["a", "b"]);
  });

  it("expands the selected tab's workspace after a left-list selection", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    const wsA = workspace([first]);
    const wsB: Workspace = { ...workspace([second]), id: "ws-b", name: "Workspace B", panes: [{ ...workspace([second]).panes[0], id: "pane-b" }], splitColumns: [["pane-b"]] };
    seedDashboard({ workspace: wsA, selectedTabId: first.id });
    useWorkspaceListStore.setState({ workspaces: [wsA, wsB], activeWorkspaceId: wsA.id });
    usePaneMetadataStore.setState({ metadata: {}, lastLog: {}, lastLogAt: { [first.sessionId]: NOW, [second.sessionId]: NOW } });
    await renderDashboard();

    const secondRow = container.querySelector<HTMLElement>(`[data-dashboard-row="${second.id}"]`);
    await act(async () => secondRow?.click());
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    expect(secondRow?.style.boxShadow).toContain("var(--cmux-accent)");
    expect(centerBreadcrumb(container)).toBe("Workspace B › タブ1-1");
    const secondWorkspace = container.querySelector<HTMLElement>("[data-minimap-workspace='ws-b']")!;
    expect(secondWorkspace.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    expect(secondWorkspace.querySelector(`[data-minimap-tab='${second.id}']`)?.classList.contains("is-selected")).toBe(true);
  });

  it("keeps the terminal/chat toggle out of the central pane and shows the telemetry fallback", async () => {
    const unavailable = tab("tab-unavailable", "s-unavailable", "Unavailable");
    seedDashboard({
      workspace: workspace([unavailable]),
      selectedTabId: unavailable.id,
      seats: { [unavailable.sessionId]: sampleSeat("unknown") },
      briefs: [brief({ ptySessionId: unavailable.sessionId, telemetryHealth: "unavailable" })],
      attention: { [unavailable.sessionId]: inputAttention(unavailable.sessionId, 1) },
    });
    useRecentInputStore.setState({ recentBySession: { [unavailable.sessionId]: { text: "Check the log", at: NOW } } });
    usePaneMetadataStore.setState({ metadata: {}, lastLog: { [unavailable.sessionId]: "last terminal output" }, lastLogAt: { [unavailable.sessionId]: NOW } });
    await renderDashboard();

    const fallback = container.querySelector<HTMLElement>("[aria-label='端末で確認できた情報']");
    expect(dashboardText(fallback)).not.toContain("履歴を読み取れません");
    expect(dashboardText(fallback)).toContain("Check the log");
    expect(dashboardText(fallback)).toContain("last terminal output");
    expect(fallback?.closest("[data-dashboard-center='true']")).not.toBeNull();
    expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "端末" || button.textContent === "チャット")).toBe(false);
  });

  it("skips question polling for a stopped column and resumes it when the terminal comes back", async () => {
    const item = { ...tab("tab-asleep", "s-asleep", "Asleep"), agentKind: "claude" as const, agentId: "claude" };
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id,
      seats: { [item.sessionId]: sampleSeat("stopped") } });
    const terminal = await import("../../src/components/terminal/XTermWrapper");
    const questions = await import("../../src/stores/askQuestionStore");
    const mounted = vi.spyOn(terminal, "hasMountedTerminal").mockReturnValue(false);
    const read = vi.spyOn(questions, "refreshAskQuestionFromTail").mockResolvedValue(undefined);
    try {
      await renderDashboard();
      await act(async () => vi.advanceTimersByTimeAsync(6_000));
      expect(read).not.toHaveBeenCalled();
      await act(async () => useSessionAttentionStore.setState({
        seatBySession: { [item.sessionId]: sampleSeat("needs_answer") },
      }));
      expect(read).toHaveBeenCalledWith(item.sessionId);
    } finally {
      read.mockRestore();
      mounted.mockRestore();
    }
  });

  it("keeps a first terminal warning quiet when an instruction arrives before the archive", async () => {
    const item = { ...tab("tab-starting", "s-starting", "Starting"), agentKind: "claude" as const, agentId: "claude" };
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id,
      seats: { [item.sessionId]: sampleSeat("idle") },
      briefs: [brief({ ptySessionId: item.sessionId, agentKind: "claude", telemetryHealth: "unlinked", pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running" })] });
    usePaneMetadataStore.setState({ volatileMetadata: { [item.sessionId]: { ptyAlive: true, liveAgentKind: "claude", liveAgentStartedAt: NOW } } });
    useAskQuestionStore.getState().clearScreen(item.sessionId, "read_failure");
    mocks.invoke.mockImplementation(async (command: string) => { if (command === "open_transcript_history") throw "recordMissing"; return null; });
    await renderDashboard();
    await act(async () => useLiveBriefStore.getState().applyEvents(item.sessionId, [{
      eventId: "first-instruction", sourceRevision: 1, occurredAt: NOW, sourceByteStart: 0, sourceByteEnd: 1,
      kind: { type: "userMessage", text: "見本の指示です" },
    }], NOW));
    expect(container.querySelector("[data-dashboard-chat-empty=loading]")).not.toBeNull();
    expect(container.querySelector("[aria-label=\"回答の送信が止まった理由\"]")).toBeNull();
    expect(useAskQuestionStore.getState().bySession[item.sessionId].stopReason).toBe("read_failure");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(container.querySelector("[data-dashboard-chat-empty=unavailable]")).not.toBeNull();
    expect(container.querySelector("[aria-label=\"回答の送信が止まった理由\"]")).toBeNull();
    expect(container.textContent).not.toContain("端末の準備を確認できません");
    expect(useAskQuestionStore.getState().bySession[item.sessionId].stopReason).toBe("read_failure");
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("shows a known prompt without enabling answer controls after a first read failure", async () => {
    const item = { ...tab("tab-pending", "s-pending", "Pending"), agentKind: "claude" as const, agentId: "claude" };
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id,
      seats: { [item.sessionId]: sampleSeat("needs_answer") },
      briefs: [brief({ ptySessionId: item.sessionId, agentKind: "claude", pendingPrompt: "続けますか？", pendingInputKind: "choice" })] });
    useAskQuestionStore.getState().clearScreen(item.sessionId, "read_failure");
    await renderDashboard();
    await act(async () => vi.advanceTimersByTimeAsync(1_600));
    const asked = container.querySelector(".cmux-conversation-ask")!;
    expect(asked.textContent).toBe("続けますか？端末で答える");
    expect(asked.childElementCount).toBe(1);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  describe("reading the reply in a column", () => {
    const sid = "s-read";
    const opened = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "seat_opened");
    const pass = () => act(async () => vi.advanceTimersByTimeAsync(1_250));

    async function showColumn(agentKind: "grok" | "codex") {
      const item = { ...tab("tab-read", sid, "Reply"), agentId: agentKind, agentKind };
      seedDashboard({
        workspace: workspace([item]), selectedTabId: item.id, attention: { [sid]: doneAttention(sid) },
        briefs: [brief({ ptySessionId: sid, agentKind, pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running" })],
      });
      useSessionAttentionStore.setState({ seatBySession: { [sid]: sampleSeat("ended", { unread: true, turn_ended_at: NOW }) } });
      localStorage.setItem("mycmux:front-window", "main");
      localStorage.setItem("mycmux:last-input-at", String(NOW));
      await renderDashboard();
      return container.querySelector("[data-dashboard-chat-column='tab-read']")!;
    }

    it.each([["grok", "agent-wheel"], ["codex", "legacy"]] as const)(
      "keeps the empty %s column unread until a reply appears (%s)", async (kind, mode) => {
        useSettingsStore.setState({ conversationHistoryMode: mode });
        const column = await showColumn(kind);
        expect(column.querySelector("[data-dashboard-chat-empty=empty]")).not.toBeNull();
        await pass();
        expect(opened()).toHaveLength(0);
        await act(async () => useLiveBriefStore.getState().applyEvents(sid, [{
          eventId: "reply", sourceRevision: 1, occurredAt: NOW, sourceByteStart: 0, sourceByteEnd: 80,
          kind: { type: "agentMessage", text: "The reply is here" },
        }], NOW));
        expect(column.querySelector("[data-dashboard-event='reply']")?.textContent).toContain("The reply is here");
        await pass();
        expect(opened()).toEqual([["seat_opened", {
          sessionIds: [sid], replies: [{ turn_ended_at: NOW, attention_id: doneAttention(sid).attentionId }],
        }]]);
      },
    );

    it("also identifies the reply when marking notifications read from the list", async () => {
      await showColumn("grok");
      const button = container.querySelector<HTMLButtonElement>(`[aria-label="${dashboardStrings.clearDoneButton(1)}"]`)!;
      await act(async () => button.click());
      expect(opened()).toEqual([["seat_opened", {
        sessionIds: [sid], replies: [{ turn_ended_at: NOW, attention_id: doneAttention(sid).attentionId }],
      }]]);
    });

    it("keeps a column unread while the archive loads and when the read fails", async () => {
      let fail!: () => void;
      mocks.invoke.mockImplementation(async (cmd: string) => cmd === "open_transcript_history"
        ? new Promise((_, reject) => { fail = () => reject("permissionDenied"); }) : null);
      const column = await showColumn("codex");
      expect(column.querySelector("[data-dashboard-chat-empty=loading]")).not.toBeNull();
      await pass();
      expect(opened()).toHaveLength(0);
      await act(async () => fail());
      expect(column.querySelector("[data-dashboard-chat-empty=unavailable]")).not.toBeNull();
      await pass();
      expect(opened()).toHaveLength(0);
    });
  });

  it.each(["agent-wheel","legacy"] as const)("tells a transcript it could not read apart from one that is genuinely empty (%s)", async mode => {
    useSettingsStore.setState({conversationHistoryMode:mode});
    const unreadable = tab("tab-unreadable", "s-unreadable", "Unreadable");
    seedDashboard({
      workspace: workspace([unreadable]),
      selectedTabId: unreadable.id,
      seats: { [unreadable.sessionId]: sampleSeat("unknown") },
      briefs: [brief({ ptySessionId: unreadable.sessionId, telemetryHealth: "unavailable", pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running" })],
    });
    await renderDashboard();

    const empty = container.querySelector<HTMLElement>(".cmux-dashboard-chat-empty")!;
    expect(empty.dataset.dashboardChatEmpty).toBe("unavailable");
    expect(empty.textContent).toContain(mode === "agent-wheel" ? "この会話の記録を読み取れません" : "会話の記録を読み込めていません");
    if (mode === "legacy") expect(dashboardText(empty)).toContain("履歴を読み取れません");
    expect(empty.textContent).not.toContain("まだ会話の記録がありません");

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const live = tab("tab-live", "s-live", "Live");
    seedDashboard({
      workspace: workspace([live]),
      selectedTabId: live.id,
      seats: { [live.sessionId]: sampleSeat("idle") },
      briefs: [brief({ ptySessionId: live.sessionId, telemetryHealth: "live", pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running" })],
    });
    await renderDashboard();

    const liveEmpty = container.querySelector<HTMLElement>(".cmux-dashboard-chat-empty")!;
    expect(liveEmpty.dataset.dashboardChatEmpty).toBe("empty");
    expect(liveEmpty.textContent).toBe("");
  });


  it.each(["agent-wheel","legacy"] as const)("uses empty detail for the column and active question state instead of reviving a shallow question (%s)", async mode => {
    useSettingsStore.setState({conversationHistoryMode:mode});
    const item = tab("tab-empty", "s-empty", "Empty detail");
    seedDashboard({
      workspace: workspace([item]), selectedTabId: item.id,
      seats: { [item.sessionId]: sampleSeat("needs_answer") },
      briefs: [brief({ ptySessionId: item.sessionId, pendingPrompt: null, pendingInputKind: null, pendingOptions: [], promptEventId: null, promptHash: null })],
    });
    const staleQuestion = {
      eventId: "stale", sourceRevision: 1, occurredAt: NOW, sourceByteStart: 0, sourceByteEnd: 1,
      kind: { type: "question" as const, prompt_event_id: "q-old", provider_call_id: "c-old", prompt: "stale question", kind: "choice" as const, options: [{ id: "a", label: "yes" }] },
    };
    useLiveBriefStore.setState({
      eventsBySession: { [item.sessionId]: [] },
      eventsFetchedAtBySession: { [item.sessionId]: NOW },
      listEventsBySession: { [item.sessionId]: [staleQuestion] },
    });
    await renderDashboard();
    const column = container.querySelector("[data-dashboard-chat-column]");
    expect(dashboardText(column)).not.toContain("stale question");
    expect(column?.querySelector("[data-dashboard-chat-empty]")).not.toBeNull();
    expect(mocks.observeActiveSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: item.sessionId, questionActive: false }));
  });

  it("keeps the original opaque view until opted in and never mounts a second wallpaper in the main dashboard", async () => {
    const first = tab("tab-shade", "s-shade", "Shade");
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id });
    await renderDashboard();
    const view = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    expect(view.hasAttribute("data-dashboard-background")).toBe(false);
    expect(view.getAttribute("style")).toBeNull();
    try {
      await act(async () => { useThemeStore.getState().setThemeBackground({ showOnDashboard: true }); });
      expect(view.dataset.dashboardBackground).toBe("true");
      expect(view.style.getPropertyValue("--dashboard-panel")).toBe("");
      expect(view.style.getPropertyValue("--dashboard-shade")).toBe("");
      expect(view.querySelector("[data-cmux-app-background]")).toBeNull();
    } finally {
      await act(async () => { useThemeStore.getState().setThemeBackground({ showOnDashboard: false }); });
    }
    expect(view.hasAttribute("data-dashboard-background")).toBe(false);
    expect(view.style.getPropertyValue("--dashboard-shade")).toBe("");
  });

  it.each([undefined, "readable-v1"] as const)("tracks the home panel slider in a detached dashboard (%s)", async surfacePolicy => {
    const previous = useThemeStore.getState();
    const release = mountDetachedDashboardHost();
    const item = tab("panel", "s-panel", "Panel");
    try {
      previous.hydrateSettings({ themeId: "hanabi", themeTweaks: { background: {
        mode: "scene", showOnDashboard: true, surfacePolicy, panelOpacity: 0.1,
      } } });
      seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
      await renderDashboard();
      const view = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
      const panel = () => view.style.getPropertyValue("--dashboard-panel");
      const homePanel = (panelOpacity: number) => {
        const { theme, themeTweaks } = useThemeStore.getState();
        return resolveTheme({ theme, background: { ...themeTweaks.background, panelOpacity }, mediaActive: true }).resolved.surface;
      };
      const change = async (patch: Parameters<typeof previous.setThemeBackground>[0]) => {
        await act(async () => { previous.setThemeBackground(patch); });
      };
      expect(panel()).toBe(homePanel(surfacePolicy ? 0.73 : 0.1));
      const minimum = panel();
      await change({ terminalOpacity: 1 });
      expect(panel()).toBe(minimum);
      await change({ panelOpacity: 0.55 });
      expect(panel()).toBe(homePanel(0.55));
      expect(useThemeStore.getState().themeTweaks.background.surfacePolicy).toBe("direct-v2");
      await change({ panelOpacity: 0 });
      expect(panel()).toBe(homePanel(0));
      await change({ solidSurfaces: true });
      expect(panel()).toBe(homePanel(1));
      await change({ solidSurfaces: false, mode: "preset", presetId: "snowy" });
      expect(panel()).toBe(homePanel(1));
      await change({ mode: "scene", panelOpacity: 1 });
      expect(panel()).toBe(homePanel(1));
      await change({ showOnDashboard: false });
      expect(panel()).toBe("");
      expect(view.hasAttribute("data-dashboard-background")).toBe(false);
    } finally {
      await act(async () => { release(); useThemeStore.setState(previous); });
    }
  });

  it("does not create hidden tabs or workspaces when every column is pinned", async () => {
    const first = tab("fixed", "s-fixed", "Fixed");
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id });
    useDashboardViewStore.setState({ pinnedChatColumnTabIds: [first.id], chatColumnLimit: 1 });
    await renderDashboard();
    const original = useWorkspaceListStore.getState().workspaces;
    for (const selector of ["[data-minimap-add-tab]", "[data-minimap-create-workspace]"]) {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
      expect(useWorkspaceListStore.getState().workspaces).toBe(original);
      expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
    }
  });

  it("replaces only the pinned launcher column with the selected terminal", async () => {
    const first = tab("tab-first", "session-first", "First");
    const launcher: PaneTab = { id: "tab-launcher", sessionId: "session-launcher", type: "launcher", agentId: "shell-starter", cwd: "D:/working" };
    seedDashboard({ workspace: workspace([first, launcher], launcher.id), selectedTabId: launcher.id,
      chatColumnTabIds: [first.id, launcher.id], activeChatColumn: 1 });
    useDashboardViewStore.setState({ pinnedChatColumnTabIds: [launcher.id], chatColumnLimit: 2 });
    await renderDashboard();
    const launch = container.querySelector<HTMLButtonElement>(`[data-dashboard-launcher] button[title="端末"]`)!;
    expect(launch).not.toBeNull();
    await act(async () => { launch.click(); launch.click(); });
    const pane = useWorkspaceListStore.getState().getWorkspace("ws-a")!.panes[0];
    expect(pane.tabs).toHaveLength(2);
    expect(pane.tabs[0].id).toBe(first.id);
    expect(pane.tabs[1].type).toBe("terminal");
    expect(pane.tabs[1].cwd).toBe("D:/working");
    expect(useDashboardViewStore.getState()).toMatchObject({ open: true, activeChatColumn: 1,
      selectedTabId: pane.tabs[1].id, chatColumnTabIds: [first.id, pane.tabs[1].id], pinnedChatColumnTabIds: [pane.tabs[1].id] });
  });

  it("cancels a named tab close without hiding the column or changing the tabs", async () => {
    const first = tab("close-first", "s-close-first", "First");
    const second = tab("close-second", "s-close-second", "Second");
    seedDashboard({ workspace: workspace([first,second]), selectedTabId: first.id });
    const leave = vi.fn();
    await renderDashboard(leave);
    await act(async () => container.querySelector<HTMLButtonElement>("[data-dashboard-tab-close]")!.click());
    const modal = document.querySelector<HTMLElement>(`[role="dialog"][aria-modal="true"]`)!;
    expect(modal.textContent).toContain("Workspace A › First");
    await act(async () => modal.querySelector<HTMLButtonElement>("button")!.click());
    expect(leave).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().getWorkspace("ws-a")!.panes[0].tabs).toEqual([first,second]);
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id]);
  });

  it("keeps the dashboard open when the map creates a tab and then a workspace", async () => {
    const first = tab("tab-creation", "s-creation", "Creation");
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id });
    const close = vi.fn();
    await renderDashboard(close);
    for (const selector of ["[data-minimap-add-tab]", "[data-minimap-create-workspace]"]) {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
      const state = useWorkspaceListStore.getState();
      const created = state.getWorkspace(state.activeWorkspaceId!)!.panes[0].activeTabId;
      expect(created).not.toBe(first.id);
      expect(useDashboardViewStore.getState().open).toBe(true);
      expect(useDashboardViewStore.getState().selectedTabId).toBe(created);
      const column = container.querySelector(`[data-dashboard-chat-column="${created}"]`)!;
      expect(column.querySelector("[data-dashboard-launcher] [data-launcher-pane]")).not.toBeNull();
      expect(column.textContent).not.toContain("まだ会話の記録がありません");
      expect(column.querySelector(".cmux-dashboard-composer-input")).toBeNull();
      expect(container.querySelector("[data-dashboard-composer-session='s-creation']")).not.toBeNull();
      expect(container.querySelector('[data-minimap-tab][aria-pressed="true"]')?.getAttribute("data-minimap-tab")).toBe(created);
      expect(close).not.toHaveBeenCalled();
    }
  });

  it("keeps status, elapsed time, and controls on the single chat header without the old detail band", async () => {
    const asking = tab("tab-header", "s-header", "Header session");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id,
      seats: { [asking.sessionId]: sampleSeat("needs_answer") }, briefs: [brief({ ptySessionId: asking.sessionId })] });
    await renderDashboard();

    const header = container.querySelector<HTMLElement>("[data-dashboard-chat-column][data-active='true'] > header");
    expect(dashboardText(header)).toContain("Header session");
    expect(dashboardText(header)).toContain("要回答");
    expect(header?.querySelector("strong")?.title).toContain("0分");
    expect(header?.querySelector("[data-dashboard-manual-done-toggle]")?.getAttribute("aria-pressed")).toBe("false");
    expect(header?.querySelector("[data-dashboard-chat-column-pin]")).not.toBeNull();
    expect(container.querySelector(".cmux-dashboard-detail-drawer")).toBeNull();
    expect(container.querySelector("[data-dashboard-center='true'] nav")).toBeNull();
  });
});

vi.mock("../../src/components/layout/socketCommands", async () => {
  const actual = await vi.importActual<typeof import("../../src/components/layout/socketCommands")>("../../src/components/layout/socketCommands");
  return { ...actual, handleSocketCommand: mocks.handleSocketCommand, readPaneTail: mocks.readPaneTail };
});

describe("background work controls in the dashboard", () => {
  const first = { ...tab("tab-first", "s-first", "First"), agentSessionId: "agent-first" };
  const second = { ...tab("tab-ask", "s-ask", "Second"), agentSessionId: "agent-ask" };
  const badge = "[data-dashboard-background-work]";
  const popup = () => container.querySelector<HTMLElement>("[data-dashboard-background-list]");
  const sessionRow = () => container.querySelector<HTMLElement>("[data-dashboard-row='tab-ask']")!;
  const rowBadge = () => sessionRow().querySelector<HTMLButtonElement>(badge)!;
  const search = () => container.querySelector<HTMLInputElement>(".cmux-dash-list-search input")!;

  const withSubagent = () => sampleSeat("working", { turn_active: true,
    work: { count: 1, shown: 1, kinds: [{ kind: "subagent", count: 1 }] } });
  async function show() {
    const close = vi.fn();
    seedDashboard({
      workspace: workspace([first, second]), selectedTabId: first.id, chatColumnTabIds: [first.id, second.id],
      seats: { [first.sessionId]: withSubagent(), [second.sessionId]: withSubagent() },
      briefs: [first, second].map(item => brief({
        ptySessionId: item.sessionId, agentSessionId: item.agentSessionId, ptyInstanceId: item.id,
        pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running",
        autonomy: { turnState: "active", openToolCount: 0, armedBackgroundCount: 0, backgroundState: "known",
          runningBackground: { command: 0, agent: 1, monitor: 0 } },
      })),
    });
    await renderDashboard(close);
    await act(async () => { vi.advanceTimersByTime(0); });
    return close;
  }

  async function key(key: string) {
    const press = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => { document.activeElement!.dispatchEvent(press); });
    return press;
  }

  // jsdom does not apply browser focus changes for mousedown or Tab.
  async function click(target: HTMLElement) {
    await act(async () => {
      target.dispatchEvent(pointer("pointerdown", 42, 10, 10));
      if (target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))) {
        const button = target.closest("button");
        if (button) button.focus();
        else (document.activeElement as HTMLElement).blur();
      }
      target.dispatchEvent(pointer("pointerup", 42, 10, 10));
      target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      target.click();
    });
  }

  async function move(from: HTMLElement | null, to: HTMLElement) {
    await act(async () => {
      for (const prefix of ["pointer", "mouse"]) {
        from?.dispatchEvent(new MouseEvent(prefix + "out", { bubbles: true, relatedTarget: to }));
        to.dispatchEvent(new MouseEvent(prefix + "over", { bubbles: true, relatedTarget: from }));
      }
    });
  }

  it("allows Escape to close the dashboard while merely hovering a count", async () => {
    const close = await show();
    await move(null, rowBadge());
    expect(popup()).not.toBeNull();
    await key("Escape");
    expect(close).toHaveBeenCalledOnce();
  });

  it("allows Escape in search to clear the query while hovering a count", async () => {
    const close = await show();
    await act(async () => { search().focus(); useDashboardViewStore.getState().setQuery("Second"); });
    await move(null, rowBadge());
    expect(popup()).not.toBeNull();
    await key("Escape");
    expect(useDashboardViewStore.getState().query).toBe("");
    expect(close).not.toHaveBeenCalled();
  });

  it("leaves Escape to a modal opened while a count is pinned", async () => {
    const close = await show();
    await click(rowBadge());
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    dialog.tabIndex = -1;
    const handleKey = vi.fn();
    dialog.addEventListener("keydown", handleKey);
    container.append(dialog);
    await act(async () => dialog.focus());
    await key("Escape");
    expect(handleKey).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it.each(["Escape", "click"])("keeps j/k and search usable after dismissing a pinned count by %s", async how => {
    const close = await show();
    await click(rowBadge());
    if (how === "Escape") await key("Escape");
    else await click(rowBadge());
    expect(popup()).toBeNull();
    await key("j");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    await key("k");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
    await key("/");
    expect(document.activeElement).toBe(search());
    expect(close).not.toHaveBeenCalled();
  });

  it("lets a second Escape close the dashboard after unpinning", async () => {
    const close = await show();
    await click(rowBadge());
    await key("Escape");
    expect(close).not.toHaveBeenCalled();
    await key("Escape");
    expect(close).toHaveBeenCalledOnce();
  });

  async function showActivity() {
    await show();
    const activity = container.querySelector<HTMLButtonElement>('[data-list-mode="activity"]')!;
    await act(async () => activity.click());
    expect(activity.getAttribute("aria-pressed")).toBe("true");
  }

  // An unopened reply is listed above the running ones, an opened one below them.
  function finish(sessionId: string, review = true) {
    useSessionAttentionStore.setState({
      seatBySession: { ...useSessionAttentionStore.getState().seatBySession, [sessionId]: sampleSeat("ended",
        { review, work: { count: 1, shown: 1, kinds: [{ kind: "subagent", count: 1 }] } }) },
      attentionBySession: { [sessionId]: { ...doneAttention(sessionId), sessionEpoch: 1 } },
      statusSignalsBySession: { [sessionId]: { activity: "idle", health: "fresh",
        lastMonitorAt: NOW, lastEvidenceAt: NOW, lastOutputAt: NOW, processStartedAt: NOW - 60_000 } },
    });
  }

  it("freezes row order when moving directly to the portalled list of kinds", async () => {
    await showActivity();
    const order = () => [...container.querySelectorAll<HTMLElement>("[data-dashboard-row]")].map(row => row.dataset.dashboardRow);
    expect(order()).toEqual([first.id, second.id]);
    await move(null, rowBadge());
    const panel = popup()!;
    expect(panel.closest(".cmux-dash-list")).toBeNull();
    await move(rowBadge(), panel);
    await act(async () => {
      vi.advanceTimersByTime(200);
      usePaneMetadataStore.setState({ lastLogAt: { [first.sessionId]: NOW - 5_000, [second.sessionId]: NOW } });
      // Activity order changes sections on a state change, not on output alone.
      finish(first.sessionId, false);
    });
    expect(container.querySelector<HTMLElement>("[data-dashboard-row='tab-first']")!.dataset.dashboardState).toBe("acknowledged");
    expect(popup()).not.toBeNull();
    expect(order()).toEqual([first.id, second.id]);
    await move(panel, container.querySelector<HTMLElement>(".cmux-dashboard-toolbar")!);
    expect(order()).toEqual([second.id, first.id]);
  });

  it("keeps a pin when its parent changes from running to done in another section", async () => {
    await showActivity();
    expect(sessionRow().dataset.dashboardState).toBe("running");
    const runningSection = sessionRow().closest("section")!;
    await click(rowBadge());
    expect(rowBadge().getAttribute("aria-pressed")).toBe("true");
    // Let the section move while the count stays pinned.
    await act(async () => container.querySelector<HTMLElement>(".cmux-dashboard-view")!.focus());
    await act(async () => finish(second.sessionId));
    expect(sessionRow().dataset.dashboardState).toBe("done");
    expect(sessionRow().closest("section")).not.toBe(runningSection);
    expect(rowBadge().getAttribute("aria-pressed")).toBe("true");
    expect(popup()).not.toBeNull();
    await key("Escape");
    expect(popup()).toBeNull();
  });

  it.each([".cmux-dash-row-title", ".cmux-dash-row-status"])("keeps Enter from jumping to a tab after clicking %s", async selector => {
    const close = await show();
    await click(sessionRow().querySelector<HTMLElement>(selector)!);
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    await key("Enter");
    expect(close).not.toHaveBeenCalled();
    await key("k");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
    await key("j");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    await key("Enter");
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves ordinary focus activation when no Tab key left the count", async () => {
    await show();
    const column = container.querySelector<HTMLElement>("[data-dashboard-chat-column='tab-ask']")!;
    await click(column.querySelector<HTMLButtonElement>(badge)!);
    await act(async () => column.querySelector<HTMLButtonElement>(".cmux-dashboard-more button")!.focus());
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(1);
  });

  it("does not recover a stale pin when a finished task is replaced", async () => {
    await show();
    await click(rowBadge());
    const source = useLiveBriefStore.getState().briefsBySession[second.sessionId];
    await act(async () => {
      publishSeat(second.sessionId, sampleSeat("working", { turn_active: true }));
      useLiveBriefStore.getState().applyBriefs([{ ...source, briefRevision: 2,
        autonomy: { ...source.autonomy!, runningBackground: { command: 0, agent: 0, monitor: 0 } },
      }]);
    });
    expect(popup()).toBeNull();
    await act(async () => {
      publishSeat(second.sessionId, withSubagent());
      useLiveBriefStore.getState().applyBriefs([{ ...source, briefRevision: 3 }]);
    });
    expect(rowBadge().getAttribute("aria-pressed")).toBe("false");
    expect(popup()).toBeNull();
  });

  it("lets Tab move past the count without activating the inactive column", async () => {
    await show();
    const column = container.querySelector<HTMLElement>("[data-dashboard-chat-column='tab-ask']")!;
    const trigger = column.querySelector<HTMLButtonElement>(badge)!;
    await click(trigger);
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(0);
    const tab = await key("Tab");
    expect(tab.defaultPrevented).toBe(false);
    await act(async () => column.querySelector<HTMLButtonElement>(".cmux-dashboard-more button")!.focus());
    expect(popup()).toBeNull();
    expect(useDashboardViewStore.getState()).toMatchObject({ selectedTabId: first.id, activeChatColumn: 0 });
  });
});

describe("DashboardView Q1 chat columns", () => {
  it("adds a column on a list click instead of replacing the active one", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();

    await act(async () => container.querySelector<HTMLElement>(`[data-dashboard-row='${second.id}']`)?.click());

    const state = useDashboardViewStore.getState();
    expect(state.chatColumnTabIds).toEqual([first.id, second.id]);
    expect(state.activeChatColumn).toBe(1);
    expect(state.selectedTabId).toBe(second.id);
    // Both open columns are polled deep, not only the active one.
    const lastSync = mocks.syncDashboardEvents.mock.calls.at(-1)?.[0] as { selectedId: string | null; detailIds?: string[] };
    expect(lastSync.selectedId).toBe("s-second");
    expect(lastSync.detailIds).toEqual(["s-first", "s-second"]);
  });

  it("adds a column for a minimap drop, de-duplicates it, and keeps the report inbox column", async () => {
    const { DASHBOARD_INBOX_COLUMN_ID } = await import("../../src/stores/dashboardViewStore");
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    await act(async () => useDashboardViewStore.getState().toggleChatColumn(DASHBOARD_INBOX_COLUMN_ID));
    const source = container.querySelector<HTMLElement>(`[data-minimap-tab='${second.id}']`)!;
    const dropTarget = container.querySelector<HTMLElement>("[data-dashboard-chat-drop-target='true']")!;
    stubElementFromPoint(dropTarget);

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 71, 10, 10));
      window.dispatchEvent(pointer("pointermove", 71, 20, 20));
      window.dispatchEvent(pointer("pointerup", 71, 20, 20));
    });
    expect(useDashboardViewStore.getState()).toMatchObject({
      chatColumnTabIds: [first.id, DASHBOARD_INBOX_COLUMN_ID, second.id],
      activeChatColumn: 2,
      selectedTabId: second.id,
    });

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 72, 10, 10));
      window.dispatchEvent(pointer("pointermove", 72, 20, 20));
      window.dispatchEvent(pointer("pointerup", 72, 20, 20));
    });
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, DASHBOARD_INBOX_COLUMN_ID, second.id]);
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(2);
  });

  it("keeps background work buttons independent of list and column selection, drag and Escape", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = { ...tab("tab-ask", "s-ask", "Second"), agentSessionId: "agent-ask" };
    seedDashboard({
      workspace: workspace([first, second]), selectedTabId: first.id, chatColumnTabIds: [first.id, second.id],
      seats: { [second.sessionId]: sampleSeat("working", { turn_active: true,
        work: { count: 1, shown: 1, kinds: [{ kind: "command", count: 1 }] } }) },
      briefs: [brief({
        pendingInputKind: null, pendingPrompt: null, pendingOptions: [], operationalState: "running",
        autonomy: {
          turnState: "active", openToolCount: 0, armedBackgroundCount: 1, backgroundState: "known",
          runningBackground: { command: 1, agent: 0, monitor: 0 },
        },
      })],
    });
    const close = vi.fn();
    await renderDashboard(close);
    const buttons = container.querySelectorAll<HTMLButtonElement>("[data-dashboard-background-work]");
    expect(buttons).toHaveLength(2);
    stubElementFromPoint(container.querySelector("[data-dashboard-chat-drop-target='true']"));
    for (const button of buttons) {
      await act(async () => {
        button.dispatchEvent(pointer("pointerdown", 77, 10, 10));
        button.focus();
        window.dispatchEvent(pointer("pointermove", 77, 40, 40));
      });
      expect(usePaneDragStore.getState().item).toBeNull();
      await act(async () => {
        window.dispatchEvent(pointer("pointerup", 77, 40, 40));
        button.click();
      });
      expect(button.getAttribute("aria-pressed")).toBe("true");
      await act(async () => {
        button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(close).not.toHaveBeenCalled();
      expect(useDashboardViewStore.getState()).toMatchObject({
        selectedTabId: first.id, activeChatColumn: 0, chatColumnTabIds: [first.id, second.id],
      });
    }
  });

  it("adds a column from a left-list drag without changing workspace layout", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    const source = container.querySelector<HTMLElement>(`[data-dashboard-row='${second.id}']`)!;
    const dropTarget = container.querySelector<HTMLElement>("[data-dashboard-chat-drop-target='true']")!;
    stubElementFromPoint(dropTarget);

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 73, 10, 10));
      window.dispatchEvent(pointer("pointermove", 73, 20, 20));
      window.dispatchEvent(pointer("pointerup", 73, 20, 20));
    });

    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([second.id, first.id]);
    expect(useWorkspaceListStore.getState().getWorkspace("ws-a")?.panes[0].tabs.map((item) => item.id)).toEqual([first.id, second.id]);
  });

  it("shows central insert feedback at the left, right, and inter-column boundaries", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    const third = tab("tab-third", "s-third", "Third");
    const fourth = tab("tab-fourth", "s-fourth", "Fourth");
    seedDashboard({ workspace: workspace([first, second, third, fourth]), selectedTabId: first.id });
    await renderDashboard();

    stubChatColumnGeometry([{ left: 0, right: 100 }]);
    await act(async () => {
      usePaneDragStore.getState().beginDrag({ kind: "tab", surface: "minimap", workspaceId: "ws-a", paneId: "pane-a", tabId: third.id, label: third.label ?? third.id }, { x: 20, y: 20 });
      usePaneDragStore.getState().moveDrag({ x: 20, y: 20 });
    });
    const leftIndicator = container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-indicator");
    expect(leftIndicator?.dataset.dashboardChatInsertIndex).toBe("0");
    expect(Number(leftIndicator?.style.left.replace("px", ""))).toBeGreaterThan(0);

    await act(async () => usePaneDragStore.getState().moveDrag({ x: 80, y: 20 }));
    const rightIndicator = container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-indicator");
    expect(rightIndicator?.dataset.dashboardChatInsertIndex).toBe("1");
    expect(Number(rightIndicator?.style.left.replace("px", ""))).toBeLessThan(100);

    await act(async () => {
      useDashboardViewStore.setState({ chatColumnTabIds: [first.id, second.id], activeChatColumn: 0, selectedTabId: first.id });
      await Promise.resolve();
    });
    stubChatColumnGeometry([{ left: 0, right: 50 }, { left: 50, right: 100 }]);
    await act(async () => {
      usePaneDragStore.getState().beginDrag({ kind: "tab", surface: "minimap", workspaceId: "ws-a", paneId: "pane-a", tabId: third.id, label: third.label ?? third.id }, { x: 50, y: 20 });
      usePaneDragStore.getState().moveDrag({ x: 50, y: 20 });
    });
    expect(container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-indicator")?.dataset.dashboardChatInsertIndex).toBe("1");

    await act(async () => {
      usePaneDragStore.getState().beginDrag({ kind: "tab", surface: "minimap", workspaceId: "ws-a", paneId: "pane-a", tabId: first.id, label: first.label ?? first.id }, { x: 50, y: 20 });
      usePaneDragStore.getState().moveDrag({ x: 50, y: 20 });
    });
    expect(container.querySelector(".cmux-dashboard-chat-drop-indicator")).toBeNull();
    expect(container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}']`)?.classList.contains("is-drop-existing")).toBe(true);

    await act(async () => {
      useDashboardViewStore.setState({
        chatColumnTabIds: [first.id, second.id, third.id],
        activeChatColumn: 0,
        selectedTabId: first.id,
        pinnedChatColumnTabIds: [first.id, second.id, third.id],
      });
      await Promise.resolve();
    });
    stubChatColumnGeometry([{ left: 0, right: 33 }, { left: 33, right: 66 }, { left: 66, right: 100 }]);
    await act(async () => {
      usePaneDragStore.getState().beginDrag({ kind: "tab", surface: "minimap", workspaceId: "ws-a", paneId: "pane-a", tabId: fourth.id, label: fourth.label ?? fourth.id }, { x: 50, y: 20 });
      usePaneDragStore.getState().moveDrag({ x: 50, y: 20 });
    });
    expect(container.querySelector(".cmux-dashboard-chat-drop-indicator")).toBeNull();
    expect(container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-capped")?.getAttribute("aria-label")).toBe("3列まで");
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, second.id, third.id]);
  });

  it("answers a capped chat drop across the whole chat surface", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    const third = tab("tab-third", "s-third", "Third");
    const fourth = tab("tab-fourth", "s-fourth", "Fourth");
    seedDashboard({ workspace: workspace([first, second, third, fourth]), selectedTabId: first.id });
    await renderDashboard();
    await act(async () => {
      useDashboardViewStore.setState({
        chatColumnTabIds: [first.id, second.id, third.id],
        activeChatColumn: 0,
        selectedTabId: first.id,
        pinnedChatColumnTabIds: [first.id, second.id, third.id],
      });
      await Promise.resolve();
    });
    const columnsRoot = stubChatColumnGeometry([{ left: 0, right: 33 }, { left: 33, right: 66 }, { left: 66, right: 100 }]);
    const source = container.querySelector<HTMLElement>(`[data-minimap-tab='${fourth.id}']`)!;

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 77, 10, 10));
      window.dispatchEvent(pointer("pointermove", 77, 50, 20));
    });
    expect(columnsRoot.dataset.dashboardChatDropPreview).toBe("full");
    // ピルと文言はそのまま維持する (面全体の演出はその上乗せ)。
    expect(container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-capped")?.getAttribute("aria-label")).toBe("3列まで");
    expect(columnsRoot.dataset.dashboardChatCapPulse).toBeUndefined();

    await act(async () => window.dispatchEvent(pointer("pointerup", 77, 50, 20)));
    expect(columnsRoot.dataset.dashboardChatCapPulse).toBe("1");
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, second.id, third.id]);

    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    expect(columnsRoot.dataset.dashboardChatCapPulse).toBeUndefined();
  });

  it("shows the same central insert feedback for a left-list session drag", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    stubChatColumnGeometry([{ left: 0, right: 100 }]);
    const source = container.querySelector<HTMLElement>(`[data-dashboard-row='${second.id}']`)!;

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 901, 20, 20));
      window.dispatchEvent(pointer("pointermove", 901, 80, 20));
      await Promise.resolve();
    });
    expect(usePaneDragStore.getState().dashboardChatDropPreview).toMatchObject({ kind: "insert", index: 1 });
    const indicator = container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-indicator");
    expect(indicator?.dataset.dashboardChatInsertIndex).toBe("1");
    expect(Number(indicator?.style.left.replace("px", ""))).toBeGreaterThan(0);
    expect(Number(indicator?.style.left.replace("px", ""))).toBeLessThan(100);

    await act(async () => window.dispatchEvent(pointer("pointercancel", 901, 80, 20)));
    expect(container.querySelector(".cmux-dashboard-chat-drop-indicator")).toBeNull();
  });

  it("reorders chat columns by dragging their headers without remounting the moved column", async () => {
    const first = tab("tab-drag-first", "s-drag-first", "First");
    const second = tab("tab-drag-second", "s-drag-second", "Second");
    const third = tab("tab-drag-third", "s-drag-third", "Third");
    seedDashboard({
      workspace: workspace([first, second, third]),
      selectedTabId: first.id,
      chatColumnTabIds: [first.id, second.id, third.id],
    });
    await renderDashboard();
    stubChatColumnGeometry([{ left: 0, right: 50 }, { left: 50, right: 100 }, { left: 100, right: 150 }]);
    const firstElement = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}']`)!;
    const handle = firstElement.querySelector<HTMLElement>("[data-dashboard-column-drag-handle='true']")!;

    await act(async () => {
      handle.dispatchEvent(pointer("pointerdown", 950, 10, 20));
      window.dispatchEvent(pointer("pointermove", 950, 95, 20));
      window.dispatchEvent(pointer("pointerup", 950, 95, 20));
    });

    expect(Array.from(container.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]")).map((column) => column.dataset.dashboardChatColumn)).toEqual([second.id, first.id, third.id]);
    expect(container.querySelector(`[data-dashboard-chat-column='${first.id}']`)).toBe(firstElement);
  });

  it("keeps a short header click as activation and cancels a header drag with Escape", async () => {
    const first = tab("tab-header-first", "s-header-first", "First");
    const second = tab("tab-header-second", "s-header-second", "Second");
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: second.id,
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
    });
    await renderDashboard();
    stubChatColumnGeometry([{ left: 0, right: 50 }, { left: 50, right: 100 }]);
    const firstHandle = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}'] [data-dashboard-column-drag-handle='true']`)!;

    await act(async () => {
      firstHandle.dispatchEvent(pointer("pointerdown", 951, 10, 20));
      window.dispatchEvent(pointer("pointermove", 951, 15, 20));
      window.dispatchEvent(pointer("pointerup", 951, 15, 20));
      firstHandle.click();
    });
    expect(useDashboardViewStore.getState()).toMatchObject({ chatColumnTabIds: [first.id, second.id], activeChatColumn: 0, selectedTabId: first.id });

    await act(async () => {
      firstHandle.dispatchEvent(pointer("pointerdown", 952, 10, 20));
      window.dispatchEvent(pointer("pointermove", 952, 95, 20));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, second.id]);
    expect(container.querySelector(".cmux-dashboard-chat-drop-indicator")).toBeNull();
  });

  it("does not start a column drag from the close button and supports Alt-arrow header reorder", async () => {
    const first = tab("tab-key-first", "s-key-first", "First");
    const second = tab("tab-key-second", "s-key-second", "Second");
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: first.id,
      chatColumnTabIds: [first.id, second.id],
    });
    await renderDashboard();
    stubChatColumnGeometry([{ left: 0, right: 50 }, { left: 50, right: 100 }]);
    const closeButton = container.querySelector<HTMLElement>(`[data-dashboard-chat-column-close='${first.id}']`)!;

    await act(async () => {
      closeButton.dispatchEvent(pointer("pointerdown", 953, 10, 20));
      window.dispatchEvent(pointer("pointermove", 953, 95, 20));
      window.dispatchEvent(pointer("pointerup", 953, 95, 20));
    });
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, second.id]);

    const firstHandle = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}'] [data-dashboard-column-drag-handle='true']`)!;
    await act(async () => firstHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([second.id, first.id]);
    const movedHandle = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}'] [data-dashboard-column-drag-handle='true']`)!;
    await act(async () => movedHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, second.id]);
  });

  it("keeps an insert indicator inside the root for a minimap chip drag", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    const third = tab("tab-third", "s-third", "Third");
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    await renderDashboard();
    stubChatColumnGeometry([{ left: 0, right: 100 }]);
    const source = container.querySelector<HTMLElement>(`[data-minimap-tab='${third.id}']`)!;

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 902, 0, 20));
      window.dispatchEvent(pointer("pointermove", 902, 10, 20));
      await Promise.resolve();
    });

    const indicator = container.querySelector<HTMLElement>(".cmux-dashboard-chat-drop-indicator");
    const left = Number(indicator?.style.left.replace("px", ""));
    expect(indicator?.dataset.dashboardChatInsertIndex).toBe("0");
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(100);

    await act(async () => window.dispatchEvent(pointer("pointercancel", 902, 10, 20)));
  });

  it("keeps a minimap drop on the composer as an @ recipient instead of a chat column", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();
    const source = container.querySelector<HTMLElement>(`[data-minimap-tab='${second.id}']`)!;
    stubElementFromPoint(container.querySelector<HTMLElement>("[data-composer-pane-drop-target='true']"));

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 731, 10, 10));
      window.dispatchEvent(pointer("pointermove", 731, 20, 20));
      window.dispatchEvent(pointer("pointerup", 731, 20, 20));
    });

    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id]);
    expect(container.querySelector(".cmux-dashboard-mention-token")?.textContent).toContain(`@${second.label}`);
  });

  it("closes one column and allows the last remaining column to close", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: second.id,
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
    });
    await renderDashboard();

    await act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-chat-column-close='${second.id}']`)?.click());
    expect(useDashboardViewStore.getState()).toMatchObject({ chatColumnTabIds: [first.id], activeChatColumn: 0, selectedTabId: first.id });
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-chat-column-close='${first.id}']`)?.click());
    expect(useDashboardViewStore.getState()).toMatchObject({
      chatColumnTabIds: [],
      activeChatColumn: 0,
      selectedTabId: null,
    });
  });

  it("animates existing and new columns together for one-to-two and two-to-three splits without remounting survivors", async () => {
    const first = tab("tab-motion-first", "s-motion-first", "First");
    const second = tab("tab-motion-second", "s-motion-second", "Second");
    const third = tab("tab-motion-third", "s-motion-third", "Third");
    setViewportWidth(1800);
    seedDashboard({ workspace: workspace([first, second, third]), selectedTabId: first.id });
    await renderDashboard();
    const firstElement = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}']`)!;

    await act(async () => {
      useDashboardViewStore.getState().addChatColumn(second.id);
      await Promise.resolve();
    });
    const secondElement = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${second.id}']`)!;
    expect(firstElement.dataset.dashboardChatColumnMotion).toBe("resize");
    expect(secondElement.dataset.dashboardChatColumnMotion).toBe("enter");
    await act(async () => { vi.advanceTimersByTime(180); });
    expect(firstElement.dataset.dashboardChatColumnMotion).toBe("idle");
    expect(secondElement.dataset.dashboardChatColumnMotion).toBe("idle");
    expect(container.querySelector(`[data-dashboard-chat-column='${first.id}']`)).toBe(firstElement);
    expect(container.querySelector(`[data-dashboard-chat-column='${second.id}']`)).toBe(secondElement);

    await act(async () => {
      useDashboardViewStore.getState().addChatColumn(third.id);
      await Promise.resolve();
    });
    expect(firstElement.dataset.dashboardChatColumnMotion).toBe("resize");
    expect(secondElement.dataset.dashboardChatColumnMotion).toBe("resize");
    expect(container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${third.id}']`)?.dataset.dashboardChatColumnMotion).toBe("enter");
  });

  it("keeps a closing column mounted while remaining columns expand", async () => {
    const first = tab("tab-close-motion-first", "s-close-motion-first", "First");
    const second = tab("tab-close-motion-second", "s-close-motion-second", "Second");
    setViewportWidth(1800);
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: second.id,
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
    });
    await renderDashboard();
    const firstElement = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}']`)!;
    const secondElement = container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${second.id}']`)!;

    await act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-chat-column-close='${second.id}']`)?.click());
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id]);
    expect(firstElement.dataset.dashboardChatColumnMotion).toBe("expand");
    expect(secondElement.dataset.dashboardChatColumnMotion).toBe("exit");
    expect(container.querySelector(`[data-dashboard-chat-column='${first.id}']`)).toBe(firstElement);
    expect(container.querySelector(`[data-dashboard-chat-column='${second.id}']`)).toBe(secondElement);
    await act(async () => { vi.advanceTimersByTime(180); });
    expect(container.querySelector(`[data-dashboard-chat-column='${first.id}']`)).toBe(firstElement);
    expect(container.querySelector(`[data-dashboard-chat-column='${second.id}']`)).toBeNull();
  });

  it("applies split and close changes immediately when reduced motion is requested", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const first = tab("tab-reduced-first", "s-reduced-first", "First");
    const second = tab("tab-reduced-second", "s-reduced-second", "Second");
    setViewportWidth(1800);
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();

    await act(async () => {
      useDashboardViewStore.getState().addChatColumn(second.id);
      await Promise.resolve();
    });
    expect(container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}']`)?.dataset.dashboardChatColumnMotion).toBe("idle");
    expect(container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${second.id}']`)?.dataset.dashboardChatColumnMotion).toBe("idle");
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-dashboard-chat-column-close='${second.id}']`)?.click());
    expect(container.querySelector(`[data-dashboard-chat-column='${second.id}']`)).toBeNull();
  });

  it("keeps active-column selection aligned with the list and minimap highlights", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    setViewportWidth(1400);
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: second.id,
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
    });
    await renderDashboard();

    await act(async () => container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}'] > header`)?.click());
    expect(useDashboardViewStore.getState()).toMatchObject({ activeChatColumn: 0, selectedTabId: first.id });
    expect(container.querySelector<HTMLElement>(`[data-dashboard-row='${first.id}']`)?.style.boxShadow).toContain("var(--cmux-accent)");
    expect(container.querySelector<HTMLElement>(`[data-minimap-tab='${first.id}']`)?.classList.contains("is-selected")).toBe(true);
  });

  it.each([["codex", false], ["claude", true]] as const)(
    "keeps the %s archive and scroll intent during a minimized window's PTY reattachment (following=%s)",
    async (kind, following) => {
      const item = { ...tab("restore-column", "restore-pty", "Reading"), agentKind: kind };
      const sid = item.sessionId;
      seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
      const { setLiveAgent, removeMetadata } = usePaneMetadataStore.getState();
      // Only the owner handoff reconstructs the row. Monitor readings remember a CLI seen on this PTY.
      const reattach = (ptyAlive: boolean) => usePaneMetadataStore.setState(state => ({
        volatileMetadata: { ...state.volatileMetadata, [sid]: { ptyAlive, liveAgentKind: null, liveAgentObservationKnown: false } },
      }));
      setLiveAgent(sid, kind, true);
      mocks.mappings.mockResolvedValue({ [sid]: { agent_kind: kind, session_id: "same-conversation" } });
      const page = {
        readerId: sid, sourceGeneration: "g", snapshotEnd: "80",
        // Four exchanges keep all eight rows visible instead of folding seven reports into one reply.
        items: Array.from({ length: 8 }, (_, i) => ({
          occurrenceId: "g:" + i, sourceStart: String(i * 10), sourceEnd: String(i * 10 + 10),
          slot: 0, timestamp: NOW + i,
          ...(i % 2 === 0 ? { kind: "user", text: "instruction " + i }
            : { kind: "assistant", text: "archived reply " + i, turnEnd: true }),
          bodyRef: null, callId: null, tool: null, target: null, aliases: [],
        })),
        olderCursor: null, newerCursor: "tail", latestCursor: "latest", scanContinuation: null,
        reachedStart: true, reachedFence: true, diagnostics: [],
      };
      mocks.invoke.mockImplementation(async (cmd: string) => cmd === "open_transcript_history" ? page
        : cmd === "refresh_transcript_history_tail" ? { ...page, items: [] } : null);
      useLiveBriefStore.setState({ eventsBySession: { [sid]: [{
        eventId: "full", sourceRevision: 1, occurredAt: NOW, sourceByteStart: 0, sourceByteEnd: 80,
        kind: { type: "agentMessage", text: "end of the full reply" },
      }] } });
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      let intersect!: (value: boolean) => void;
      vi.stubGlobal("IntersectionObserver", class {
        constructor(private callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          if (target.hasAttribute("data-dashboard-chat-column")) intersect = isIntersecting =>
            this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() {}
      });
      const log = () => container.querySelector<HTMLElement>("[data-dashboard-chat-column] .cmux-archive-log");
      try {
        await renderDashboard();
        const original = log()!;
        expect(original.textContent).toContain("archived reply 7");
        let extent = 600, top = 400;
        const rows = original.querySelectorAll<HTMLElement>("[data-archive-row]");
        expect(rows).toHaveLength(8);
        rows.forEach((row, index) => {
          row.getBoundingClientRect = () => new DOMRect(0, index * 75 - top, 480, 75);
        });
        Object.defineProperties(original, {
          scrollHeight: { get: () => extent }, clientHeight: { get: () => 200 },
          scrollTop: { get: () => top, set: (v: number) => { top = Math.min(v, extent - 200); } },
        });
        if (!following) await act(async () => {
          original.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
          original.scrollTop = 150;
          original.dispatchEvent(new Event("scroll"));
        });
        expect(top).toBe(following ? 400 : 150);
        const resize = async (minimized: boolean) => act(async () => {
          setViewportWidth(minimized ? 147 : 1920);
          hidden.mockReturnValue(minimized);
          intersect(!minimized);
          window.dispatchEvent(new Event("resize"));
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await resize(true);
        expect(log()).toBe(original);
        // Native reattach invalidates the owner, then publishes it before
        // the process monitor knows the foreground agent again.
        await act(async () => reattach(false));
        await act(async () => reattach(true));
        extent += 80;
        await resize(false);
        expect(log()).toBe(original);
        expect(container.textContent).not.toContain("end of the full reply");
        expect(top).toBe(following ? 480 : 150);
        await act(async () => setLiveAgent(sid, kind, true));
        expect(log()).toBe(original);
        expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "open_transcript_history")).toHaveLength(1);
        expect(top).toBe(following ? 480 : 150);
        await act(async () => setLiveAgent(sid, null, true));
        expect(usePaneMetadataStore.getState().volatileMetadata[sid]).toMatchObject({
          ptyAlive: true, liveAgentKind: null, liveAgentSeen: true,
        });
        expect(log()).toBeNull();
        expect(container.textContent).toContain("end of the full reply");
      } finally {
        hidden.mockRestore();
        await act(async () => removeMetadata(sid));
      }
    },
  );

  it("uses the last intersection of a column for archive polling", async () => {
    const callbacks = new Map<Element, (values: boolean[]) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        callbacks.set(target, values => this.callback(values.map(isIntersecting =>
          ({ target, isIntersecting }) as IntersectionObserverEntry), this as unknown as IntersectionObserver));
      }
      unobserve(target: Element) { callbacks.delete(target); }
      disconnect() {}
    });
    const item = { ...tab("watched", "active-pty", "Active"), agentKind: "codex" as const, agentId: "codex" };
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id, chatColumnTabIds:[item.id], activeChatColumn:0 });
    await renderDashboard();
    const column = container.querySelector("[data-dashboard-chat-column]")!;
    const notify = callbacks.get(column)!;
    await act(async () => notify([false, true]));
    mocks.mappings.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(3100));
    expect(mocks.mappings).toHaveBeenCalledWith([item.sessionId]);
    await act(async () => notify([true, false]));
    mocks.mappings.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(6100));
    expect(mocks.mappings).not.toHaveBeenCalled();
  });

  it.each(["column", "dashboard"])("keeps one pending send and the next draft across a %s remount", async surface => {
    const a = tab("sending", "sending-a", "A"), b = tab("other", "other-b", "B");
    seedDashboard({ workspace: workspace([a,b]), selectedTabId: a.id, chatColumnTabIds:[a.id,b.id], activeChatColumn:0 });
    const id = a.sessionId;
    const store = useComposerStore.getState();
    store.setDraft(id, "依頼A");
    let release!: () => void;
    const wait = new Promise(resolve => { release = () => resolve({ confirmed:true }); });
    mocks.handleSocketCommand.mockClear().mockImplementation(() => wait);
    await renderDashboard();
    const field = () => container.querySelector<HTMLTextAreaElement>(`[data-dashboard-chat-column="${a.id}"] textarea`)!;
    const enter = () => { field().dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true })); };
    await act(async () => enter());
    const view = useDashboardViewStore.getState();
    await act(async () => { if (surface === "dashboard") root.render(null); else view.removeChatColumn(0); });
    expect(field()).toBeNull();
    store.setDraft(id, "次の依頼");
    if (surface === "dashboard") await renderDashboard();
    else await act(async () => view.addChatColumn(a.id));
    expect(field()?.value).toBe("次の依頼");
    await act(async () => enter());
    await act(async () => release());
    expect(mocks.handleSocketCommand.mock.calls.filter(([cmd]) => cmd === "pane.send_text")).toHaveLength(1);
    expect(field().value).toBe("次の依頼");
    expect(field().disabled).toBe(false);
  });

  it("preserves edited text, attachments and recipients when an older mention batch finishes", async () => {
    const a = tab("source", "batch-a", "A"), b = tab("recipient", "batch-b", "B");
    seedDashboard({ workspace: workspace([a,b]), selectedTabId:a.id, chatColumnTabIds:[a.id], activeChatColumn:0 });
    const store = useComposerStore.getState(), id = a.sessionId;
    store.setDraft(id, "最初の依頼");
    store.addMentionToken(id,{kind:"session",logicalSessionId:b.id,sessionId:b.sessionId,labelSnapshot:"B"});
    let release!: () => void;
    const wait = new Promise(resolve => { release = () => resolve({ confirmed:true }); });
    mocks.handleSocketCommand.mockClear().mockImplementation(() => wait);
    await renderDashboard();
    await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!.click());
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    store.setDraft(id, "書き直し");
    store.clearMentionTokens(id);
    store.addMentionToken(id,{kind:"session",logicalSessionId:a.id,sessionId:id,labelSnapshot:"A"});
    const image = new File(["fixture"], "next.png", {type:"image/png"});
    store.setDashboardImages(id,[image]);
    await act(async () => release());
    const after = useComposerStore.getState();
    expect(after.draftBySession[id]).toBe("書き直し");
    expect(after.dashboardImagesBySession[id]).toEqual([image]);
    expect(after.mentionTokensBySession[id]?.[0].sessionId).toBe(id);
  });

  it("sends once from the originating column and preserves the draft and IME in its neighbor", async () => {
    mocks.handleSocketCommand.mockClear();
    const a = tab("col-a", "draft-a", "A");
    const b = tab("col-b", "draft-b", "B");
    mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
    seedDashboard({ workspace: workspace([a, b]), selectedTabId: b.id, chatColumnTabIds: [a.id, b.id], activeChatColumn: 1 });
    const store = useComposerStore.getState();
    store.setDraft(a.sessionId, "依頼A");
    store.setDraft(b.sessionId, "要確認B");
    await renderDashboard();
    const [left, right] = container.querySelectorAll<HTMLTextAreaElement>("[data-dashboard-chat-column] .cmux-dashboard-composer textarea");
    expect([left?.value, right?.value]).toEqual(["依頼A", "要確認B"]);
    const enter = (field: HTMLTextAreaElement, isComposing: boolean) => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing }));
    await act(async () => { enter(right, true); });
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    await act(async () => { enter(left, false); enter(left, false); });
    expect(mocks.handleSocketCommand.mock.calls.filter(([cmd]) => cmd === "pane.send_text"))
      .toEqual([["pane.send_text", { sessionId: a.sessionId, text: "依頼A", enter: true }]]);
    expect(left.value).toBe("");
    expect(right.value).toBe("要確認B");
    expect(useComposerStore.getState().draftBySession[b.sessionId]).toBe("要確認B");
    await act(async () => left.focus());
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(0);
    await act(async () => right.focus());
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(1);
  });

  it("enables the inbox field for mentions but never routes plain Enter to a tab", async () => {
    mocks.handleSocketCommand.mockClear();
    const a = tab("col-inbox", "inbox-a", "A");
    seedDashboard({ workspace: workspace([a]), selectedTabId: a.id, chatColumnTabIds: [a.id, DASHBOARD_INBOX_COLUMN_ID], activeChatColumn: 0 });
    await renderDashboard();
    const field = container.querySelector<HTMLTextAreaElement>(`[data-dashboard-chat-column="${DASHBOARD_INBOX_COLUMN_ID}"] textarea`)!;
    expect(field?.disabled).toBe(false);
    expect(field.placeholder).toContain("@");
    await act(async () => { field.focus(); useComposerStore.getState().setDraft(DASHBOARD_INBOX_COLUMN_ID, "宛先はこれから"); });
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(1);
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    expect(field.value).toBe("宛先はこれから");
  });

  it("labels the empty preview in the header and leaves its body clear", async () => {
    const first = tab("preview-tab", "s-preview", "左");
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id,
      chatColumnTabIds: [first.id, DASHBOARD_PREVIEW_COLUMN_ID] });
    await renderDashboard();
    const body = container.querySelector("[data-dashboard-preview-column]")!;
    expect.soft(body.closest("article")?.querySelector("header strong")?.textContent).toBe("プレビュー");
    expect(body.childElementCount).toBe(0);
  });

  it("keeps pasted and dropped images in their own columns and leaves a preview without an editor", async () => {
    const first = tab("paste-left", "s-paste-left", "左");
    const second = tab("drop-right", "s-drop-right", "右");
    const urls = class extends URL {
      static createObjectURL() { return "blob:fixture"; }
      static revokeObjectURL() {}
    };
    vi.stubGlobal("URL", urls);
    try {
      seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id,
        chatColumnTabIds: [first.id, second.id, DASHBOARD_PREVIEW_COLUMN_ID], activeChatColumn: 0 });
      await renderDashboard();
      const [left, right, preview] = container.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]");
      expect(preview.querySelector("[data-dashboard-preview-column]")).not.toBeNull();
      expect(preview.querySelector(".cmux-dashboard-composer")).toBeNull();
      const add = (col: HTMLElement, kind: "paste" | "drop", file: string) => {
        const event = new Event(kind, { bubbles: true, cancelable: true });
        Object.defineProperty(event, kind === "paste" ? "clipboardData" : "dataTransfer",
          { value: { files: [new File(["synthetic"], file, { type: "image/png" })] } });
        col.querySelector("textarea")!.dispatchEvent(event);
      };
      await act(async () => { add(left, "paste", "left.png"); add(right, "drop", "right.png"); });
      expect(left.querySelector("img")?.alt).toBe("left.png");
      expect(right.querySelector("img")?.alt).toBe("right.png");
      await act(async () => right.querySelector<HTMLButtonElement>("button[aria-label='画像1を外す']")!.click());
      expect(left.querySelector("img")?.alt).toBe("left.png");
      expect(right.querySelector(".cmux-dashboard-reply-images")).toBeNull();
      await act(async () => useComposerStore.getState().setDashboardImages(first.sessionId, []));
    } finally { vi.stubGlobal("URL", Object.getPrototypeOf(urls)); }
  });

  it("routes inbox mentions to their named tab and preserves the tab's own draft", async () => {
    const a = tab("mention-name", "mention-a", "Review");
    seedDashboard({ workspace: workspace([a]), selectedTabId: a.id, chatColumnTabIds: [a.id, DASHBOARD_INBOX_COLUMN_ID], activeChatColumn: 0 });
    const store = useComposerStore.getState();
    store.setDraft(a.sessionId, "別の下書き");
    store.setDraft(DASHBOARD_INBOX_COLUMN_ID, "確認してください");
    store.addMentionToken(DASHBOARD_INBOX_COLUMN_ID, { kind: "session", logicalSessionId: a.id, sessionId: a.sessionId, labelSnapshot: "Review" });
    mocks.handleSocketCommand.mockClear().mockResolvedValue({ confirmed: true });
    await renderDashboard();
    const [left, inbox] = container.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]");
    expect(left.querySelector(".cmux-dashboard-mention-token")).toBeNull();
    expect(inbox.querySelector(".cmux-dashboard-mention-token")?.textContent).toContain("@Review");
    await act(async () => inbox.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!.click());
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", { sessionId: a.sessionId, text: "確認してください", enter: true });
    expect(left.querySelector("textarea")!.value).toBe("別の下書き");
    expect(inbox.querySelector("textarea")!.value).toBe("");
  });

  it("routes direct composer input to the active column", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: second.id,
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
    });
    await renderDashboard();

    const textarea = container.querySelector<HTMLTextAreaElement>("[data-dashboard-chat-column][data-active='true'] textarea")!;
    expect(textarea.getAttribute("aria-description")).toBe("送信先：Second");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "active column only");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", {
      sessionId: "s-second",
      text: "active column only",
      enter: true,
    });
  });

  it("evicts the oldest inactive column when a fourth session is dropped at the cap", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    const third = tab("tab-third", "s-third", "Third");
    const fourth = tab("tab-fourth", "s-fourth", "Fourth");
    seedDashboard({
      workspace: workspace([first, second, third, fourth]),
      selectedTabId: first.id,
      chatColumnTabIds: [first.id, second.id, third.id],
      activeChatColumn: 0,
    });
    await renderDashboard();
    stubChatColumnGeometry([{ left: 0, right: 33 }, { left: 33, right: 66 }, { left: 66, right: 100 }]);
    const source = container.querySelector<HTMLElement>(`[data-minimap-tab='${fourth.id}']`)!;

    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 74, 10, 10));
      window.dispatchEvent(pointer("pointermove", 74, 95, 20));
      window.dispatchEvent(pointer("pointerup", 74, 95, 20));
    });
    expect(useDashboardViewStore.getState()).toMatchObject({
      chatColumnTabIds: [first.id, third.id, fourth.id],
      activeChatColumn: 2,
      selectedTabId: fourth.id,
    });
  });

  it("renders every open chat column at narrow width without a temporary-hide UI", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    const third = tab("tab-third", "s-third", "Third");
    setViewportWidth(1800);
    seedDashboard({
      workspace: workspace([first, second, third]),
      selectedTabId: third.id,
      chatColumnTabIds: [first.id, second.id, third.id],
      activeChatColumn: 2,
    });
    await renderDashboard();
    expect(container.querySelectorAll("[data-dashboard-chat-column]")).toHaveLength(3);

    await act(async () => {
      setViewportWidth(1100);
      window.dispatchEvent(new Event("resize"));
    });
    expect(Array.from(container.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]")).map((column) => column.dataset.dashboardChatColumn)).toEqual([first.id, second.id, third.id]);
    expect(container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns")?.dataset.visibleColumns).toBe("3");
    expect(container.querySelector(".cmux-dashboard-chat-hidden-columns")).toBeNull();
    expect(container.querySelector("[data-dashboard-hidden-chat-column]")).toBeNull();
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, second.id, third.id]);
  });

  it("toggles a column pin from the header button next to close", async () => {
    const first = tab("tab-pin-first", "s-pin-first", "First");
    const second = tab("tab-pin-second", "s-pin-second", "Second");
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: first.id,
      chatColumnTabIds: [first.id, second.id],
    });
    await renderDashboard();
    const pin = container.querySelector<HTMLButtonElement>(`[data-dashboard-chat-column-pin='${first.id}']`)!;
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(pin.getAttribute("aria-label")).toBe("固定する");
    await act(async () => pin.click());
    expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([first.id]);
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(pin.getAttribute("aria-label")).toBe("固定を解除");
    await act(async () => pin.click());
    expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([]);
  });

  it("moves, pins, and closes the active column from dashboard-only shortcuts", async () => {
    const first = tab("tab-keycol-first", "s-keycol-first", "First");
    const second = tab("tab-keycol-second", "s-keycol-second", "Second");
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: first.id,
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 0,
    });
    await renderDashboard();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(useDashboardViewStore.getState()).toMatchObject({ activeChatColumn: 1, selectedTabId: second.id });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([second.id]);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(useDashboardViewStore.getState()).toMatchObject({
      chatColumnTabIds: [first.id],
      activeChatColumn: 0,
      selectedTabId: first.id,
      pinnedChatColumnTabIds: [],
    });
  });
});

describe("DashboardView minimap resize", () => {

  it.each([[958, 400, 382], [1100, 336, 495]])("resizes a compact minimap by pointer and keyboard at %s with saved width %s", async (width, saved, max) => {
    setViewportWidth(width);
    const item = tab("compact-resize", "s-compact-resize", "Compact resize");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    useDashboardViewStore.setState({ minimapWidth: saved });
    await renderDashboard();
    const shell = container.querySelector<HTMLElement>(".cmux-dashboard-shell")!;
    const resizer = shell.querySelector<HTMLElement>("[data-dashboard-resizer]")!;
    const start = Math.min(saved, max);
    expect(shell.dataset.dashboardCompact).toBe("true");
    expect(resizer.hasAttribute("aria-disabled")).toBe(false);
    expect(resizer.title).toBe("配置図の幅を変更");
    expect(resizer.getAttribute("aria-valuenow")).toBe(String(start));
    expect(resizer.getAttribute("aria-valuemax")).toBe(String(max));
    await act(async () => dispatchPointer(resizer, "pointerdown", 31, 650));
    await act(async () => dispatchPointer(resizer, "pointermove", 31, 680));
    expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe(`${start - 30}px`);
    expect(resizer.classList.contains("is-resizing")).toBe(true);
    await act(async () => dispatchPointer(resizer, "pointerup", 31, 680));
    expect(resizer.classList.contains("is-resizing")).toBe(false);
    for (const [key, expected] of [["ArrowLeft", start - 14], ["Home", 208], ["End", max], ["ArrowRight", max - 16]] as const) {
      await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
      expect(resizer.getAttribute("aria-valuenow")).toBe(String(expected));
      expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe(`${expected}px`);
      expect(window.localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY)).toBe(String(expected));
    }
    expect(useDashboardViewStore.getState().selectedTabId).toBe(item.id);
  });

  it("disables resizing only when the measured dashboard has no room to move", async () => {
    const item = tab("narrow", "s-narrow", "Narrow");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    useDashboardViewStore.getState().setMinimapWidth(400);
    await renderDashboard();
    const view = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    const resizer = view.querySelector<HTMLElement>("[data-dashboard-resizer]")!;
    const resizeHost = async (width: number) => {
      view.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
      await act(async () => window.dispatchEvent(new Event("resize")));
    };
    await resizeHost(784);
    expect(resizer.getAttribute("aria-disabled")).toBe("true");
    expect(resizer.title).toBe("配置図の幅を変えるには、ウィンドウを広げてください");
    expect(resizer.getAttribute("aria-valuemin")).toBe("208");
    expect(resizer.getAttribute("aria-valuemax")).toBe("208");
    await act(async () => {
      dispatchPointer(resizer, "pointerdown", 17, 650);
      dispatchPointer(resizer, "pointermove", 17, 600);
      resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(resizer.classList.contains("is-resizing")).toBe(false);
    expect(window.localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY)).toBe("400");
    await resizeHost(785);
    expect(resizer.hasAttribute("aria-disabled")).toBe(false);
    expect(resizer.getAttribute("aria-valuenow")).toBe("209");
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(window.localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY)).toBe("400");
    await resizeHost(1200);
    expect(resizer.getAttribute("aria-valuenow")).toBe("400");
    await resizeHost(785);
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(resizer.getAttribute("aria-valuenow")).toBe("208");
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(window.localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY)).toBe("209");
  });

  it.each([".cmux-dashboard-column-options",".cmux-dashboard-toolfold"])("lets Escape close the dashboard from a closed %s summary", async selector=>{
    const item=tab("esc-closed","esc-closed-session","Fictional Escape review");
    seedDashboard({workspace:workspace([item]),selectedTabId:item.id});const close=vi.fn();await renderDashboard(close);
    let menu=container.querySelector<HTMLDetailsElement>(selector);
    if(!menu){menu=document.createElement("details");menu.className="cmux-dashboard-toolfold";menu.innerHTML="<summary>Fictional tool output</summary><p>Fictional details</p>";container.querySelector(".cmux-dashboard-chat-column-body")!.append(menu);}
    menu.open=false;const summary=menu.querySelector("summary")!;summary.focus();
    await act(async()=>summary.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true})));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("lets Escape close the dashboard from an open transcript tool summary",async()=>{
    const item=tab("esc-tool","esc-tool-session","Fictional open tool");seedDashboard({workspace:workspace([item]),selectedTabId:item.id});const close=vi.fn();await renderDashboard(close);
    const tool=document.createElement("details");tool.className="cmux-dashboard-toolfold";tool.open=true;tool.innerHTML="<summary>Fictional tool output</summary><p>Fictional detail</p>";container.querySelector(".cmux-dashboard-chat-column-body")!.append(tool);
    await act(async()=>tool.querySelector("summary")!.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true})));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("returns via the named arrow and keeps display options keyboard accessible", async () => {
    const item = tab("toolbar", "s-toolbar", "Toolbar");
    const close = vi.fn();
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard(close);
    const toolbar = container.querySelector(".cmux-dashboard-toolbar")!;
    const back = toolbar.querySelector<HTMLButtonElement>(":scope > button")!;
    const menu = toolbar.querySelector("details")!;
    const summary = menu.querySelector("summary")!;
    expect(back.title).toBe(dashboardStrings.backToSession);
    expect(back.getAttribute("aria-label")).toBe(dashboardStrings.backToSession);
    expect(back.querySelector("svg[aria-hidden=true]")).not.toBeNull();
    expect(summary.querySelector("svg[aria-hidden=true]")).not.toBeNull();
    expect(summary.textContent).toBe("");
    await act(async () => { summary.click(); });
    expect(menu.open).toBe(true);
    await act(async () => { summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(close).not.toHaveBeenCalled();
    await act(async () => { back.click(); });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps watch status outside the named conversation-limit group",async()=>{
    const item=tab("limit-names","limit-names-session","Fictional named limits");seedDashboard({workspace:workspace([item]),selectedTabId:item.id});await renderDashboard();
    const summary=container.querySelector<HTMLDetailsElement>(".cmux-dashboard-column-options")!.querySelector("summary")!;
    expect(summary.getAttribute("aria-label")).toBe("表示");expect(summary.title).toBe("表示");
    const group=container.querySelector(".cmux-dashboard-column-choice-group")!;
    expect(group.querySelectorAll("button")).toHaveLength(5);
    for(const button of group.querySelectorAll("button"))expect(button.getAttribute("aria-label")).toBe(`会話を ${button.textContent} 件まで`);
    const watch=container.querySelector("[data-watch-status]");
    expect(watch).not.toBeNull();
    expect(group.contains(watch)).toBe(false);
  });

  it("drags the separator within its lower and readable-chat upper bounds", async () => {
    setViewportWidth(1200);
    const item = tab("tab-resize", "s-resize", "Resize target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();

    const resizer = container.querySelector<HTMLElement>("[data-dashboard-resizer='true']")!;
    const shell = container.querySelector<HTMLElement>(".cmux-dashboard-shell")!;
    const maximum = dashboardMinimapMaxWidth(1200);
    expect(resizer.getAttribute("aria-valuenow")).toBe(String(DASHBOARD_MINIMAP_DEFAULT_WIDTH));

    await act(async () => dispatchPointer(resizer, "pointerdown", 1, 600));
    expect(resizer.classList.contains("is-resizing")).toBe(true);
    await act(async () => dispatchPointer(resizer, "pointermove", 1, 0));
    expect(useDashboardViewStore.getState().minimapWidth).toBe(maximum);
    expect(resizer.getAttribute("aria-valuenow")).toBe(String(maximum));

    await act(async () => dispatchPointer(resizer, "pointermove", 1, 1200));
    expect(useDashboardViewStore.getState().minimapWidth).toBe(DASHBOARD_MINIMAP_MIN_WIDTH);
    expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe(`${DASHBOARD_MINIMAP_MIN_WIDTH}px`);
    await act(async () => dispatchPointer(resizer, "pointerup", 1, 1200));
    expect(resizer.classList.contains("is-resizing")).toBe(false);
  });

  it("resizes from the keyboard without changing the selected tab", async () => {
    setViewportWidth(1200);
    const item = tab("tab-keyboard-resize", "s-keyboard-resize", "Keyboard resize target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();

    const resizer = container.querySelector<HTMLElement>("[data-dashboard-resizer='true']")!;
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().minimapWidth).toBe(352);
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().minimapWidth).toBe(320);
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().minimapWidth).toBe(DASHBOARD_MINIMAP_MIN_WIDTH);
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().minimapWidth).toBe(dashboardMinimapMaxWidth(1200));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(item.id);
  });

  it("keeps the responsive splitter value within its accessible range", async () => {
    setViewportWidth(958);
    const item = tab("compact-range", "compact-range-session", "Fictional compact target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();
    const resizer = container.querySelector<HTMLElement>("[data-dashboard-resizer='true']")!;
    expect(Number(resizer.getAttribute("aria-valuenow"))).toBe(208);
    expect(Number(resizer.getAttribute("aria-valuemin"))).toBe(208);
    expect(Number(resizer.getAttribute("aria-valuemax"))).toBe(382);
    expect(useDashboardViewStore.getState().minimapWidth).toBeNull();
    await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(resizer.getAttribute("aria-valuenow")).toBe("224");
  });

  it("keeps a restored wide preference within the accessible range without rewriting it", async () => {
    setViewportWidth(2000);
    const item = tab("restored-range", "restored-range-session", "Fictional restored target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    useDashboardViewStore.setState({ minimapWidth: 1000 });
    await renderDashboard();
    const resizer = container.querySelector<HTMLElement>("[data-dashboard-resizer='true']")!;
    expect(Number(resizer.getAttribute("aria-valuenow"))).toBe(900);
    expect(Number(resizer.getAttribute("aria-valuemax"))).toBe(900);
    expect(useDashboardViewStore.getState().minimapWidth).toBe(1000);
  });

  it("keeps named menu keyboard events out of dashboard-wide navigation", async () => {
    const item = tab("menu-keys", "menu-keys-session", "Fictional menu target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();
    const menu = container.querySelector<HTMLDetailsElement>(".cmux-dashboard-column-options")!;
    const summary = menu.querySelector("summary")!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    summary.focus();
    await act(async () => summary.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(false);
    expect(useDashboardViewStore.getState().open).toBe(true);
    await act(async () => summary.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    expect(menu.open).toBe(true);
    expect(document.activeElement?.getAttribute("data-dashboard-column-limit")).toBe("1");
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })));
    const last = document.activeElement as HTMLButtonElement;
    expect(last.getAttribute("data-dashboard-column-limit")).toBe("5");
    await act(async () => last.click());
    expect(useDashboardViewStore.getState().chatColumnLimit).toBe(5);
    await act(async () => useDashboardViewStore.getState().setQuery("Fictional"));
    await act(async () => last.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(useDashboardViewStore.getState().query).toBe("Fictional");
    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(useDashboardViewStore.getState().selectedTabId).toBe(item.id);
  });

  it("navigates enabled actions across the open column's portal and keeps its search on Escape", async () => {
    const item = tab("column-keys", "s-column-keys", "Fictional column");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    const items = ["First", "Second"].map((text, i) => ({
      occurrenceId: `g:${i}`, sourceStart: String(i * 100), sourceEnd: String((i + 1) * 100),
      slot: 0, kind: "user", timestamp: NOW + i, text, bodyRef: null, callId: null, tool: null, target: null, aliases: [],
    }));
    mocks.invoke.mockImplementation(async (command: string) => command === "open_transcript_history" ? {
      readerId: item.sessionId, sourceGeneration: "g", snapshotEnd: "200", items, olderCursor: null, newerCursor: "tail",
      latestCursor: "latest", scanContinuation: null, reachedStart: true, reachedFence: true, diagnostics: [],
    } : null);
    await renderDashboard();
    const column = stubChatColumnGeometry([{ left: 0, right: 420 }]);
    await act(async () => useDashboardViewStore.getState().setQuery("Fictional"));
    const toggle = column.querySelector<HTMLButtonElement>(".cmux-dashboard-more button")!;
    const [first, previous, next] = column.querySelectorAll<HTMLButtonElement>(".cmux-dashboard-chat-navigation button");
    const pin = column.querySelector<HTMLButtonElement>("[data-dashboard-chat-column-pin]")!;
    const last = column.querySelector<HTMLButtonElement>("[data-dashboard-tab-close]")!;
    const press = async (key: string, init?: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      await act(async () => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };

    await act(async () => { toggle.focus(); toggle.click(); });
    await act(async () => previous.focus());
    expect(document.activeElement).toBe(previous);
    expect(next.disabled).toBe(true);
    expect(await press("Home")).toBe(true);
    expect(document.activeElement).toBe(first);
    await press("ArrowDown");
    expect(document.activeElement).toBe(previous);
    await press("ArrowDown");
    expect(document.activeElement).toBe(pin);
    await press("ArrowUp");
    expect(document.activeElement).toBe(previous);
    await press("End");
    expect(document.activeElement).toBe(last);
    await press("ArrowDown");
    expect(document.activeElement).toBe(first);
    expect(await press("Tab")).toBe(false);
    expect(await press("End", { ctrlKey: true })).toBe(false);
    await press("Escape");
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(useDashboardViewStore.getState().query).toBe("Fictional");
    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(await press("ArrowDown")).toBe(false);
  });

  it("clears the search with Escape on a direct header action", async () => {
    const item = tab("header-keys", "header-keys-session", "Fictional header target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    const close = vi.fn();
    await renderDashboard(close);
    const pin = container.querySelector<HTMLButtonElement>("[data-dashboard-chat-column-pin]")!;
    await act(async () => useDashboardViewStore.getState().setQuery("Fictional"));
    pin.focus();
    await act(async () => pin.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(close).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState().query).toBe("");
  });

  it("persists the width across overlay remounts and keeps all three content panes", async () => {
    setViewportWidth(1200);
    const item = tab("tab-remount-resize", "s-remount-resize", "Remount target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    useDashboardViewStore.getState().setMinimapWidth(400);
    await renderDashboard();
    expect(window.localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY)).toBe("400");
    expect(container.querySelector<HTMLElement>(".cmux-dashboard-shell")?.style.getPropertyValue("--dashboard-minimap-width")).toBe("400px");

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderDashboard();

    const shell = container.querySelector<HTMLElement>(".cmux-dashboard-shell")!;
    expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe("400px");
    expect(shell.querySelector(".cmux-dash-list")).not.toBeNull();
    expect(shell.querySelector("[data-dashboard-center='true']")).not.toBeNull();
    expect(shell.querySelector(".cmux-dashboard-right-pane")).not.toBeNull();
    expect(shell.querySelector(`[data-minimap-tab='${item.id}']`)).not.toBeNull();
  });
});

describe("DashboardView multi-open columns", () => {
  it("focuses the same tab from the list after the minimap opened it, without closing the column", async () => {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id });
    await renderDashboard();

    await act(async () => container.querySelector<HTMLElement>(`[data-minimap-tab='${second.id}']`)?.click());
    expect(useDashboardViewStore.getState()).toMatchObject({
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
      selectedTabId: second.id,
    });

    await act(async () => container.querySelector<HTMLElement>(`[data-dashboard-chat-column='${first.id}'] > header`)?.click());
    expect(useDashboardViewStore.getState().activeChatColumn).toBe(0);

    await act(async () => container.querySelector<HTMLElement>(`[data-dashboard-row='${second.id}']`)?.click());
    expect(useDashboardViewStore.getState()).toMatchObject({
      chatColumnTabIds: [first.id, second.id],
      activeChatColumn: 1,
      selectedTabId: second.id,
    });
    expect(container.querySelector(`[data-dashboard-chat-column='${first.id}']`)).not.toBeNull();
    expect(container.querySelector(`[data-dashboard-chat-column='${second.id}']`)).not.toBeNull();
    expect(container.querySelector<HTMLElement>(`[data-dashboard-row='${second.id}']`)?.dataset.dashboardActive).toBe("true");
    expect(container.querySelector<HTMLElement>(`[data-dashboard-row='${first.id}']`)?.dataset.dashboardOpen).toBe("true");
  });

  it("passes complete automatic titles to the draft checker for the active tab and read-ahead", async () => {
    const [active, ahead] = ["active", "ahead"].map(name => ({
      ...tab(name, "s-" + name, ""),
      displayName: name.repeat(12) + " creds: {password: *toy}",
      displayNameSource: "auto" as const,
    }));
    seedDashboard({ workspace: workspace([active, ahead]), selectedTabId: active.id });
    for (const item of [active, ahead]) expect(getTabDisplayLabel(item)).not.toContain("toy");
    await renderDashboard();
    expect(mocks.observeActiveSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: active.sessionId, tabLabel: active.displayName,
    }));
    expect(mocks.observeAheadSessions).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ sessionId: ahead.sessionId, tabLabel: ahead.displayName }),
    ]));
  });

  it("opens a stopped plan from the attention column and resumes its saved version", async () => {
    const first = tab("tab-first", "s-first", "First");
    const plan = { workOrderId: "previous", planVersion: 2, goal: "図をまとめる", sealedAt: NOW - 500 };
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === "workorder_preview" && (args as { id?: string | null })?.id === null) return [plan];
      if (command === "workorder_go") return { sealed: "alreadySealed", spawnRequestId: "previous:2:b:spawn" };
      return invoke(command, args);
    });
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id });
    await renderDashboard();
    await act(async () => container.querySelector<HTMLButtonElement>("[data-attention-nav='true']")!.click());

    const column = container.querySelector<HTMLElement>("[data-dashboard-inbox-column='true']")!;
    const resume = column.querySelector<HTMLButtonElement>('[aria-label="「図をまとめる」を再開"]')!;
    expect(mocks.invoke.mock.calls.some(([name]) => name === "workorder_go")).toBe(false);
    await act(async () => resume.click());
    expect(mocks.invoke).toHaveBeenCalledWith("workorder_go", { id: plan.workOrderId, resumeVersion: plan.planVersion });
    expect(mocks.invoke.mock.calls.some(([name]) => name === "workorder_create_draft")).toBe(false);
    expect(column.textContent).toContain("次の作業の起動を依頼しました");
  });

  it("shows each received child report once and sends an inbox reply without an AI summary", async () => {
    const first = tab("child-first", "s-child-first", "設計");
    const second = tab("child-second", "s-child-second", "実装");
    const aiEnabled = useAiSettingsStore.getState().aiEnabled;
    const replyDraftSuggestionsEnabled = useSettingsStore.getState().replyDraftSuggestionsEnabled;
    useAiSettingsStore.setState({ aiEnabled: true });
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    useComposerStore.getState().clearDraft(DASHBOARD_INBOX_COLUMN_ID);
    useComposerStore.getState().clearMentionTokens(DASHBOARD_INBOX_COLUMN_ID);
    mocks.handleSocketCommand.mockClear().mockResolvedValue({ confirmed: true });
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: first.id,
      chatColumnTabIds: [first.id, DASHBOARD_INBOX_COLUMN_ID], activeChatColumn: 1 });
    try {
      await renderDashboard();
      const inbox = container.querySelector<HTMLElement>('[data-dashboard-chat-column="' + DASHBOARD_INBOX_COLUMN_ID + '"]')!;
      const field = inbox.querySelector<HTMLTextAreaElement>("textarea.cmux-dashboard-composer-input")!;
      const type = async (text: string) => act(async () => {
        field.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
        field.setSelectionRange(text.length, text.length);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const mention = async (label: string) => {
        await type("@" + label);
        await act(async () => {
          field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        });
      };
      const send = async (text: string) => {
        await type(text);
        await act(async () => inbox.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!.click());
      };
      await mention("設計");
      await mention("実装");
      await send("確認してください");
      expect(inbox.querySelector('[aria-label="報告"]')).toBeNull();
      const reports = [first, second].map(child => brief({
        ptySessionId: child.sessionId, operationalState: "ended", updatedAt: NOW + 1,
      }));
      await act(async () => {
        useReportInboxStore.getState().ingestLiveBriefs(reports);
        useReportInboxStore.getState().ingestLiveBriefs(reports);
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect([...inbox.querySelectorAll('[aria-label="報告"] li')].map(row => row.textContent)).toEqual([
        expect.stringMatching(/設計.*応答が終わり/), expect.stringMatching(/実装.*応答が終わり/),
      ]);
      await mention("設計");
      await mention("実装");
      await send("もう一度確認してください");
      expect(inbox.querySelectorAll('[aria-label="報告"] li')).toHaveLength(2);
      const repeated = reports.map(report => ({
        ...report, briefRevision: report.briefRevision + 1, lastEventAt: Date.now() + 1, updatedAt: Date.now() + 1,
      }));
      await act(async () => {
        useReportInboxStore.getState().ingestLiveBriefs(repeated);
        useReportInboxStore.getState().ingestLiveBriefs(repeated);
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect([...inbox.querySelectorAll('[aria-label="報告"] li strong')].map(row => row.textContent))
        .toEqual(["設計", "実装", "設計", "実装"]);
      await mention("実装");
      await send("続けてください");
      expect(mocks.handleSocketCommand.mock.calls.filter(([cmd]) => cmd === "pane.send_text")).toEqual([
        ["pane.send_text", { sessionId: first.sessionId, text: "確認してください", enter: true }],
        ["pane.send_text", { sessionId: second.sessionId, text: "確認してください", enter: true }],
        ["pane.send_text", { sessionId: first.sessionId, text: "もう一度確認してください", enter: true }],
        ["pane.send_text", { sessionId: second.sessionId, text: "もう一度確認してください", enter: true }],
        ["pane.send_text", { sessionId: second.sessionId, text: "続けてください", enter: true }],
      ]);
      expect(field.value).toBe("");
      expect(mocks.invoke).not.toHaveBeenCalledWith("run_next_action_judge", expect.objectContaining({ purpose: "report-summary" }));
    } finally {
      await act(async () => {
        useSettingsStore.setState({ replyDraftSuggestionsEnabled });
        useAiSettingsStore.setState({ aiEnabled });
      });
    }
  });

  it("renders the attention column beside a chat column", async () => {
    const { DASHBOARD_INBOX_COLUMN_ID } = await import("../../src/stores/dashboardViewStore");
    const first = tab("tab-first", "s-first", "First");
    seedDashboard({ workspace: workspace([first]), selectedTabId: first.id });
    await renderDashboard();

    await act(async () => container.querySelector<HTMLButtonElement>("[data-attention-nav='true']")?.click());

    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([first.id, DASHBOARD_INBOX_COLUMN_ID]);
    expect(container.querySelector(`[data-dashboard-chat-column='${first.id}']`)).not.toBeNull();
    expect(container.querySelector(`[data-dashboard-chat-column='${DASHBOARD_INBOX_COLUMN_ID}']`)).not.toBeNull();
    const inboxColumn = container.querySelector<HTMLElement>("[data-dashboard-inbox-column='true']");
    expect(inboxColumn).not.toBeNull();
    expect(inboxColumn?.querySelector("[data-attention-cards='true']")).not.toBeNull();
    expect(container.querySelector("[aria-label='気づき']")).not.toBeNull();
    // 報告インボックス (供給 0 件のままだった欄) は 2026-09-16 に外した。
    expect(container.querySelector("[data-report-inbox-nav]")).toBeNull();
    expect(container.textContent).not.toContain("報告インボックス");
    expect(mocks.attentionCards.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      sessionLabel: expect.any(Function),
      openCardSession: expect.any(Function),
      openSession: expect.any(Function),
      answerQuestion: expect.any(Function),
      retryWorkItem: expect.any(Function),
      openWorkOrder: expect.any(Function),
    }));
  });

  it("passes an equal-width column count for 4 and 5 visible columns", async () => {
    const tabs = [1, 2, 3, 4, 5].map((index) => tab(`tab-${index}`, `s-${index}`, `Session ${index}`));
    seedDashboard({
      workspace: workspace(tabs),
      selectedTabId: tabs[0].id,
      chatColumnTabIds: tabs.slice(0, 4).map((item) => item.id),
      activeChatColumn: 0,
    });
    await act(async () => useDashboardViewStore.getState().setChatColumnLimit(5));
    await renderDashboard();

    const four = container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns");
    expect(four?.dataset.visibleColumns).toBe("4");
    expect(four?.style.getPropertyValue("--dashboard-chat-columns")).toBe("4");

    await act(async () => useDashboardViewStore.getState().toggleChatColumn(tabs[4].id));
    const five = container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns");
    expect(five?.dataset.visibleColumns).toBe("5");
    expect(five?.style.getPropertyValue("--dashboard-chat-columns")).toBe("5");
  });
});

describe("DashboardView compact minimap and independent side panels", () => {
  it("mirrors the list button and keeps native keyboard activation and focus", async () => {
    setViewportWidth(900);
    const item = tab("tab-map", "s-map", "Toggle map");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    useDashboardViewStore.getState().setMinimapWidth(300);
    const close = vi.fn();
    await renderDashboard(close);
    const shell = container.querySelector<HTMLElement>(".cmux-dashboard-shell")!;
    const list = shell.querySelector<HTMLButtonElement>("[data-session-list-toggle]")!;
    const toggle = shell.querySelector<HTMLButtonElement>(".cmux-dashboard-layout-heading [data-minimap-toggle]")!;
    expect(toggle).not.toBeNull();
    expect(toggle.className).toBe(list.className);
    expect(toggle.title).toBe("配置図を閉じる");
    expect(toggle.getAttribute("aria-label")).toBe(toggle.title);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(shell.dataset.dashboardCompact).toBe("true");

    // jsdom does not synthesize the browser's click after an unhandled key.
    toggle.focus();
    const activate = async (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => toggle.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await act(async () => toggle.click());
      expect(document.activeElement).toBe(toggle);
    };
    await activate("Enter");
    expect(toggle.title).toBe("配置図を開く");
    expect(toggle.getAttribute("aria-label")).toBe(toggle.title);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(shell.dataset.minimapCollapsed).toBe("true");
    expect(shell.dataset.dashboardCompact).toBe("false");
    expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe("32px");
    expect(shell.style.getPropertyValue("--dashboard-session-list-width")).toBe("256px");
    expect(shell.querySelector("[data-dashboard-resizer], .cmux-minimap-stack, .cmux-minimap-footer")).toBeNull();
    expect(localStorage.getItem(DASHBOARD_MINIMAP_COLLAPSED_STORAGE_KEY)).toBe("true");
    expect(localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY)).toBe("300");
    await act(async () => list.click());
    expect(shell.style.getPropertyValue("--dashboard-session-list-width")).toBe("32px");
    expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe("32px");
    toggle.focus();
    await activate(" ");
    expect(shell.style.getPropertyValue("--dashboard-minimap-width")).toBe("300px");
    expect(shell.querySelector("[data-dashboard-resizer]")?.getAttribute("aria-valuenow")).toBe("300");
    expect(shell.querySelector("[data-minimap-tab='tab-map']")).not.toBeNull();
    expect(localStorage.getItem(DASHBOARD_MINIMAP_COLLAPSED_STORAGE_KEY)).toBe("false");
    expect(useDashboardViewStore.getState()).toMatchObject({ selectedTabId: item.id, sessionListCollapsed: true });
    expect(close).not.toHaveBeenCalled();
  });

  it("lets Tab reach the toggle from the splitter even with urgent tabs and follows the active chat", async () => {
    setViewportWidth(958);
    const first = tab("first-map", "first-map-session", "First");
    const second = tab("second-map", "second-map-session", "Second");
    seedDashboard({
      workspace: workspace([first, second]), selectedTabId: second.id,
      chatColumnTabIds: [first.id, second.id], activeChatColumn: 1,
      seats: { [first.sessionId]: sampleSeat("needs_answer") },
      attention: { [first.sessionId]: inputAttention(first.sessionId, 1) },
    });
    useSessionAttentionStore.setState({
      statusSignalsBySession: { [first.sessionId]: {
        activity: "idle", health: "fresh", lastMonitorAt: NOW, lastEvidenceAt: NOW,
        lastOutputAt: NOW, processStartedAt: NOW - 1000,
      } },
    });
    await renderDashboard();
    expect(container.querySelector("[data-attention-nav]")?.getAttribute("aria-label")).toContain("1件");
    const handle = container.querySelector<HTMLElement>("[data-dashboard-resizer]")!;
    const next = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => handle.dispatchEvent(next));
    expect(next.defaultPrevented).toBe(false);
    const columns = container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns")!;
    const active = columns.querySelector<HTMLElement>("[data-dashboard-chat-column='second-map']")!;
    columns.scrollLeft = 534;
    Object.defineProperty(active, "offsetLeft", { configurable: true, value: 670 });
    await act(async () => container.querySelector<HTMLButtonElement>("[data-minimap-toggle]")!.click());
    expect(columns.scrollLeft).toBe(670);
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
  });

  it("finds a fresh request on Tab during a read failure without restoring the old question card", async () => {
    const first = tab("failed-read", "failed-read-session", "Request");
    const second = tab("current", "other-session", "Current");
    const sid = first.sessionId;
    seedDashboard({ workspace: workspace([first, second]), selectedTabId: second.id, chatColumnTabIds: [first.id, second.id], activeChatColumn: 1,
      seats: { [sid]: sampleSeat("needs_answer") },
      attention: { [sid]: { ...inputAttention(sid, 1), stateSince: NOW, sessionEpoch: 1 } },
      briefs: [brief({ ptySessionId: sid, telemetryHealth: "ended", telemetryDetail: "readFailed" })] });
    useSessionAttentionStore.setState({ statusSignalsBySession: { [sid]: { activity: "idle", health: "fresh", lastMonitorAt: NOW,
      lastEvidenceAt: NOW, lastOutputAt: NOW, processStartedAt: NOW - 1000 } } });
    await renderDashboard();
    expect(container.querySelector("[data-dashboard-row='failed-read']")?.getAttribute("data-dashboard-state")).toBe("needsHuman");
    const view = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    await act(async () => { view.focus(); view.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
    expect(container.querySelector("[data-dashboard-chat-column='failed-read'] .cmux-dashboard-qcard-other")).toBeNull();
  });

  it("lets Shift+Tab reopen the collapsed map without losing urgent Tab navigation", async () => {
    const first = tab("map-urgent", "map-question", "Waiting");
    const second = tab("map-selected", "map-current", "Selected");
    seedDashboard({
      workspace: workspace([first, second]), selectedTabId: second.id,
      seats: { [first.sessionId]: sampleSeat("needs_answer") },
      attention: { [first.sessionId]: inputAttention(first.sessionId, 1) },
    });
    useSessionAttentionStore.setState({
      statusSignalsBySession: { [first.sessionId]: {
        activity: "idle", health: "fresh", lastMonitorAt: NOW, lastEvidenceAt: NOW,
        lastOutputAt: NOW, processStartedAt: NOW - 1000,
      } },
    });
    useDashboardViewStore.setState({ minimapCollapsed: true });
    await renderDashboard();
    const view = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    const toggle = view.querySelector<HTMLButtonElement>("[data-minimap-toggle]")!;
    expect(view.querySelector("[data-dashboard-resizer]")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    view.focus();
    const reverse = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => view.dispatchEvent(reverse));
    expect(document.activeElement).toBe(toggle);
    expect(reverse.defaultPrevented).toBe(true);
    expect(useDashboardViewStore.getState().selectedTabId).toBe(second.id);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => toggle.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(false);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    view.focus();
    await act(async () => view.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
    expect(useDashboardViewStore.getState().selectedTabId).toBe(first.id);
  });

  it("drops an unfinished drag when collapsed and restores only the previous width", async () => {
    const item = tab("tab-rail", "s-rail", "Minimap rail");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();
    const handle = container.querySelector<HTMLElement>("[data-dashboard-resizer]")!;
    const toggle = container.querySelector<HTMLButtonElement>("[data-minimap-toggle]")!;
    await act(async () => dispatchPointer(handle, "pointerdown", 3, 600));
    await act(async () => dispatchPointer(handle, "pointermove", 3, 560));
    await act(async () => toggle.click());
    expect(container.querySelector("[data-dashboard-resizer]")).toBeNull();
    await act(async () => toggle.click());
    const restored = container.querySelector<HTMLElement>("[data-dashboard-resizer]")!;
    expect(restored.classList.contains("is-resizing")).toBe(false);
    await act(async () => dispatchPointer(restored, "pointermove", 3, 500));
    expect(restored.getAttribute("aria-valuenow")).toBe("376");
  });
});

describe("DashboardView session list collapse", () => {
  it("toggles data-list-collapsed and persists the rail state", async () => {
    const item = tab("tab-collapse", "s-collapse", "Collapse target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    await renderDashboard();

    const shell = () => container.querySelector<HTMLElement>(".cmux-dashboard-shell")!;
    expect(shell().getAttribute("data-list-collapsed")).toBe("false");
    expect(shell().style.getPropertyValue("--dashboard-session-list-width")).toBe("256px");
    expect(container.querySelector(".cmux-dash-list")).not.toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>("[data-session-list-toggle='true']")?.click());
    expect(shell().getAttribute("data-list-collapsed")).toBe("true");
    expect(shell().style.getPropertyValue("--dashboard-session-list-width")).toBe("32px");
    expect(window.localStorage.getItem(DASHBOARD_SESSION_LIST_COLLAPSED_STORAGE_KEY)).toBe("true");
    expect(useDashboardViewStore.getState().sessionListCollapsed).toBe(true);
    expect(container.querySelector(".cmux-dash-list")?.getAttribute("data-collapsed")).toBe("true");

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderDashboard();
    expect(container.querySelector<HTMLElement>(".cmux-dashboard-shell")?.getAttribute("data-list-collapsed")).toBe("true");
    expect(window.localStorage.getItem(DASHBOARD_SESSION_LIST_COLLAPSED_STORAGE_KEY)).toBe("true");
  });

  it("keeps the attention nav while collapsed", async () => {
    const target = tab("tab-attention-rail", "s-attention-rail", "Attention rail");
    seedDashboard({ workspace: workspace([target]), selectedTabId: target.id });
    await renderDashboard();

    await act(async () => container.querySelector<HTMLButtonElement>("[data-session-list-toggle='true']")?.click());
    const attentionNav = container.querySelector<HTMLButtonElement>("[data-attention-nav='true']");
    expect(attentionNav).not.toBeNull();

    await act(async () => attentionNav?.click());
    expect(useDashboardViewStore.getState().chatColumnTabIds).toContain(DASHBOARD_INBOX_COLUMN_ID);
  });

  it("expands the list and focuses search when / is pressed while collapsed", async () => {
    const item = tab("tab-slash", "s-slash", "Slash target");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id });
    useDashboardViewStore.setState({ sessionListCollapsed: true });
    await renderDashboard();

    expect(container.querySelector(".cmux-dashboard-shell")?.getAttribute("data-list-collapsed")).toBe("true");
    const region = container.querySelector<HTMLElement>("[role='region']");
    await act(async () => {
      region?.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    });

    expect(useDashboardViewStore.getState().sessionListCollapsed).toBe(false);
    expect(container.querySelector(".cmux-dashboard-shell")?.getAttribute("data-list-collapsed")).toBe("false");
    expect(container.querySelector<HTMLInputElement>(".cmux-dash-list-search input")).toBe(document.activeElement);
  });
});

describe("Enter in a dashboard question column", () => {
  const item = tab("answer-column", "answer-session", "Answer");
  const send = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "send_intervention");
  const enter = async (field: HTMLElement) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { field.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  };
  const setup = async (ended = false) => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (cmd: string, args: unknown) => cmd === "send_intervention" ? { type: "confirmed" } : base(cmd, args));
    mocks.handleSocketCommand.mockClear();
    mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
    useComposerStore.setState({ draftBySession: {}, commandKindBySession: {}, questionGuardBySession: {} });
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id, chatColumnTabIds: [item.id], activeChatColumn: 0,
      seats: { [item.sessionId]: sampleSeat(ended ? "stopped" : "idle") },
      briefs: [brief({ ptySessionId: item.sessionId, operationalState: ended ? "ended" : "running",
        telemetryHealth: ended ? "ended" : "live", pendingPrompt: null, pendingInputKind: null, pendingOptions: [],
        promptEventId: null, promptHash: null })] });
    if (ended) useLiveBriefStore.setState({ eventsBySession: { [item.sessionId]: [{
      eventId: "old", sourceRevision: 1, occurredAt: NOW, sourceByteStart: 0, sourceByteEnd: 1,
      kind: { type: "question", provider_call_id: "old", prompt_event_id: "old", prompt: "Previous question", kind: "freeText", options: [] },
    }] } });
    await renderDashboard();
    const field = container.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer textarea")!;
    await act(async () => field.focus());
    return field;
  };
  const ask = async (id = "q") => act(async () => {
    publishSeat(item.sessionId, sampleSeat("needs_answer"));
    useLiveBriefStore.setState({ briefsBySession: {
      [item.sessionId]: brief({ ptySessionId: item.sessionId, promptEventId: id, pendingInputKind: "freeText" }),
    } });
  });
  const type = async (text: string) => act(async () => useComposerStore.getState().setDraft(item.sessionId, text));
  const other = async () => act(async () => {
    const button = container.querySelector<HTMLButtonElement>(".cmux-dashboard-qcard-other");
    // A question without an identity has no card. An answer may already have been begun for it.
    if (button) button.click();
    else useComposerStore.getState().beginAnswer(item.sessionId, useLiveBriefStore.getState().briefsBySession[item.sessionId]);
    vi.advanceTimersByTime(50);
  });
  const resolved = () => brief({ ptySessionId: item.sessionId, operationalState: "running", pendingInputKind: null,
    pendingPrompt: null, pendingOptions: [], promptEventId: null, promptHash: null, ptyInputRevision: 2, briefRevision: 2 });
  const publish = async (next?: LiveSessionBrief) => act(async () => {
    publishSeat(item.sessionId, sampleSeat("idle"));
    useLiveBriefStore.setState({ briefsBySession: next ? { [item.sessionId]: next } : {} });
  });
  it("reopens a column without a warning and sends once after an empty answer and a switch", async () => {
    await setup();
    await ask();
    await other();
    expect(useComposerStore.getState().commandKindBySession[item.sessionId]).toBe("answer-forward");
    await act(async () => root.render(null));
    await publish(resolved());
    await publish({ ...resolved(), agentSessionId: "B" });
    await renderDashboard();
    const field = container.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer textarea")!;
    expect(field.value).toBe("");
    expect(container.textContent).not.toContain("会話が替わりました");
    expect(container.querySelector('[aria-label="通常の文に戻す"]')).toBeNull();
    await type("task B");
    await enter(field);
    const writes = mocks.handleSocketCommand.mock.calls.filter(([command]) => command === "pane.send_text");
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toMatchObject({ sessionId: item.sessionId, text: expect.stringContaining("task B"), enter: true });
    expect(send()).toHaveLength(0);
  });

  it("keeps an image-only answer guarded across a conversation switch", async () => {
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:fixture"; }
      static revokeObjectURL() {}
    });
    const field = await setup();
    await ask();
    await other();
    const image = new File(["fixture"], "example.png", { type: "image/png" });
    const store = useComposerStore.getState();
    try {
      await act(async () => store.setDashboardImages(item.sessionId, [image]));
      await publish({ ...resolved(), agentSessionId: "B" });
      expect(container.querySelector('[aria-label="通常の文に戻す"]')).not.toBeNull();
      await type("caption");
      await enter(field);
      expect(useComposerStore.getState().dashboardImagesBySession[item.sessionId]).toEqual([image]);
      expect(field.value).toBe("caption");
      expect(mocks.invoke).not.toHaveBeenCalledWith("save_dashboard_attachment", expect.anything());
      expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
      expect(send()).toHaveLength(0);
    } finally {
      await act(async () => store.setDashboardImages(item.sessionId, []));
    }
  });

  it.each(["agentSessionId", "agentKind", "no prompt id"])("holds an answer across a conversation switch: %s", async change => {
    const field = await setup();
    await ask(change === "no prompt id" ? "" : "q");
    await other();
    await type("前の質問への回答");
    const replacement = { ...resolved(), ...(change === "agentKind" ? { agentKind: "claude" } : { agentSessionId: "another-session" }) };
    await publish(replacement);
    await enter(field);
    await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!.click());
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    expect(send()).toHaveLength(0);
    expect(field.value).toBe("前の質問への回答");
    expect(useComposerStore.getState().commandKindBySession[item.sessionId]).toBe("answer-forward");
    const release = container.querySelector<HTMLButtonElement>('[aria-label="通常の文に戻す"]')!;
    expect(release).not.toBeNull();
    await act(async () => release.click());
    expect(field.value).toBe("前の質問への回答");
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    await enter(field);
    expect(mocks.handleSocketCommand.mock.calls.filter(([cmd]) => cmd === "pane.send_text")).toHaveLength(1);
  });

  it("sends the next instruction once after Other and a choice in the column", async () => {
    const field = await setup();
    await type("earlier");
    await ask();
    await enter(field);
    expect(send()).toHaveLength(0);
    await other();
    expect(useComposerStore.getState().questionGuardBySession[item.sessionId]?.questionId).toBe("q");
    expect(container.querySelector(".cmux-dashboard-composer-note")?.textContent ?? "").not.toContain("入力欄を選び直");
    await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-qcard-option")!.click());
    expect(send()[0][1].action).toEqual({ type: "choose", optionId: "yes" });
    await publish(resolved());
    expect(field.value).toBe("earlier");
    await type("next task");
    await enter(field);
    const sends = mocks.handleSocketCommand.mock.calls.filter(([cmd]) => cmd === "pane.send_text");
    expect(sends).toHaveLength(1);
    expect(sends[0][1]).toMatchObject({ sessionId: item.sessionId, text: expect.stringContaining("next task"), enter: true });
    expect(send()).toHaveLength(1);
    expect(field.value).toBe("");
  });
  it("keeps the draft, attachment and mentions when only the answer mode ends", async () => {
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:fixture"; }
      static revokeObjectURL() {}
    });
    const field = await setup();
    const id = item.sessionId;
    const image = new File(["fixture"], "example.png", { type: "image/png" });
    await ask();
    await other();
    await act(async () => {
      const store = useComposerStore.getState();
      store.setDraft(id, "draft");
      store.setDashboardImages(id, [image]);
      store.addMentionToken(id, { kind: "session", logicalSessionId: item.id, sessionId: id, labelSnapshot: "Answer" });
    });
    try {
      await publish(resolved());
      const after = useComposerStore.getState();
      expect(after.commandKindBySession[id]).toBe("plain");
      expect(after.questionGuardBySession[id]).toBeUndefined();
      expect(field.value).toBe("draft");
      expect(after.dashboardImagesBySession[id]).toEqual([image]);
      expect(after.mentionTokensBySession[id]?.[0].sessionId).toBe(id);
      expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    } finally {
      await act(async () => {
        useComposerStore.getState().setDashboardImages(id, []);
        useComposerStore.getState().clearMentionTokens(id);
      });
    }
  });
  it("keeps an answer guarded during a missing binding, failed read and replacement question", async () => {
    const field = await setup();
    await ask();
    await other();
    await type("private answer");
    const old = useComposerStore.getState().questionGuardBySession[item.sessionId];
    for (const temporary of [undefined, { ...resolved(), telemetryHealth: "unavailable", telemetryDetail: "readFailed" },
      { ...resolved(), telemetryHealth: "unlinked", agentSessionId: "" }, { ...resolved(), agentSessionId: "" },
      { ...resolved(), lastSuccessfulReadAt: null }, { ...resolved(), telemetryDetail: "readFailed" }]) {
      await publish(temporary);
      await enter(field);
      expect(useComposerStore.getState().commandKindBySession[item.sessionId]).toBe("answer-forward");
      expect(useComposerStore.getState().questionGuardBySession[item.sessionId]).toBe(old);
    }
    await ask("replacement");
    await act(async () => { field.blur(); field.focus(); });
    await enter(field);
    expect(useComposerStore.getState().questionGuardBySession[item.sessionId]).toBe(old);
    expect(field.value).toBe("private answer");
    expect(send()).toHaveLength(0);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
  });
  it("guards the send button like Enter when a question arrives over a draft", async () => {
    const field = await setup();
    await type("before");
    await ask();
    const button = container.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!;
    await act(async () => button.click());
    expect(send()).toHaveLength(0);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    expect(field.value).toBe("before");
    expect(container.querySelector(".cmux-dashboard-composer-note")?.textContent).toContain("入力欄を選び直");
    await act(async () => field.click());
    await act(async () => button.click());
    expect(send()).toHaveLength(1);
    expect(field.value).toBe("");
  });

  it("protects an earlier draft across window focus, then accepts an explicit click", async () => {
    const field = await setup();
    await type("before");
    await ask();
    await type("before123");
    await act(async () => {
      field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      field.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    await enter(field);
    expect(send()).toHaveLength(0);
    expect(field.value).toBe("before123");
    expect(container.querySelector(".cmux-dashboard-composer-note")?.textContent).toContain("入力欄を選び直");
    await act(async () => field.click());
    await enter(field);
    expect(send()).toHaveLength(1);
    expect(field.value).toBe("");
  });
  it("accepts new text but protects it again on a different question until Other is chosen", async () => {
    const field = await setup();
    await ask();
    await type("first");
    await enter(field);
    expect(send()).toHaveLength(1);
    await type("another");
    await ask("q2");
    await enter(field);
    expect(send()).toHaveLength(1);
    await act(async () => { container.querySelector<HTMLButtonElement>(".cmux-dashboard-qcard-other")!.click(); vi.advanceTimersByTime(50); });
    await enter(field);
    expect(send()).toHaveLength(2);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
  });
  it("ignores unresolved events after the conversation ended", async () => {
    const field = await setup(true);
    await type("next");
    await enter(field);
    expect(send()).toHaveLength(0);
    expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", expect.objectContaining({ sessionId: item.sessionId }));
    expect(mocks.observeActiveSession).toHaveBeenLastCalledWith(expect.objectContaining({ questionActive: false }));
  });
});

describe("DashboardView AskUserQuestion screen questions", () => {
  const askTab = (id: string, sessionId: string, label: string): PaneTab => ({
    ...tab(id, sessionId, label),
    agentId: "claude",
    agentKind: "claude",
  });
  const fixtures = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../fixtures/askQuestionScreens.json"), "utf8"),
  ) as Record<"single" | "review", string[]>;

  beforeEach(() => {
    mocks.submitAskQuestionChoice.mockClear();
    mocks.submitAskQuestionReview.mockClear();
    mocks.isAskQuestionBusy.mockReturnValue(false);
    // The dashboard reads the terminals it covers. These go on showing what each test puts there.
    mocks.readPaneTail.mockRejectedValue(new Error("not drawn"));
  });
  afterEach(() => { mocks.readPaneTail.mockReset().mockResolvedValue([]); });

  it.each(["stopped", "cut"] as const)("drops the question of a CLI that is gone (%s)", async (kind) => {
    const item = askTab("gone", "ask-gone", "Request");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id, seats: { [item.sessionId]: sampleSeat("needs_answer") } });
    const terminal = await import("../../src/components/terminal/XTermWrapper");
    const mounted = vi.spyOn(terminal, "hasMountedTerminal").mockReturnValue(true);
    try {
      ingestAskQuestionLines(item.sessionId, fixtures.single, NOW);
      await renderDashboard();
      expect(useAskQuestionStore.getState().bySession[item.sessionId].screen).not.toBeNull();
      await act(async () => useSessionAttentionStore.setState({ seatBySession: { [item.sessionId]: sampleSeat(kind) } }));
      expect(useAskQuestionStore.getState().bySession[item.sessionId].screen).toBeNull();
    } finally {
      mounted.mockRestore();
    }
  });

  it("keeps a matching terminal question from submitting a draft during a read failure", async () => {
    const item = askTab("read-failure", "ask-read-failure", "Request");
    const sid = item.sessionId;
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id, chatColumnTabIds: [item.id], activeChatColumn: 0,
      seats: { [sid]: sampleSeat("needs_answer") },
      attention: { [sid]: { ...inputAttention(sid, 1), stateSince: NOW, sessionEpoch: 1 } },
      briefs: [brief({ ptySessionId: sid, agentKind: "claude", operationalState: "ended", telemetryHealth: "ended",
        telemetryDetail: "readFailed", pendingInputKind: null, pendingPrompt: null, pendingOptions: [],
        promptEventId: null, promptHash: null })] });
    useSessionAttentionStore.setState({ statusSignalsBySession: { [sid]: { activity: "idle", health: "fresh",
      lastMonitorAt: NOW, lastEvidenceAt: NOW, lastOutputAt: NOW, processStartedAt: NOW - 1000 } } });
    ingestAskQuestionLines(sid, fixtures.single, NOW, 1);
    useComposerStore.getState().setDraft(sid, "書きかけ");
    await renderDashboard();
    const column = container.querySelector<HTMLElement>("[data-dashboard-chat-column='read-failure']")!;
    expect(column.querySelector(".cmux-dashboard-qcard-prompt")).toBeNull();
    const field = column.querySelector("textarea")!;
    const button = column.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!;
    expect(field.disabled).toBe(false);
    mocks.handleSocketCommand.mockClear();
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text", expect.anything());
    expect(button.disabled).toBe(true);
    expect(field.value).toBe("書きかけ");
    expect(useComposerStore.getState().dashboardOptimisticMessagesBySession[sid]?.length ?? 0).toBe(0);
    expect(column.querySelector(".cmux-dashboard-composer-note")?.textContent).toContain("端末で回答");
    await act(async () => useSessionAttentionStore.setState({ attentionBySession: {
      [sid]: { ...inputAttention(sid, 1), stateSince: NOW, sessionEpoch: 2 },
    } }));
    expect(button.disabled).toBe(false);
  });

  it("shows a question once in the conversation and keeps other pending questions in the strip", async () => {
    const asking = askTab("tab-screen", "s-screen", "Screen session");
    const other = askTab("tab-other", "s-other", "Other session");
    seedDashboard({ workspace: workspace([asking, other]), selectedTabId: asking.id, briefs: [] });
    ingestAskQuestionLines(asking.sessionId, fixtures.single, NOW);
    ingestAskQuestionLines(other.sessionId, fixtures.single, NOW);
    await renderDashboard();
    expect(container.querySelector("[data-dashboard-question=s-screen] .cmux-dashboard-qcard-prompt")?.textContent).toBe("Which layout do you prefer?");
    expect(container.querySelectorAll(".cmux-dashboard-askchip")).toHaveLength(1);
    const chip = container.querySelector(".cmux-dashboard-askchip");
    expect(chip?.textContent).toContain("Other session");
    expect(chip?.textContent).toContain("Which layout do you prefer?");
  });

  describe("a question that was just answered", () => {
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const answer = (item: PaneTab) => act(async () => useAskQuestionStore.getState().noteAnswered(item.sessionId, `input-${item.sessionId}`));
    const seedAsking = (shown: PaneTab, asking: PaneTab[]) => seedDashboard({
      workspace: workspace([...new Set([shown, ...asking])]), selectedTabId: shown.id,
      seats: Object.fromEntries(asking.map(item => [item.sessionId, sampleSeat("needs_answer")])),
      attention: Object.fromEntries(asking.map((item, index) => [item.sessionId, inputAttention(item.sessionId, index + 1)])),
      briefs: asking.map(item => brief({ ptySessionId: item.sessionId, agentKind: "claude", pendingInputKind: "choice", pendingPrompt: "どちらにしますか？" })),
    });

    it("comes back when its own time is over, whatever was answered after it", async () => {
      const first = askTab("tab-first", "s-first", "First session"), second = askTab("tab-second", "s-second", "Second session");
      seedAsking(askTab("tab-shown", "s-shown", "Shown session"), [first, second]);
      await renderDashboard();
      const chips = () => [...container.querySelectorAll(".cmux-dashboard-askchip")].map(chip => chip.textContent!.includes("First") ? "first" : "second").sort();
      expect(chips()).toEqual(["first", "second"]);
      await answer(first);
      await pass(4_000);
      await answer(second);
      expect(chips()).toEqual([]);
      await pass(ANSWER_SETTLES_MS - 4_000);
      expect(chips()).toEqual(["first"]);
      await pass(4_000);
      expect(chips()).toEqual(["first", "second"]);
    });

    it("is not asked again over the dashboard while the record is behind", async () => {
      const asking = askTab("tab-turn", "s-turn", "Turn session");
      seedAsking(asking, [asking]);
      useDashboardViewStore.setState({ yourTurnTabId: asking.id });
      await renderDashboard();
      const prompt = () => container.querySelector(".cmux-your-turn-overlay .cmux-dashboard-qcard-prompt")?.textContent;
      expect(prompt()).toBe("どちらにしますか？");
      await answer(asking);
      expect(prompt()).toBeUndefined();
      await pass(ANSWER_SETTLES_MS);
      expect(prompt()).toBe("どちらにしますか？");
    });
  });

  it("keeps the Ask draft focused across a window switch and consumes Enter locally", async () => {
    const item = askTab("switch-window", "ask-window", "A");
    seedDashboard({ workspace: workspace([item]), selectedTabId: item.id, chatColumnTabIds: [item.id], activeChatColumn: 0 });
    await renderDashboard();
    const field = container.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer textarea")!;
    await act(async () => { field.focus(); useComposerStore.getState().setDraft(item.sessionId, "draft"); });
    await act(async () => { ingestAskQuestionLines(item.sessionId, fixtures.single, NOW); });
    await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(field.disabled).toBe(false);
    await act(async () => { field.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
    expect(document.activeElement).toBe(field);
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { field.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(field.value).toBe("draft");
    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState().selectedTabId).toBe(item.id);
  });

  it("keeps typing in the column when an Ask card appears and accepts digits only in that card", async () => {
    mocks.handleSocketCommand.mockClear();
    const a = askTab("ask-edit", "ask-editing", "A");
    seedDashboard({ workspace: workspace([a]), selectedTabId:a.id, chatColumnTabIds:[a.id], activeChatColumn:0 });
    useComposerStore.getState().setDraft(a.sessionId,"書きかけ");
    await renderDashboard();
    const field = container.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer textarea")!;
    await act(async () => field.focus());
    await act(async () => { ingestAskQuestionLines(a.sessionId,fixtures.single,NOW); });
    const card = container.querySelector<HTMLElement>(`[data-ask-question-session="${a.sessionId}"]`)!;
    expect(card).toBeTruthy();
    expect(field.disabled).toBe(false);
    expect(document.activeElement).toBe(field);
    const key = (target:HTMLElement, value:string) => { target.dispatchEvent(new KeyboardEvent("keydown",{key:value,bubbles:true,cancelable:true})); };
    await act(async () => { for (const value of ["1","2","3","Enter"]) key(field,value); });
    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
    expect(mocks.handleSocketCommand).not.toHaveBeenCalledWith("pane.send_text",expect.anything());
    expect(useDashboardViewStore.getState().selectedTabId).toBe(a.id);
    expect(field.value).toBe("書きかけ");
    await act(async () => { card.focus(); key(card,"2"); });
    expect(mocks.submitAskQuestionChoice).toHaveBeenCalledWith(a.sessionId,2);
  });

  it("does not route a global number key without focus inside the Ask card", async () => {
    const asking = askTab("tab-keys", "s-keys", "Key session");
    seedDashboard({
      workspace: workspace([asking]),
      selectedTabId: asking.id,
      seats: { [asking.sessionId]: sampleSeat("needs_answer") },
      attention: { [asking.sessionId]: inputAttention(asking.sessionId, 1) },
    });
    ingestAskQuestionLines(asking.sessionId, fixtures.single, NOW);
    await renderDashboard();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
    });
    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("does not capture AskUserQuestion digits from the cached xterm textarea", async () => {
    const asking = askTab("tab-xterm", "s-xterm", "XTerm focus session");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id });
    ingestAskQuestionLines(asking.sessionId, fixtures.single, NOW);
    await renderDashboard();
    const textarea = document.createElement("textarea");
    textarea.className = "xterm-helper-textarea";
    container.appendChild(textarea);
    textarea.focus();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
    });

    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("captures AskUserQuestion digits from the selected Ask card", async () => {
    const asking = askTab("tab-card-focus", "s-card-focus", "Card focus session");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id });
    ingestAskQuestionLines(asking.sessionId, fixtures.single, NOW);
    await renderDashboard();
    const card = document.createElement("section");
    card.dataset.askQuestionSession = asking.sessionId;
    const button = document.createElement("button");
    card.appendChild(button);
    container.appendChild(card);
    button.focus();

    await act(async () => {
      for (const held of [{ repeat: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }]) {
        button.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true, ...held }));
      }
    });
    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
    });

    expect(mocks.submitAskQuestionChoice).toHaveBeenCalledWith(asking.sessionId, 2);
  });

  it("leaves digits in the Dashboard search input untouched", async () => {
    const asking = askTab("tab-search-focus", "s-search-focus", "Search focus session");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id });
    ingestAskQuestionLines(asking.sessionId, fixtures.single, NOW);
    await renderDashboard();
    const search = container.querySelector<HTMLInputElement>(".cmux-dash-list-search input");
    search?.focus();

    await act(async () => {
      search?.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
    });

    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("does not send a second number key while the shared guard is in flight", async () => {
    const asking = askTab("tab-busy", "s-busy", "Busy session");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id });
    ingestAskQuestionLines(asking.sessionId, fixtures.single, NOW);
    mocks.isAskQuestionBusy.mockReturnValue(true);
    await renderDashboard();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true }));
    });
    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("does not route review keys unless focus is inside the Ask card", async () => {
    const asking = askTab("tab-review", "s-review", "Review session");
    seedDashboard({ workspace: workspace([asking]), selectedTabId: asking.id });
    ingestAskQuestionLines(asking.sessionId, fixtures.review, NOW);
    await renderDashboard();

    const cancel = new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true });
    const submit = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(cancel);
      document.dispatchEvent(submit);
    });

    expect(cancel.defaultPrevented).toBe(false);
    expect(submit.defaultPrevented).toBe(false);
    expect(mocks.submitAskQuestionReview).not.toHaveBeenCalled();
    expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });
});

describe("dashboard icon action accessibility", () => {
  it("names every icon-only action in the real list, minimap, chat column and column options", async () => {
    const local = tab("icon-local", "icon-session", "Icon session");
    seedDashboard({ workspace: workspace([local]), selectedTabId: local.id });
    await renderDashboard();
    const controls = [...container.querySelectorAll<HTMLButtonElement>("button, summary")];
    const iconOnly = controls.filter(control => control.querySelector("svg") && !control.textContent?.trim());
    expect(controls.length).toBeGreaterThan(8);
    expect(iconOnly.length).toBeGreaterThan(0);
    for (const control of iconOnly) {
      expect(control.getAttribute("aria-label")?.trim(), control.outerHTML).toBeTruthy();
      expect(control.getAttribute("title")?.trim(), control.outerHTML).toBeTruthy();
    }
  });
});

describe("D1R-002 compact scroll destination", () => {
  it("settles the visible column, active index, destination and mock sender together without scroll feedback", async () => {
    mocks.windowLabel = "mycmux-w1";
    setViewportWidth(640);
    const offset = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      if (!this.hasAttribute("data-dashboard-chat-column")) return 0;
      return Array.from(this.parentElement!.querySelectorAll("[data-dashboard-chat-column]")).indexOf(this) * 640;
    });
    const release = mountDetachedDashboardHost();
    try {
      const first = tab("scroll-a", "scroll-session-a", "Scroll A");
      const second = tab("scroll-b", "scroll-session-b", "Scroll B");
      mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
      seedDashboard({ workspace: workspace([first, second]), selectedTabId: second.id,
        chatColumnTabIds: [first.id, second.id], activeChatColumn: 1 });
      await renderDashboard();
      const columns = container.querySelector<HTMLElement>(".cmux-dashboard-chat-columns")!;
      expect(columns.scrollLeft).toBe(640);
      await act(async () => {
        columns.scrollLeft = 0;
        columns.dispatchEvent(new Event("scroll"));
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(useDashboardViewStore.getState()).toMatchObject({ activeChatColumn: 0, selectedTabId: first.id });
      expect(columns.querySelector<HTMLElement>("[data-dashboard-chat-column][data-active='true']")?.dataset.dashboardChatColumn).toBe(first.id);
      const textarea = columns.querySelector<HTMLTextAreaElement>("[data-dashboard-chat-column][data-active='true'] textarea")!;
      expect(textarea.getAttribute("aria-description")).toBe("送信先：Scroll A");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "for the visible column");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", { sessionId: first.sessionId, text: "for the visible column", enter: true });
      await act(async () => useDashboardViewStore.getState().setActiveChatColumn(1));
      expect(columns.scrollLeft).toBe(640);
      await act(async () => {
        columns.dispatchEvent(new Event("scroll"));
        columns.dispatchEvent(new Event("scrollend"));
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(useDashboardViewStore.getState().activeChatColumn).toBe(1);
      expect(columns.scrollLeft).toBe(640);
      await act(async () => root.render(null));
    } finally { release(); offset.mockRestore(); }
  });
});

describe("more panel inside the real dashboard root (N9 plan 1 round 3)", () => {
  // The panel is portalled into the dashboard root, outside the composer's data-livebrief-interactive
  // wrapper; its own marker keeps the root's document-level shortcuts from firing for it.
  beforeEach(() => { panelProbe.on = true; });
  afterEach(async () => {
    // The probe replaces a hook, so it may not change while the panel is drawn.
    await act(async () => root.render(null));
    panelProbe.on = false;
  });

  async function openPanel(onClose: ReturnType<typeof vi.fn>) {
    const first = tab("tab-first", "s-first", "First");
    const second = tab("tab-second", "s-second", "Second");
    seedDashboard({
      workspace: workspace([first, second]),
      selectedTabId: first.id,
      chatColumnTabIds: [first.id],
      seats: { "s-first": sampleSeat("ended", { review: true }), "s-second": sampleSeat("ended", { review: true }) },
      attention: { "s-first": doneAttention("s-first"), "s-second": doneAttention("s-second") },
    });
    useAiSettingsStore.setState({ aiEnabled: true } as never);
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true } as never);
    await renderDashboard(onClose);
    const read = [...container.querySelectorAll<HTMLButtonElement>(".cmux-dashboard-next-actions button")].find(button => button.textContent === "提案を読む");
    expect(read).toBeDefined();
    await act(async () => { read!.click(); await Promise.resolve(); });
    const more = container.querySelector<HTMLButtonElement>(".cmux-dashboard-next-actions-more-button");
    expect(more).not.toBeNull();
    await act(async () => { more!.click(); await Promise.resolve(); });
    const dashboardRoot = container.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    const panel = dashboardRoot.querySelector<HTMLElement>(".cmux-dashboard-next-actions-more-panel")!;
    expect(panel).not.toBeNull();
    expect(panel.parentElement).toBe(dashboardRoot);
    panel.focus();
    expect(document.activeElement).toBe(panel);
    return { panel, first, second };
  }

  for (const key of ["ArrowDown", "ArrowUp", "j", "k", "Enter", "Tab"]) {
    it(`does not turn ${key} pressed on the panel itself into a dashboard shortcut`, async () => {
      const onClose = vi.fn();
      const { panel, first } = await openPanel(onClose);
      const before = useDashboardViewStore.getState().selectedTabId;
      expect(before).toBe(first.id);
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { panel.dispatchEvent(event); });
      expect(useDashboardViewStore.getState().selectedTabId).toBe(before);
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.submitAskQuestionChoice).not.toHaveBeenCalled();
    });
  }

  it("still closes only the panel on Escape and leaves the dashboard open", async () => {
    const onClose = vi.fn();
    const { panel } = await openPanel(onClose);
    await act(async () => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(container.querySelector(".cmux-dashboard-next-actions-more-panel")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
