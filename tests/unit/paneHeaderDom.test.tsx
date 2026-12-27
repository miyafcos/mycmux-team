// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
const drag = vi.hoisted(() => ({ begin: vi.fn() }));
vi.mock("../../src/lib/ipc");
vi.mock("@tauri-apps/api/event", async original => {
  const events = await original<typeof import("@tauri-apps/api/event")>();
  return { ...events, emit: vi.fn(events.emit) };
});
vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn(async () => true) }));
vi.mock("../../src/hooks/usePaneDragSource", () => ({
  usePaneDragSource: () => ({ beginPointerDrag: drag.begin, shouldSuppressClick: () => false }),
}));
import { DashboardButton } from "../../src/components/dashboard/DashboardButton";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { buildDashboardCards, resolveDisplayState } from "../../src/components/dashboard/dashboardModel";
import PaneTabBar from "../../src/components/workspace/PaneTabBar";
import { paneToolbarStrings, terminalPaneStrings } from "../../src/components/workspace/terminalPaneStrings";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore, type SessionAttention } from "../../src/stores/sessionAttentionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAgentTabViewStore } from "../../src/stores/agentTabViewStore";
import { agentTabStrings } from "../../src/components/terminal/agentTabStrings";
import { DetachedContentSwitch } from "../../src/components/terminal/ContentSwitch";
import { TERMINAL_SEARCH_EVENT } from "../../src/components/terminal/terminalSearchEvents";
import { useUiStore } from "../../src/stores/uiStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { focusController } from "../../src/lib/focusController";
import { formatShortcutLabel } from "../../src/lib/keybindings";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { confirm } from "../../src/lib/appConfirmation";
import { killSession, reloadCurrentWindow, readAgentSessionMappings, onSavepointPublishProgress, crsmListSessions, getWindowFragments, getPtyMetadataSnapshot, getSessionOutputSnapshot, readClaudeLaunchProfile } from "../../src/lib/ipc";
import { closePaneOperation, resetPaneCloseOperationsForTests } from "../../src/lib/paneCloseOperation";
import { popClosedPane, peekClosedPane, getClosedPaneCount } from "../../src/stores/closedPaneStore";
import { persistentLayoutProjection } from "../../src/lib/persistentLayoutProjection";
import { resolvePaneHeaderTarget } from "../../src/lib/paneHandoff";
import { beginTearoutOperation, endTearoutOperation } from "../../src/lib/tearout/operation";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import type { Pane, PaneTab, Workspace } from "../../src/types";
import { openMainDashboard } from "../../src/lib/ipc";
import { mountDetachedDashboardHost } from "../../src/lib/dashboardHost";
import { useToastStore, __resetToastStoreForTests } from "../../src/stores/toastStore";
import { tearoutStrings } from "../../src/components/layout/tearoutStrings";
import { sampleSeat } from "../helpers/sampleSeat";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { PRESS_EVENT } from "../../src/lib/tabNames";

let root: Root;
let host: HTMLDivElement;
let width: number;
let resizeBar: () => void;
const close = vi.fn();
const remove = vi.fn();
const select = vi.fn();
const splitRight = vi.fn();
const splitDown = vi.fn();
const zoom = vi.fn();
const add = vi.fn();

function pane(tabCount = 1, overrides: Partial<PaneTab> = {}): Pane {
  const tabs = Array.from({ length: tabCount }, (_, index): PaneTab => ({
    id: `t${index}`, sessionId: `pty-${index}`, agentId: "shell-starter", type: "terminal", label: `Session ${index}`,
    ...(index === 0 ? overrides : {}),
  }));
  return { id: "p", sessionId: tabs[0].sessionId, agentId: "shell-starter", tabs, activeTabId: tabs[0].id };
}
function Harness() {
  const current = useWorkspaceListStore((state) => state.workspaces[0].panes.find((pane) => pane.id === "p"));
  return current ? <div data-dnd-workspace-id="w" data-dnd-pane-id="p"><PaneTabBar pane={current} workspaceId="w" hasTerminalBuffer={() => true}
    onClose={close} onRemoveTab={remove} onSelectTab={select} onAddTab={add}
    onSplitRight={splitRight} onSplitDown={splitDown} onZoomToggle={zoom} /></div> : null;
}
async function mount(current = pane(), otherPane = false) {
  const workspace: Workspace = { id: "w", name: "Synthetic", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [current, ...(otherPane ? [{ ...pane(), id: "neighbor", sessionId: "pty-neighbor", activeTabId: "neighbor-tab",
      tabs: [{ id: "neighbor-tab", sessionId: "pty-neighbor", agentId: "shell-starter", type: "terminal" as const }] }] : [])],
    splitColumns: otherPane ? [["p"], ["neighbor"]] : [["p"]] };
  await act(async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: "w" });
    root.render(<Harness />);
  });
}
async function click(element: HTMLElement | null) {
  expect(element).not.toBeNull();
  await act(async () => element!.click());
}
async function menu() { await click(host.querySelector(`button[aria-label="${terminalPaneStrings.paneActions}"]`)); }
function item(id: string) { return host.querySelector<HTMLButtonElement>(`[data-pane-action="${id}"]`); }
// The two-word switch on the right of the heading, read as [terminal, conversation].
function segments() { return [...host.querySelectorAll<HTMLButtonElement>(".pane-agent-content-switch > button")]; }
const pressed = () => segments().map(button => button.getAttribute("aria-pressed"));

beforeEach(() => {
  vi.clearAllMocks();
  for (const callback of [close, remove, select, splitRight, splitDown, zoom, add]) callback.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { constructor(private callback: () => void) {} observe(target: Element) {
    if (target.classList.contains("pane-tabbar")) resizeBar = this.callback;
    this.callback();
  } disconnect() {} });
  width = 800;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function () {
    return (this as HTMLElement).classList.contains("pane-tabbar") ? width : 600;
  });
  vi.spyOn(focusController, "request").mockImplementation(() => {});
  useSettingsStore.setState({ agentTabContent: "terminal", showTerminalHistoryButton: false, showSplitRightButton: true, showSplitDownButton: true, declaredLaunchEnabled: true });
  useAgentTabViewStore.setState({ views: {}, visits: {}, conversationTabs: {} });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useSessionAttentionStore.getState().resetForTests();
  useLiveBriefStore.getState().reset();
  usePaneMetadataStore.setState({ lastLogAt: {} });
  useUiStore.setState({ activePaneId: "pty-0" });
  resetPaneCloseOperationsForTests();
  while (popClosedPane()) { /* Drain synthetic history. */ }
  vi.mocked(killSession).mockResolvedValue(undefined);
  vi.mocked(crsmListSessions).mockResolvedValue([]);
  vi.mocked(getWindowFragments).mockResolvedValue([]);
  vi.mocked(getPtyMetadataSnapshot).mockResolvedValue({});
  vi.mocked(getSessionOutputSnapshot).mockResolvedValue({});
  vi.mocked(onSavepointPublishProgress).mockResolvedValue(() => {});
  vi.mocked(confirm).mockResolvedValue(true);
  vi.mocked(readAgentSessionMappings).mockResolvedValue({});
  vi.mocked(readClaudeLaunchProfile).mockResolvedValue(null);
  host = document.createElement("div"); host.dataset.cmuxThemedRoot = "true"; document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

describe("DetachedContentSwitch", () => {
  it.each(["claude", "claude-codex", "codex", "grok"] as const)(
    "switches a detached %s tab between its terminal and conversation",
    async agentKind => {
      const tab = pane(1, { agentKind }).tabs[0];
      await act(async () => root.render(<DetachedContentSwitch tab={tab} />));
      expect(segments().map(button => button.textContent)).toEqual(["端末", "会話"]);
      expect(pressed()).toEqual(["true", "false"]);

      await click(segments()[1]);
      expect(useAgentTabViewStore.getState().views[tab.id]).toBe("conversation");
      expect(pressed()).toEqual(["true", "false"]);
      expect(segments()[1].dataset.waiting).toBe("true");
      expect(segments()[1].title).toBe(agentTabStrings.contentSwitchWaiting);
      expect(segments()[1].getAttribute("aria-description")).toBe(segments()[1].title);
      await act(async () => useAgentTabViewStore.getState().setConversationVisible(tab.id, true));
      expect(pressed()).toEqual(["false", "true"]);
      expect(segments()[1].dataset.waiting).toBeUndefined();
      await click(segments()[0]);
      expect(useAgentTabViewStore.getState().views[tab.id]).toBe("terminal");
      expect(pressed()).toEqual(["false", "true"]);
      await act(async () => useAgentTabViewStore.getState().setConversationVisible(tab.id, false));
      expect(pressed()).toEqual(["true", "false"]);
    },
  );

  it("shows the terminal of a visit as the terminal, and a press on it stays there", async () => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    const tab = pane(1, { agentKind: "claude" }).tabs[0];
    await act(async () => useAgentTabViewStore.getState().setVisit(tab.id, { turn: null, asked: true }));
    await act(async () => root.render(<DetachedContentSwitch tab={tab} />));
    expect(pressed()).toEqual(["true", "false"]);
    expect(segments()[1].disabled).toBe(false);
    expect(segments()[1].dataset.waiting).toBeUndefined();
    await click(segments()[0]);
    expect(useAgentTabViewStore.getState().views[tab.id]).toBe("terminal");
    expect(useAgentTabViewStore.getState().visits).toEqual({});
    await act(async () => useAgentTabViewStore.setState({ views: {}, visits: { [tab.id]: { turn: null, asked: true } } }));
    await click(segments()[1]);
    expect(useAgentTabViewStore.getState().views[tab.id]).toBe("conversation");
    expect(useAgentTabViewStore.getState().visits).toEqual({});
  });

  it.each(["pane", "detached"])("lets the %s heading cancel a pending default before a record exists", async place => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    const target = pane(1, { agentKind: "codex" });
    if (place === "pane") await mount(target);
    else await act(async () => root.render(<DetachedContentSwitch tab={target.tabs[0]} />));

    expect(pressed()).toEqual(["true", "false"]);
    expect(segments()[0].dataset.waiting).toBeUndefined();
    expect(segments()[1].dataset.waiting).toBe("true");
    expect(segments()[1].title).toBe(agentTabStrings.contentSwitchUnavailable);
    expect(segments()[1].getAttribute("aria-description")).toBe(segments()[1].title);
    await click(segments()[0]);
    expect(useAgentTabViewStore.getState().views.t0).toBe("terminal");
    expect(pressed()).toEqual(["true", "false"]);
    expect(segments()[1].dataset.waiting).toBeUndefined();
    expect(segments()[1].getAttribute("title")).toBeNull();
    expect(segments()[1].getAttribute("aria-description")).toBeNull();
    expect(segments()[1].disabled).toBe(false);
  });

  it("shows the detached switch only while the terminal runs a supported agent", async () => {
    const tab = pane().tabs[0];
    await act(async () => root.render(<DetachedContentSwitch tab={tab} />));
    expect(host.childElementCount).toBe(0);
    const observe = (liveAgentKind: string | null) => act(async () => {
      usePaneMetadataStore.setState({ volatileMetadata: { [tab.sessionId]: { ptyAlive: true, liveAgentKind } } });
    });
    await observe("codex");
    expect(pressed()).toEqual(["true", "false"]);
    await observe("agy");
    expect(host.childElementCount).toBe(0);
    await observe(null);
    expect(host.childElementCount).toBe(0);
  });

  it("hides the detached switch for a web tab with a supported agent mark", async () => {
    const tab = pane(1, { type: "web", presetId: "grok" }).tabs[0];
    await act(async () => root.render(<DetachedContentSwitch tab={tab} />));
    expect(host.childElementCount).toBe(0);
  });
});

describe("Stage 2a single heading", () => {
  it.each([120, 181, 209, 210, 237, 238, 244, 249, 250, 359, 360, 559, 560, 720])("replaces the former magnifier with the two-word switch at width %i", async value => {
    width = value;
    useSettingsStore.setState({ agentTabContent: "conversation" });
    // This harness mounts only the header; model the renderer painting a conversation explicitly.
    useAgentTabViewStore.setState({ views: {}, conversationTabs: { t0: true } });
    await mount(pane(4, { agentId: "claude", agentKind: "claude", agentSessionId: "fixture-agent" }));
    expect(Boolean(host.querySelector(".pane-agent-content-switch"))).toBe(value >= 360);
    expect(host.querySelector(".pane-heading-row [data-terminal-magnifier]")).toBeNull();
    if (value === 181) expect(host.querySelectorAll(".pane-heading-row button, .pane-active-heading-name")).toHaveLength(4);
    await menu();
    expect(item("search")).not.toBeNull(); expect(item("history")).not.toBeNull();
    expect(item("agent-tab-content")?.textContent).toBe(agentTabStrings.toTerminal);
    await click(item("agent-tab-content"));
    expect(useAgentTabViewStore.getState().views.t0).toBe("terminal");
    await act(async () => useAgentTabViewStore.getState().setConversationVisible("t0", false));
    await menu(); expect(item("agent-tab-content")?.textContent).toBe(agentTabStrings.toConversation);
    await click(item("agent-tab-content"));
    expect(useAgentTabViewStore.getState().views.t0).toBe("conversation");
  });
  it("names the group and both words, and changes the view only from the other word", async () => {
    await mount(pane(1, { agentKind: "claude" }));
    const group = host.querySelector(".pane-agent-content-switch")!;
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("タブの中身");
    expect(segments().map(button => button.textContent)).toEqual(["端末", "会話"]);
    expect(pressed()).toEqual(["true", "false"]);
    await click(segments()[0]);
    expect(useAgentTabViewStore.getState().views.t0).toBeUndefined();
    await click(segments()[1]);
    expect(useAgentTabViewStore.getState().views.t0).toBe("conversation");
    await act(async () => useAgentTabViewStore.getState().setConversationVisible("t0", true));
    expect(pressed()).toEqual(["false", "true"]);
    await click(segments()[0]);
    expect(useAgentTabViewStore.getState().views.t0).toBe("terminal");
  });
  it("folds the switch before the other controls and leaves the menu entry", async () => {
    width = 359;
    await mount(pane(1, { agentKind: "claude" }));
    expect(host.querySelector(".pane-agent-content-switch")).toBeNull();
    expect(host.querySelector(".pane-tabbar-zoom")).not.toBeNull();
    await menu(); expect(item("agent-tab-content")?.textContent).toBe(agentTabStrings.toConversation);
  });
  it("keeps the width hysteresis of the down split and switches directly from the heading", async () => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    useAgentTabViewStore.setState({ views: {}, conversationTabs: { t0: true } });
    await mount(pane(1, { agentId: "claude", agentKind: "claude" }));
    for (const [nextWidth, visible] of [[800, true], [560, true], [360, true], [359, false], [399, false],
      [400, true], [250, false], [129, false], [290, false], [360, false], [400, true], [600, true]] as const) {
      await act(async () => { width = nextWidth; resizeBar(); });
      expect(Boolean(host.querySelector(".pane-agent-content-switch")), String(nextWidth)).toBe(visible);
      expect(host.querySelector(".pane-heading-row [data-terminal-magnifier]")).toBeNull();
    }
    await click(segments()[0]);
    expect(useAgentTabViewStore.getState().views.t0).toBe("terminal");
    await act(async () => useAgentTabViewStore.getState().setConversationVisible("t0", false));
    await click(segments()[1]);
    expect(useAgentTabViewStore.getState().views.t0).toBe("conversation");
  });
  it.each(["terminal", "web"] as const)("keeps unsupported %s headings free of both controls", async type => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    await mount(pane(1, type === "web" ? { type, presetId: "browser" } : {}));
    expect(host.querySelector(".pane-agent-content-switch")).toBeNull();
    expect(host.querySelector(".pane-heading-row [data-terminal-magnifier]")).toBeNull();
  });
  it.each([false, true])("keeps menu search and the history setting when history is %s", async enabled => {
    useSettingsStore.setState({ agentTabContent: "conversation", showTerminalHistoryButton: enabled });
    vi.mocked(readAgentSessionMappings).mockResolvedValue({ "pty-0": { agent_kind: "claude", session_id: "fixture-agent" } });
    const requested = vi.fn(); window.addEventListener(TERMINAL_SEARCH_EVENT, requested);
    try {
      await mount(pane(1, { agentId: "claude", agentKind: "claude" }));
      expect(host.querySelector(".pane-heading-row [data-terminal-magnifier]")).toBeNull();
      await menu();
      const history = item("history")?.querySelector("button");
      expect(history?.getAttribute("aria-disabled")).toBe(String(!enabled));
      expect(vi.mocked(readAgentSessionMappings).mock.calls.length > 0).toBe(enabled);
      expect(item("search")?.getAttribute("aria-disabled")).toBe("false");
      await click(item("search"));
      expect(requested).toHaveBeenCalledOnce();
      expect((requested.mock.calls[0][0] as CustomEvent).detail).toEqual({ sessionId: "pty-0" });
    } finally { window.removeEventListener(TERMINAL_SEARCH_EVENT, requested); }
  });
  it("removes the content switch after a live agent returns to a shell", async () => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    usePaneMetadataStore.setState({ metadata: { "pty-0": { agentKind: "codex" } }, volatileMetadata: { "pty-0": { ptyAlive: true, liveAgentKind: null } } });
    await mount(pane(1, { agentId: "codex", agentKind: "codex" }));
    expect(host.querySelector(".pane-agent-content-switch")).toBeNull();
    await menu(); expect(item("agent-tab-content")).toBeNull();
  });
  it.each(["claude", "claude-codex", "codex", "grok"] as const)("offers both switches for %s while the setting stays on the terminal", async agentKind => {
    await mount(pane(1, { agentKind }));
    expect(pressed()).toEqual(["true", "false"]);
    await menu(); expect(item("agent-tab-content")?.textContent).toBe(agentTabStrings.toConversation);
    await click(item("agent-tab-content"));
    expect(useAgentTabViewStore.getState().views).toMatchObject({ t0: "conversation" });
  });
  it.each(["agy", "shell"])("offers neither switch for %s", async agentKind => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    await mount(pane(1, agentKind === "shell" ? {} : { agentKind: agentKind as PaneTab["agentKind"] }));
    expect(host.querySelector(".pane-agent-content-switch")).toBeNull();
    await menu(); expect(item("agent-tab-content")).toBeNull();
  });
  it.each(["terminal", "conversation"] as const)("treats an untouched tab as the %s setting", async agentTabContent => {
    useSettingsStore.setState({ agentTabContent });
    await mount(pane(1, { agentKind: "codex" }));
    // Nothing is painted in this harness, so a conversation default reads as "chosen, not readable yet".
    expect(segments()[1].disabled).toBe(agentTabContent === "conversation");
    expect(segments()[0].disabled).toBe(false);
    expect(useAgentTabViewStore.getState().views.t0).toBeUndefined();
  });
  it.each(["missing", "reject"])("opens a real detached dormant heading locally without selecting or launching when main is %s", async mode => {
    vi.useFakeTimers(); __resetToastStoreForTests();
    const agentSessionId = "11111111-1111-4111-8111-111111111111";
    const attention: SessionAttention = { sessionId: "pty-0", sessionEpoch: 7, attentionId: "done-id", kind: "done", detail: null,
      sessionRevision: 1, uiState: "idle", stateSince: 1, occurrenceOrder: 1 };
    useSessionAttentionStore.setState({ dormantCompletionsBySession: { "pty-0": { tabIds: ["t0"], attention,
      receipt: { ptySessionId: "pty-0", agentKind: "claude", agentSessionId, ptyGeneration: 7, savedAt: 1, bytes: 100 } } } });
    usePaneMetadataStore.setState({ volatileMetadata: { "pty-0": { ptyAlive: false, liveAgentKind: null } } });
    if (mode === "missing") vi.mocked(openMainDashboard).mockResolvedValueOnce(false);
    else vi.mocked(openMainDashboard).mockRejectedValueOnce(new Error("offline"));
    const release = mountDetachedDashboardHost();
    try {
      await mount(pane(1, { agentId: "claude", agentKind: "claude", agentSessionId }));
      useDashboardViewStore.setState({ chatColumnTabIds: [], pinnedChatColumnTabIds: ["saved"] });
      localStorage.setItem("mycmux:dashboard-chat-column-pins", '["saved"]');
      await click(host.querySelector(".pane-active-heading"));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(select).not.toHaveBeenCalled(); expect(killSession).not.toHaveBeenCalled();
      expect(openMainDashboard).not.toHaveBeenCalled();
      expect(useDashboardViewStore.getState().userTurnRequests.t0?.kind).toBe("latest");
      expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["saved"]');
      expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([]);
      expect(useDashboardViewStore.getState().open).toBe(true);
      expect(useDashboardViewStore.getState().selectedTabId).toBe("t0");
    } finally { release(); __resetToastStoreForTests(); }
  });
  it("opens the detached tab menu target in the local dashboard", async () => {
    vi.mocked(openMainDashboard).mockResolvedValue(true);
    const release = mountDetachedDashboardHost();
    try {
      await mount(pane());
      useDashboardViewStore.setState({ chatColumnTabIds: [], pinnedChatColumnTabIds: ["saved"] });
      localStorage.setItem("mycmux:dashboard-chat-column-pins", '["saved"]');
      await menu(); await click(item("dashboard"));
      expect(openMainDashboard).not.toHaveBeenCalled();
      expect(useDashboardViewStore.getState().selectedTabId).toBe("t0");
      expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["saved"]');
      expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([]);
      expect(useDashboardViewStore.getState().open).toBe(true);
    } finally { release(); }
  });
  it.each([800, 500, 320, 244, 204, 181, 164, 120])("keeps one heading and both closing controls at width %i", async (value) => {
    width = value;
    await mount(pane());
    expect(host.querySelectorAll(".pane-tab-pill")).toHaveLength(1);
    expect(host.querySelector("[data-pane-tab-strip]")?.getAttribute("data-pane-tab-strip")).toBe("p");
    expect(host.querySelector(".pane-active-heading-name")?.textContent).toBe("Session 0");
    expect(host.querySelector(".pane-hidden-tabs")).toBeNull();
    expect(host.querySelector(".pane-tab-pin-btn, .pane-tab-pin-badge, .pane-tab-chip, .pane-tab-drop-indicator, .pane-tab-scroll")).toBeNull();
    expect(host.textContent).not.toContain("1/1");
    expect(host.querySelector(".pane-header-close")).not.toBeNull();
    expect(host.querySelector(`button[aria-label="${terminalPaneStrings.paneActions}"]`)).not.toBeNull();
    expect(Boolean(host.querySelector(".pane-tabbar-zoom"))).toBe(value >= 210);
    expect(host.querySelectorAll(".pane-heading-row .pane-tabbar-split")).toHaveLength(value >= 360 ? 2 : value >= 250 ? 1 : 0);
    expect(host.querySelector(".pane-active-heading")?.nextElementSibling?.matches(".pane-header-close")).toBe(true);
    expect(host.querySelector(".pane-place-close")).toBeNull(); // one tab: the name's × already closes the place
    await menu();
    expect(Boolean(item("zoom"))).toBe(value < 210);
    expect(item("split-right")).not.toBeNull(); expect(item("split-down")).not.toBeNull();
    expect(item("close-pane")).toBeNull();
  });

  it.each([800, 500, 320, 244, 204, 181, 164, 120])("shows only the active name plus hidden count at width %i", async (value) => {
    width = value;
    await mount(pane(4));
    const count = host.querySelector<HTMLButtonElement>(".pane-hidden-tabs")!;
    expect(count.textContent).toBe(value < 210 ? "+3" : "ほか 3");
    expect(host.querySelectorAll("[data-tab-id]")).toHaveLength(1);
    const operations = host.querySelectorAll(".pane-heading-row button, .pane-active-heading-name").length;
    expect(Boolean(host.querySelector(".pane-place-close"))).toBe(value >= 250);
    // Shell headings no longer spend a slot on the magnifier.
    expect(operations).toBe(value < 210 ? 4 : value < 250 ? 5 : value < 360 ? 7 : 8);
    expect(host.querySelector(".pane-heading-row [data-terminal-magnifier]")).toBeNull();
    if (value === 181) expect(operations).toBeLessThanOrEqual(4);
    await click(count);
    expect(host.querySelectorAll("[data-menu-tab-id]")).toHaveLength(4);
    expect(host.querySelector('[data-menu-tab-id="t0"]')?.getAttribute("style")).toContain("--cmux-selected");
  });

  it("gives dormant names a full line before the service and restore badges", async () => {
    const current = pane(3);
    const names = ["請求書の控え探し", "議事録の下書き"];
    names.forEach((displayName, i) => {
      current.tabs[i + 1] = { ...current.tabs[i + 1], agentKind: "claude", agentSessionId: `saved-${i}`,
        label: undefined, displayName, displayNameSource: "auto" };
    });
    await act(async () => root.render(<PaneTabBar pane={current} workspaceId="w" hasTerminalBuffer={() => false} />));
    await click(host.querySelector(".pane-hidden-tabs"));
    names.forEach((name, i) => {
      const row = host.querySelector<HTMLElement>(`[data-menu-tab-id="t${i + 1}"]`)!;
      const label = row.querySelector<HTMLElement>(".pane-tab-menu-name")!;
      expect(label.textContent).toBe(name);
      expect(label.style.width).toBe("100%");
      expect(label.parentElement!.style.flexWrap).toBe("wrap");
      expect(label.parentElement!.querySelector(".agent-kind-badge")?.textContent).toContain("休止中");
      expect(label.parentElement!.querySelector(".pane-tab-restore-badge")?.textContent).toBe("未復元");
    });
  });

  it("uses the saved mark and colour until the CLI starts, then removes them when it exits", async () => {
    const shell = { ptyAlive: true, liveAgentKind: null };
    usePaneMetadataStore.setState({ volatileMetadata: { "pty-0": shell } });
    await mount(pane(1, { agentKind: "claude", agentSessionId: "saved" }));
    const heading = () => host.querySelector<HTMLElement>(".pane-active-heading")!;
    expect(heading().dataset.markKind).toBe("claude");
    expect(heading().classList.contains("has-agent-kind")).toBe(true);
    expect(heading().style.getPropertyValue("--agent-kind-color")).toBeTruthy();
    await act(async () => usePaneMetadataStore.setState({ volatileMetadata: {
      "pty-0": { ...shell, liveAgentKind: "claude", liveAgentSeen: true },
    } }));
    expect(heading().dataset.markKind).toBe("claude");
    await act(async () => usePaneMetadataStore.setState({ volatileMetadata: {
      "pty-0": { ...shell, liveAgentSeen: true },
    } }));
    expect(heading().dataset.markKind).toBe("");
    expect(heading().classList.contains("has-agent-kind")).toBe(false);
  });

  it("aggregates hidden severity and keeps active attention out of the count", async () => {
    const attention: SessionAttention = { sessionId: "pty-2", sessionEpoch: 1, attentionId: "error-2", kind: "error",
      detail: "synthetic error", sessionRevision: 1, uiState: "waiting", stateSince: 1, occurrenceOrder: 1 };
    usePaneMetadataStore.setState({ metadata: { "pty-1": { processIsShell: false }, "pty-3": { agentStatus: "waiting" } },
      volatileMetadata: { "pty-1": { outputActive: true } } });
    useSessionAttentionStore.setState({ attentionBySession: { "pty-2": attention },
      seatBySession: { "pty-1": sampleSeat("working"), "pty-3": sampleSeat("needs_answer") } });
    await mount(pane(4));
    const count = () => host.querySelector<HTMLButtonElement>(".pane-hidden-tabs")!;
    expect(count().dataset.hiddenStatus).toBe("error");
    expect(count().style.color).toContain("--status-error");
    await act(async () => useSessionAttentionStore.getState().markSeen("t2", "error-2"));
    expect(count().dataset.hiddenStatus).toBe("waiting");
    await act(async () => useSessionAttentionStore.setState({
      seatBySession: { "pty-0": sampleSeat("needs_answer"), "pty-1": sampleSeat("working") },
    }));
    expect(count().dataset.hiddenStatus).toBe("working");
    await act(async () => useSessionAttentionStore.setState({ seatBySession: { "pty-1": sampleSeat("ended") } }));
    expect(count().dataset.hiddenStatus).toBe("idle");
  });

  it("retains list pin, selection, rename and close operations", async () => {
    await mount(pane(3));
    await click(host.querySelector(".pane-hidden-tabs"));
    const row = () => host.querySelector<HTMLElement>('[data-menu-tab-id="t1"]')!;
    await click(row().querySelector(".pane-tab-menu-pin-btn"));
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].pinnedTabId).toBe("t1");
    expect(host.querySelector("[data-menu-tab-id]")?.getAttribute("data-menu-tab-id")).toBe("t1");
    await click(row().querySelector(`button[title="${paneToolbarStrings.closeTab}"]`));
    expect(remove).toHaveBeenCalledExactlyOnceWith("t1");
    await click(row().querySelector(".pane-tab-menu-rename-btn"));
    expect(document.querySelector("[data-pane-tab-rename-input]")).not.toBeNull();
    expect(select).not.toHaveBeenCalled();
    await act(async () => document.querySelector("[data-pane-tab-rename-input]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await click(host.querySelector(".pane-hidden-tabs"));
    await click(row());
    expect(select).toHaveBeenCalledExactlyOnceWith("t1");
    expect(host.querySelector(".pane-tab-menu")).toBeNull();
  });

  it("defines all overflow items in order and preserves history's availability check", async () => {
    useSettingsStore.setState({ showTerminalHistoryButton: true });
    usePaneMetadataStore.setState({ metadata: { "pty-0": { agentKind: "claude", agentSessionId: "synthetic-agent" } } });
    width = 164;
    await mount(pane(3), true);
    await menu();
    expect([...host.querySelectorAll(".pane-actions-menu [data-pane-action]")].map((node) => node.getAttribute("data-pane-action")))
      .toEqual(["agent-tab-content", "new-tab", "rename", "reset-name", "repaint-display", "reload-ui", "search", "publish", "dashboard", "history", "duplicate", "split-right", "split-down", "zoom", "reopen", "closed-list", "close-pane"]);
    expect(readAgentSessionMappings).toHaveBeenCalledWith(["pty-0"]);
    await vi.waitFor(() => expect(host.querySelector(".pane-actions-menu [data-terminal-magnifier]")?.getAttribute("aria-disabled")).toBe("true"), { timeout: 10_000 });
    expect(item("close-pane")?.title).toBe(paneToolbarStrings.reopenTerminals);
    expect(item("duplicate")?.getAttribute("aria-disabled")).toBe("false");
  });

  it("requests a reload of just the calling window without closing any terminals", async () => {
    vi.mocked(reloadCurrentWindow).mockResolvedValueOnce("reloaded");
    await mount(pane(2), true);
    await menu();
    expect(item("reload-ui")?.textContent).toBe("この画面を読み直す");
    await click(item("reload-ui"));
    expect(host.querySelector(".pane-actions-menu")).toBeNull();
    expect(reloadCurrentWindow).toHaveBeenCalledExactlyOnceWith(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
  });

  it.each([true, false])("requires explicit confirmation to discard unsaved changes (accept=%s)", async accepted => {
    vi.mocked(reloadCurrentWindow).mockResolvedValue("reloaded").mockResolvedValueOnce("unsaved");
    vi.mocked(confirm).mockResolvedValueOnce(accepted);
    await mount();
    await menu();
    await click(item("reload-ui"));
    expect(confirm).toHaveBeenCalledOnce();
    expect(vi.mocked(reloadCurrentWindow).mock.calls).toEqual(accepted ? [[false], [true]] : [[false]]);
    expect(killSession).not.toHaveBeenCalled();
  });

  it("never offers to discard a failed layout", async () => {
    __resetToastStoreForTests();
    vi.mocked(reloadCurrentWindow).mockResolvedValueOnce("layout");
    await mount();
    await menu();
    await click(item("reload-ui"));
    expect(confirm).not.toHaveBeenCalled();
    expect(reloadCurrentWindow).toHaveBeenCalledExactlyOnceWith(false);
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain("タブの配置");
    __resetToastStoreForTests();
  });

  it("applies menu gates and resets the active name without selecting it", async () => {
    useSettingsStore.setState({ showSplitRightButton: false, showSplitDownButton: false });
    await mount(pane(1, { type: "web", presetId: "browser" }), true);
    expect(host.querySelector(".pane-tabbar-split")).toBeNull();
    await menu();
    expect(item("split-right")).toBeNull(); expect(item("split-down")).toBeNull();
    expect(item("publish")).toBeNull(); expect(item("duplicate")).toBeNull();
    expect(item("search")?.getAttribute("aria-disabled")).toBe("true");
    expect(item("search")?.title).toBe(terminalPaneStrings.searchUnavailable);
    await click(item("reset-name"));
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].label).toBeUndefined();
    expect(select).not.toHaveBeenCalled();
    await menu();
    expect(item("reset-name")?.getAttribute("aria-disabled")).toBe("true");
    expect(item("reset-name")?.title).toBe(terminalPaneStrings.automaticName);
  });

  it("puts split buttons on the heading per setting and runs the existing callbacks", async () => {
    useSettingsStore.setState({ showSplitRightButton: true, showSplitDownButton: false });
    await mount(pane(2));
    const right = () => host.querySelector<HTMLButtonElement>(`.pane-heading-row button[aria-label="${paneToolbarStrings.splitRight}"]`);
    const down = () => host.querySelector<HTMLButtonElement>(`.pane-heading-row button[aria-label="${paneToolbarStrings.splitDown}"]`);
    const shortcut = (action: "pane.split.right" | "pane.split.down") => formatShortcutLabel(useKeybindingStore.getState().keybindings[action]);
    expect(right()?.title).toBe(paneToolbarStrings.splitRightAt(shortcut("pane.split.right")));
    expect(down()).toBeNull();
    await act(async () => right()!.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
    expect(drag.begin).not.toHaveBeenCalled();
    await click(right());
    expect(splitRight).toHaveBeenCalledOnce();
    await act(async () => useSettingsStore.setState({ showSplitDownButton: true }));
    expect([...host.querySelectorAll(".pane-heading-row .pane-tabbar-split")].map((node) => node.getAttribute("aria-label")))
      .toEqual([paneToolbarStrings.splitRight, paneToolbarStrings.splitDown]);
    expect(down()?.title).toBe(paneToolbarStrings.splitDownAt(shortcut("pane.split.down")));
    await click(down());
    expect(splitDown).toHaveBeenCalledOnce();
    expect(splitRight).toHaveBeenCalledOnce();
    const order = [...host.querySelectorAll(".pane-heading-row button")].map((node) => node.className);
    expect(order.findIndex((name) => name.includes("pane-tabbar-split")))
      .toBeLessThan(order.findIndex((name) => name.includes("pane-tabbar-zoom")));
    await act(async () => useSettingsStore.setState({ showSplitRightButton: false }));
    expect(right()).toBeNull(); expect(down()).not.toBeNull();
  });

  it("creates a launcher through the existing add-tab callback and dismisses the menu", async () => {
    await mount(pane(2));
    await menu();
    await click(item("new-tab"));
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.calls[0][1]).toBe("launcher");
    expect(host.querySelector(".pane-actions-menu")).toBeNull();
  });

  it.each([800, 500, 320, 244, 204, 181, 164, 120])("routes rendered name and spacer drags and retains drop targets at width %i", async (value) => {
    width = value;
    const current = pane(3);
    current.activeTabId = "t1";
    current.sessionId = "pty-1";
    await mount(current);
    const heading = host.querySelector<HTMLElement>(".pane-active-heading")!;
    const name = heading.querySelector<HTMLElement>(".pane-active-heading-name")!;
    const spacer = host.querySelector<HTMLElement>(".pane-heading-spacer")!;
    expect(heading.dataset.savepointDropWorkspaceId).toBe("w");
    expect(heading.dataset.savepointDropPaneId).toBe("p");
    expect(heading.dataset.savepointDropTabId).toBe("t1");
    expect(spacer).not.toBeNull();
    expect(spacer.closest(".pane-tab-pill")).toBeNull();
    expect(spacer.parentElement).toBe(heading.parentElement);
    // The tab's own × sits between the name and the spacer; it is the only
    // control inside the name/spacer drop surface (right-edge controls stay out).
    const tabClose = heading.nextElementSibling as HTMLElement;
    expect(tabClose.matches("button.pane-header-close")).toBe(true);
    expect(spacer.previousElementSibling).toBe(tabClose);
    expect(spacer.textContent).toBe("");
    expect({ ...spacer.dataset }).toEqual({});
    const content = host.querySelector<HTMLElement>(".pane-heading-content")!;
    expect(content).not.toBeNull();
    expect(heading.parentElement).toBe(content);
    expect([...content.querySelectorAll("button, [role=menu]")]).toEqual([tabClose]);
    expect({ ...content.parentElement!.dataset }).toEqual({});
    for (const surface of [name, tabClose, spacer]) {
      expect(resolvePaneHeaderTarget(surface)).toEqual({ workspaceId: "w", paneId: "p" });
      const drop = surface.closest<HTMLElement>("[data-savepoint-drop-workspace-id][data-savepoint-drop-pane-id][data-savepoint-drop-tab-id]")!;
      expect(drop).not.toBeNull();
      expect(drop.dataset.savepointDropWorkspaceId).toBe("w");
      expect(drop.dataset.savepointDropPaneId).toBe("p");
      expect(drop.dataset.savepointDropTabId).toBe("t1");
    }
    await act(async () => name.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
    expect(drag.begin).toHaveBeenCalledTimes(1);
    expect(drag.begin.mock.calls[0][1]).toMatchObject({ kind: "tab", workspaceId: "w", paneId: "p", tabId: "t1" });
    await act(async () => spacer.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
    expect(drag.begin).toHaveBeenCalledTimes(2);
    expect(drag.begin.mock.calls[1][1]).toMatchObject({ kind: "pane", workspaceId: "w", paneId: "p", tabCount: 3 });
    expect(drag.begin.mock.calls[1][1]).not.toHaveProperty("tabId");
  });

  it("bounds the name grip to its content and assigns spare width to the spacer", () => {
    // jsdom does not lay out flex items; retain the CSS contract behind the hit surfaces.
    const css = readFileSync(join(__dirname, "../../src/global.css"), "utf8");
    const content = css.match(/\.pane-heading-content\s*\{([^}]+)\}/)?.[1] ?? "";
    const heading = css.match(/\.pane-active-heading\s*\{([^}]+)\}/)![1];
    const name = css.match(/\.pane-active-heading-name\s*\{([^}]+)\}/)![1];
    const spacer = css.match(/\.pane-heading-spacer\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(heading).toMatch(/flex:\s*0\s+1\s+auto\s*;/);
    expect(heading).toMatch(/min-width:\s*0\s*;/);
    expect(heading).toMatch(/overflow:\s*hidden\s*;/);
    expect(name).toMatch(/min-width:\s*0\s*;/);
    expect(name).toMatch(/overflow:\s*hidden\s*;/);
    expect(name).toMatch(/text-overflow:\s*ellipsis\s*;/);
    expect(name).toMatch(/white-space:\s*nowrap\s*;/);
    expect(spacer).toMatch(/flex:\s*1\s+1\s+0\s*;/);
    expect(spacer).toMatch(/min-width:\s*0\s*;/);
    expect(spacer).toMatch(/align-self:\s*stretch\s*;/);
    expect(content).toMatch(/display:\s*flex\s*;/);
    expect(content).toMatch(/align-items:\s*center\s*;/);
    expect(content).toMatch(/gap:\s*2px\s*;/);
    expect(content).toMatch(/flex:\s*1\s+1\s+0\s*;/);
    expect(content).toMatch(/min-width:\s*0\s*;/);
    expect(content).toMatch(/align-self:\s*stretch\s*;/);
  });

  it.each([800, 120])("retains an unmarked whole-pane spacer without an active session at width %i", async (value) => {
    width = value;
    await mount({ ...pane(), tabs: [], activeTabId: "" });
    const content = host.querySelector<HTMLElement>(".pane-heading-content")!;
    expect(content).not.toBeNull();
    expect(content.children).toHaveLength(1);
    expect(host.querySelector(".pane-active-heading")).toBeNull();
    const spacer = content.firstElementChild!;
    expect(spacer.matches(".pane-heading-spacer")).toBe(true);
    expect(spacer.closest("[data-savepoint-drop-workspace-id][data-savepoint-drop-pane-id][data-savepoint-drop-tab-id]")).toBeNull();
    expect(host.querySelector(".pane-header-close")).not.toBeNull();
    expect(host.querySelector('button[aria-label="' + terminalPaneStrings.paneActions + '"]')).not.toBeNull();
    expect(host.querySelector(".pane-hidden-tabs")).toBeNull();
    await act(async () => spacer.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
    expect(drag.begin).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      kind: "pane", workspaceId: "w", paneId: "p", tabCount: 0,
    }));
  });

  it.each([800, 120])("does not rename or select when the spacer is double-clicked at width %i", async (value) => {
    width = value;
    await mount(pane(3));
    const spacer = host.querySelector<HTMLElement>(".pane-heading-spacer")!;
    expect(spacer).not.toBeNull();
    await act(async () => {
      spacer.dispatchEvent(new MouseEvent("pointerdown", { button: 0, detail: 2, bubbles: true }));
      spacer.dispatchEvent(new MouseEvent("click", { button: 0, detail: 2, bubbles: true }));
      spacer.dispatchEvent(new MouseEvent("dblclick", { button: 0, detail: 2, bubbles: true }));
    });
    expect(document.querySelector("[data-pane-tab-rename-input]")).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(drag.begin.mock.calls[0][1]).toMatchObject({ kind: "pane", paneId: "p", tabCount: 3 });
  });

  it.each([1, 3])("uses the existing close callbacks for %i sessions and leaves middle click unchanged", async (count) => {
    await mount(pane(count), true);
    expect(host.querySelector<HTMLButtonElement>(".pane-header-close")!.title)
      .toBe(count === 1 ? paneToolbarStrings.closePane(0) : paneToolbarStrings.closeTab);
    await click(host.querySelector(".pane-header-close"));
    expect(close).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
    expect(remove.mock.calls).toEqual(count === 1 ? [] : [["t0"]]);
    remove.mockClear();
    await act(async () => host.querySelector(".pane-active-heading")!.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })));
    expect(remove).toHaveBeenCalledExactlyOnceWith("t0");
  });

  it("disables the last pane's last heading and whole-pane menu while allowing an active session close", async () => {
    await mount(pane());
    const button = host.querySelector<HTMLButtonElement>(".pane-header-close")!;
    expect(button.disabled).toBe(true); expect(button.title).toBe(paneToolbarStrings.lastPaneCloseUnavailable);
    await click(button); expect(close).not.toHaveBeenCalled();
    expect(host.querySelector(".pane-place-close")).toBeNull();
    await mount(pane(3));
    const place = host.querySelector<HTMLButtonElement>(".pane-place-close")!;
    expect(place.disabled).toBe(true); expect(place.title).toBe(paneToolbarStrings.lastPaneCloseUnavailable);
    await click(place); expect(close).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>(".pane-header-close")!.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>(".pane-header-close")!.title).toBe(paneToolbarStrings.closeTab);
    await menu();
    expect(item("close-pane")?.getAttribute("aria-disabled")).toBe("true");
    expect(item("close-pane")?.title).toContain(paneToolbarStrings.lastPaneCloseUnavailable);
    expect(item("close-pane")?.title).toContain(paneToolbarStrings.reopenTerminals);
    await click(item("close-pane")); expect(close).not.toHaveBeenCalled();
  });

  it.each([1, 3])("preserves confirmation, undo, focus and layout through the real close operation for %i sessions", async (count) => {
    usePaneMetadataStore.setState({ metadata: { "pty-0": { processIsShell: false, cwd: "/synthetic" } } });
    await mount(pane(count), true);
    let pending: Promise<unknown> | undefined;
    close.mockImplementation(() => { pending = closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p" }, "ui"); });
    remove.mockImplementation((tabId: string) => { pending = closePaneOperation({ kind: "tab", workspaceId: "w", paneId: "p", tabId }, "ui"); });
    await click(host.querySelector(".pane-header-close"));
    await act(async () => { expect(await pending).toMatchObject({ status: "closed" }); });
    expect(confirm).toHaveBeenCalledOnce();
    expect(vi.mocked(confirm).mock.calls[0][1]?.title).toBe("このタブを閉じます");
    expect(killSession).toHaveBeenCalledExactlyOnceWith("pty-0");
    expect(getClosedPaneCount()).toBe(1); expect(peekClosedPane()?.paneSessionId).toBe("pty-0");
    const workspace = useWorkspaceListStore.getState().workspaces[0];
    expect(workspace.splitColumns).toEqual(count === 1 ? [["neighbor"]] : [["p"], ["neighbor"]]);
    expect(useUiStore.getState().activePaneId).toBe(count === 1 ? "pty-neighbor" : "pty-2");
    if (count > 1) {
      expect(workspace.panes[0].tabs.map((tab) => tab.id)).toEqual(["t1", "t2"]);
      expect(workspace.panes[0].activeTabId).toBe("t2");
    }
  });

  it("closes a whole multi-session pane from the menu and records every tab for reopening", async () => {
    usePaneMetadataStore.setState({ metadata: { "pty-0": { processIsShell: false, cwd: "/synthetic" } } });
    await mount(pane(3), true);
    let pending: Promise<unknown> | undefined;
    close.mockImplementation(() => { pending = closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p" }, "ui"); });
    await menu();
    expect(item("close-pane")?.textContent).toBe("この場所のタブ 3 個を閉じる");
    expect(item("close-pane")?.title).toBe(paneToolbarStrings.reopenTerminals);
    await click(item("close-pane"));
    await act(async () => { expect(await pending).toMatchObject({ status: "closed" }); });
    expect(vi.mocked(confirm).mock.calls[0][1]?.title).toBe("この場所のタブ 3 個を閉じます");
    expect(vi.mocked(killSession).mock.calls.map(([sessionId]) => sessionId)).toEqual(["pty-0", "pty-1", "pty-2"]);
    expect(remove).not.toHaveBeenCalled();
    expect(getClosedPaneCount()).toBe(3);
    expect(peekClosedPane()?.paneSessionId).toBe("pty-0");
    expect(useWorkspaceListStore.getState().workspaces[0].splitColumns).toEqual([["neighbor"]]);
    expect(useUiStore.getState().activePaneId).toBe("pty-neighbor");
  });

  it("splits the closing controls: the name's × closes one tab, the right edge closes the place", async () => {
    await mount(pane(3), true);
    const tabClose = host.querySelector<HTMLButtonElement>(".pane-heading-content > .pane-header-close")!;
    const place = host.querySelector<HTMLButtonElement>(".pane-heading-row > .pane-place-close")!;
    expect(place.title).toBe(`${paneToolbarStrings.closePaneWithHidden(2)}。${paneToolbarStrings.reopenTerminals}`);
    expect(place.getAttribute("aria-label")).toBe(place.title);
    await act(async () => tabClose.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
    expect(drag.begin).not.toHaveBeenCalled();
    await click(tabClose);
    expect(remove.mock.calls).toEqual([["t0"]]);
    expect(close).not.toHaveBeenCalled();
    remove.mockClear();
    await click(place);
    expect(close).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  });

  it("closes a whole multi-session pane from the right-edge × through the real close operation", async () => {
    usePaneMetadataStore.setState({ metadata: { "pty-0": { processIsShell: false, cwd: "/synthetic" } } });
    await mount(pane(3), true);
    let pending: Promise<unknown> | undefined;
    close.mockImplementation(() => { pending = closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p" }, "ui"); });
    await click(host.querySelector(".pane-place-close"));
    await act(async () => { expect(await pending).toMatchObject({ status: "closed" }); });
    expect(vi.mocked(confirm).mock.calls[0][1]?.title).toBe("この場所のタブ 3 個を閉じます");
    expect(vi.mocked(killSession).mock.calls.map(([sessionId]) => sessionId)).toEqual(["pty-0", "pty-1", "pty-2"]);
    expect(remove).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces[0].splitColumns).toEqual([["neighbor"]]);
  });

  it("keeps synthetic persistent data and pane.list_all structure identical while rendering and opening menus", async () => {
    await mount(pane(3), true);
    const savedBefore = JSON.stringify(persistentLayoutProjection(useWorkspaceListStore.getState().workspaces));
    const apiStructure = (value: unknown) => {
      const listing = value as {
        workspaces: Array<{ workspaceId: string; splitColumns: string[][] }>;
        panes: Array<{ workspaceId: string; id: string; activeTabId: string; tabs: PaneTab[] }>;
      };
      return { workspaces: listing.workspaces.map(({ workspaceId, splitColumns }) => ({ workspaceId, splitColumns })),
        panes: listing.panes.map(({ workspaceId, id, activeTabId, tabs }) => ({ workspaceId, id, activeTabId,
          tabs: tabs.map(({ id, type, label }) => ({ id, type, label })) })) };
    };
    const apiBefore = apiStructure(await handleSocketCommand("pane.list_all", {}));
    for (const value of [800, 500, 320, 244, 204, 181, 164, 120]) {
      width = value;
      await act(async () => root.render(<Harness key={value} />));
      await menu(); await menu();
      expect(JSON.stringify(persistentLayoutProjection(useWorkspaceListStore.getState().workspaces))).toBe(savedBefore);
    }
    expect(apiStructure(await handleSocketCommand("pane.list_all", {}))).toEqual(apiBefore);
    expect(apiBefore.panes.map((pane) => pane.activeTabId)).toEqual(["t0", "neighbor-tab"]);
    expect(apiBefore.workspaces[0].splitColumns).toEqual([["p"], ["neighbor"]]);
  });

  it.each(["F2", "dblclick"])("renames the active heading using %s without selection", async (entry) => {
    await mount(pane(2));
    const heading = host.querySelector(".pane-active-heading")!;
    await act(async () => heading.dispatchEvent(entry === "F2"
      ? new KeyboardEvent("keydown", { key: entry, bubbles: true, cancelable: true })
      : new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
    expect(document.querySelector("[data-pane-tab-rename-input]")).not.toBeNull();
    expect(select).not.toHaveBeenCalled(); expect(useUiStore.getState().activePaneId).toBe("pty-0");
  });

  it.each([800, 120])("retains Enter and Space activation of the active heading at width %i", async (value) => {
    width = value;
    await mount(pane(2));
    const heading = host.querySelector<HTMLElement>(".pane-active-heading")!;
    for (const key of ["Enter", " "]) {
      select.mockClear();
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => heading.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(select).toHaveBeenCalledExactlyOnceWith("t0");
    }
  });

  it.each([800, 120])("launches declared names and reselects dormant names at width %i", async (value) => {
    width = value;
    vi.useFakeTimers();
    const launch = vi.spyOn(useWorkspaceLayoutStore.getState(), "launchDeclaredTab").mockImplementation(() => {});
    await mount(pane(1, { lifecycle: "declared", agentKind: "codex" }));
    await click(host.querySelector(".pane-active-heading"));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(launch).toHaveBeenCalledExactlyOnceWith("w", "p", "t0");
    expect(select).toHaveBeenCalledExactlyOnceWith("t0");
    select.mockClear(); launch.mockClear();
    await mount(pane(1, { agentKind: "codex", agentSessionId: "synthetic-resume" }));
    const openRecord = vi.spyOn(useDashboardViewStore.getState(), "openTranscriptTurnRequest").mockReturnValue(true);
    await click(host.querySelector(".pane-active-heading"));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(select).toHaveBeenCalledExactlyOnceWith("t0"); expect(openRecord).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    const completed: SessionAttention = { sessionId: "pty-0", sessionEpoch: 1, attentionId: "synthetic-done", kind: "done",
      detail: null, sessionRevision: 1, uiState: "done", stateSince: 1, occurrenceOrder: 1 };
    await act(async () => useSessionAttentionStore.setState({ dormantCompletionsBySession: { "pty-0": {
      receipt: { ptySessionId: "pty-0", agentKind: "codex", agentSessionId: "synthetic-resume", ptyGeneration: 1, savedAt: 1, bytes: 100 },
      tabIds: ["t0"], attention: completed,
    } } }));
    select.mockClear();
    await click(host.querySelector(".pane-active-heading"));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(openRecord).toHaveBeenCalledExactlyOnceWith("t0", { kind: "latest" });
    expect(select).not.toHaveBeenCalled();
    await mount(pane()); select.mockClear();
    await click(host.querySelector(".pane-active-heading"));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(select).not.toHaveBeenCalled();
  });
});

describe("review fixes 3 and 4: rendered session state", () => {
  const now = 1_000_000;
  const canonical = (kind: SessionAttention["kind"] = "input", uiState: SessionAttention["uiState"] = "waiting"): SessionAttention => ({
    sessionId: "pty-0", sessionEpoch: 3, sessionRevision: 4, attentionId: "attention", kind, uiState,
    detail: null, stateSince: now - 10_000, occurrenceOrder: 1,
  });
  const publish = (seat = sampleSeat("needs_answer"), kind: SessionAttention["kind"] = "input", uiState: SessionAttention["uiState"] = "waiting") => {
    useSessionAttentionStore.setState({ seatBySession: { "pty-0": seat }, attentionBySession: { "pty-0": canonical(kind, uiState) },
      statusSignalsBySession: { "pty-0": { health: "fresh", activity: "idle", lastEvidenceAt: Date.now(),
        lastMonitorAt: Date.now(), lastOutputAt: now, processStartedAt: 1 } } });
  };
  const brief = (turnStartedAt: number) => ({ ptySessionId: "pty-0", ptyGeneration: 3, ptyInstanceId: "instance",
    agentKind: "codex", agentSessionId: "conversation", serviceEpoch: "service", telemetryHealth: "live",
    operationalState: "idle", autonomy: { turnState: "complete", openToolCount: 0, armedBackgroundCount: 0,
      pendingNotificationCount: 0, turnStartedAt }, lastEventAt: now - 10_000, lastSuccessfulReadAt: now, updatedAt: now } as LiveSessionBrief);
  const stateText = () => host.querySelector(".pane-session-state")?.textContent;
  it.each(["paused", "first-subscription-paused", "between-ticks"])("review read-proof freshness keeps the real header current: %s", async scenario => {
    const at = Date.now() + 180_000;
    vi.useFakeTimers(); vi.setSystemTime(at); publish(sampleSeat("working", { turn_active: true }), "none", "working");
    useSessionAttentionStore.setState(state => ({ statusSignalsBySession: { "pty-0": { ...state.statusSignalsBySession["pty-0"], health: "stale" } } }));
    const current = { ...brief(at - 20_000), lastSuccessfulReadAt: at, operationalState: "running" as const,
      autonomy: { ...brief(at - 20_000).autonomy!, turnState: "active" as const } };
    useLiveBriefStore.setState({ briefsBySession: { "pty-0": current } });
    await mount(pane(1, { agentKind: "codex", agentSessionId: "conversation" }));
    try {
      if (scenario === "first-subscription-paused") await act(async () => root.render(null));
      if (scenario !== "between-ticks") act(() => { expect(beginTearoutOperation()).toBe(true); });
      vi.setSystemTime(at + (scenario === "between-ticks" ? 500 : 1_500));
      const observation = { ptySessionId: "pty-0", ptyGeneration: 3, ptyInstanceId: "instance", agentKind: "codex",
        agentSessionId: "conversation", serviceEpoch: "service", lastSuccessfulReadAt: Date.now() };
      await act(async () => useLiveBriefStore.getState().applyObservations([observation], new Set(["pty-0"])));
      if (scenario === "first-subscription-paused") await mount(pane(1, { agentKind: "codex", agentSessionId: "conversation" }));
      expect(stateText()).toBe("作業中");
    } finally { act(() => endTearoutOperation()); }
  });
  it.each(["paused", "first-subscription-paused", "between-ticks"])("review freshness keeps the real header current: %s", async scenario => {
    const at = Date.now() + 120_000;
    vi.useFakeTimers(); vi.setSystemTime(at); publish(sampleSeat("idle"), "none", "working");
    await mount(pane(1, { agentKind: "codex", agentSessionId: "conversation" }));
    try {
      if (scenario === "first-subscription-paused") await act(async () => root.render(null));
      if (scenario !== "between-ticks") act(() => { expect(beginTearoutOperation()).toBe(true); });
      vi.setSystemTime(at + (scenario === "between-ticks" ? 500 : 1_500));
      await act(async () => publish(sampleSeat("idle"), "none", "working"));
      if (scenario === "first-subscription-paused") await mount(pane(1, { agentKind: "codex", agentSessionId: "conversation" }));
      expect(stateText()).toBe("待機");
    } finally { act(() => endTearoutOperation()); }
  });
  it("keeps a quiet question, rejects a stopped sender, then recovers without the removed button", async () => {
    vi.useFakeTimers(); vi.setSystemTime(now); publish();
    await mount(pane(1, { agentKind: "codex", agentSessionId: "conversation" }));
    await act(async () => root.render(<><Harness /><DashboardButton /></>));
    expect(stateText()).toBe("要回答"); expect(host.querySelector(".cmux-your-turn")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(stateText()).toBe("要回答");
    await act(async () => useSessionAttentionStore.setState(state => ({ seatBySession: { "pty-0": sampleSeat("unknown") }, statusSignalsBySession: {
      "pty-0": { ...state.statusSignalsBySession["pty-0"], health: "stale" },
    } })));
    expect(stateText()).toBe("状態確認不能"); expect(host.querySelector(".cmux-your-turn")).toBeNull();
    await act(async () => publish());
    expect(stateText()).toBe("要回答"); expect(host.querySelector(".cmux-your-turn")).toBeNull();
  });

  it("shares one clock, pauses when hidden, refreshes on visibility and releases on unmount", async () => {
    vi.useFakeTimers(); vi.setSystemTime(now); publish();
    const intervals = vi.spyOn(globalThis, "setInterval"), cleared = vi.spyOn(globalThis, "clearInterval");
    await mount(pane(1, { agentKind: "codex" }));
    await act(async () => root.render(<><Harness /><DashboardButton /></>));
    const ticks = intervals.mock.calls.map((call, index) => ({ call, handle: intervals.mock.results[index].value })).filter(({ call }) => call[1] === 1_000);
    expect(ticks).toHaveLength(1);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(cleared).toHaveBeenCalledWith(ticks[0].handle);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(stateText()).toBe("要回答"); expect(host.querySelector(".cmux-your-turn")).toBeNull();
    const current = useWorkspaceListStore.getState().workspaces[0].panes[0];
    await act(async () => root.render(<PaneTabBar pane={current} workspaceId="w" isVisible={false} hasTerminalBuffer={() => true} />));
    const lastTick = intervals.mock.results.at(-1)!.value;
    expect(cleared).toHaveBeenCalledWith(lastTick);
  });

  it.each(["needsHuman", "running"] as const)("renders a fresh same-owner %s brief after canonical expiry", async (operationalState) => {
    vi.useFakeTimers(); vi.setSystemTime(now); publish(sampleSeat(operationalState === "needsHuman" ? "needs_answer" : "idle"), "none", "working");
    const current = { ...brief(now - 20_000), operationalState, autonomy: null };
    useLiveBriefStore.setState({ briefsBySession: { "pty-0": current } });
    useSessionAttentionStore.setState((state) => ({ statusSignalsBySession: {
      "pty-0": { ...state.statusSignalsBySession["pty-0"], health: "stale" },
    } }));
    await mount(pane(1, { agentKind: "codex", agentSessionId: "conversation" }));
    expect(stateText()).toBe(operationalState === "needsHuman" ? "要回答" : "待機");
    const workspace = useWorkspaceListStore.getState().workspaces[0];
    const [card] = buildDashboardCards([workspace], { metadataBySession: {}, volatileMetadataBySession: {},
      lastLogBySession: {}, lastLogAtBySession: {}, attentionBySession: useSessionAttentionStore.getState().attentionBySession,
      statusSignalsBySession: useSessionAttentionStore.getState().statusSignalsBySession,
      seatBySession: useSessionAttentionStore.getState().seatBySession,
      briefsBySession: { "pty-0": current }, seenAttentionByTab: new Map(),
      stallsBySession: {}, now, hasTerminalBuffer: () => true });
    expect(resolveDisplayState(card)).toBe(operationalState === "needsHuman" ? "needsHuman" : "idle");
  });
});

describe("asking for a new tab name", () => {
  const press = () => useTabNameStore.getState().presses;
  beforeEach(() => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null });
    useTabNameStore.setState({ names: {}, presses: {} });
  });

  it("offers it on a conversation, and says why the last one failed", async () => {
    await mount(pane(1, { agentId: "claude", agentKind: "claude", label: undefined }));
    await menu();
    expect(item("reset-name")).toBeNull();
    vi.mocked(emit).mockResolvedValueOnce(undefined);
    await click(item("rename-ai"));
    expect(emit).toHaveBeenCalledWith(PRESS_EVENT, { tabId: "t0", shown: expect.any(String) });
    expect(press().t0).toEqual({ state: "waiting", reason: "" });
    await act(async () => useTabNameStore.setState({ presses: { t0: { state: "failed", reason: "AI を呼べなかった" } } }));
    await menu();
    expect(item("rename-ai")?.textContent).toBe("名前を付け直す名前を付けられなかった: AI を呼べなかった");
  });

  it("lets the person retry when the request could not reach the naming window", async () => {
    const shown = "国語の動画直し";
    await mount(pane(1, { agentId: "claude", agentKind: "claude", label: undefined, displayName: shown, displayNameSource: "auto" }));
    await menu();
    vi.mocked(emit).mockRejectedValueOnce(new Error("offline"));
    await click(item("rename-ai"));
    expect(emit).toHaveBeenCalledWith(PRESS_EVENT, { tabId: "t0", shown });
    expect(press().t0).toEqual({ state: "failed", reason: "もう一度押してください" });
    await menu();
    expect(item("rename-ai")?.textContent).toContain("もう一度押してください");
    vi.mocked(emit).mockClear().mockResolvedValueOnce(undefined);
    await click(item("rename-ai"));
    expect(emit).toHaveBeenCalledWith(PRESS_EVENT, { tabId: "t0", shown });
    expect(press().t0).toEqual({ state: "waiting", reason: "" });
  });

  it("keeps the way back to automatic names on a tab a person named", async () => {
    await mount(pane(1, { agentId: "claude", agentKind: "claude", label: "私の名前", labelSource: "user" }));
    await menu();
    expect(item("rename-ai")).toBeNull();
    expect(item("reset-name")?.getAttribute("aria-disabled")).toBe("false");
  });

  it("hides the rename action on the same unnamed conversation when naming is switched off", async () => {
    await mount(pane(1, { agentId: "claude", agentKind: "claude", agentSessionId: "conversation", label: undefined }));
    await menu();
    expect(item("rename-ai")).not.toBeNull();
    await act(async () => { useAiSettingsStore.setState({ tabNamingAiEnabled: false }); });
    expect(item("rename-ai")).toBeNull();
    expect(item("reset-name")).not.toBeNull();
  });
});
