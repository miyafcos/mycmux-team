// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OverlayShell } from "../../src/components/common/OverlayShell";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import { dockLayout } from "../../src/lib/settingsDock";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { selectedTrialPaneTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { PaneTab, Workspace } from "../../src/types";

const native = vi.hoisted(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  return { invoke: vi.fn() };
});
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false, invoke: native.invoke, Channel: class {}, convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", async original => ({ ...await original<object>(), listen: vi.fn(async () => () => {}) }));
vi.mock("../../src/lib/ipc", async original => ({
  ...await original<object>(), onSavepointPublishProgress: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../src/stores/liveBriefStore", async original => ({
  ...await original<object>(), connectLiveBriefStore: () => () => {}, syncDashboardEvents: vi.fn(), stopEventPolling: vi.fn(),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  default: () => null, hasMountedTerminal: () => false, hasTerminalBuffer: () => false,
  getTerminalWriteCounter: () => 0,
}));
vi.mock("../../src/components/terminal/TrialConversation", () => ({ TrialConversation: () => null }));

const place = { workspaceId: "workspace", paneId: "pane" };
const trial = { place, tabId: "trial", allocation: "sample", activity: "ready" as const, hasHistory: false };
const ordinary: PaneTab = { id: "ordinary", sessionId: "one", agentId: "shell-starter", type: "terminal" };
const launch = vi.fn();
let host: HTMLDivElement;
let root: Root;

function Screen() {
  const pane = useWorkspaceListStore(state => state.workspaces[0].panes[0]);
  return <div data-cmux-app-screen="">
    <TerminalPane pane={pane} workspaceId={place.workspaceId} />
  </div>;
}

async function mount(tabs: PaneTab[], withTrial = false) {
  const workspace: Workspace = {
    id: place.workspaceId, name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
    panes: [{ id: place.paneId, activeTabId: ordinary.id, sessionId: ordinary.sessionId, agentId: ordinary.agentId, tabs }],
  };
  const conversations = withTrial ? [trial] : [];
  native.invoke.mockImplementation(async (_command, args) => args?.request?.action === "placement"
    ? { generation: "boot", revision: "1", tabs: conversations } : null);
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useTrialConversationStore.setState({ tabs: conversations, ready: true, entries: {}, selection: {}, closed: null });
  const dock = dockLayout({ viewportWidth: window.innerWidth, uiFontScale: 1, sidebarWidth: 280, pixelRatio: 1 });
  await act(async () => root.render(<>
    <Screen />
    <OverlayShell open onClose={() => {}} ariaLabel="Settings" dock={dock}><button>Settings</button></OverlayShell>
  </>));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1920 });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  window.matchMedia = globalThis.matchMedia;
  launch.mockClear();
  useWorkspaceLayoutStore.setState({ launchDeclaredTab: launch });
  useSettingsStore.setState({ declaredLaunchEnabled: true, agentTabContent: "terminal" });
  useDashboardViewStore.setState({ open: false, query: "keep this query" });
  useSessionAttentionStore.getState().resetForTests();
  host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const current = () => useWorkspaceListStore.getState().workspaces[0].panes[0];
const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
async function click(selector: string) {
  const target = find(selector);
  expect(target).not.toBeNull();
  await act(async () => target.click());
}

it.each([
  { width: 1920, expectedShift: 688 },
  { width: 1200, expectedShift: 640 },
  { width: 1081, expectedShift: 521 },
])("keeps the tab list on the visible side of a full-width pane at $width px", async ({ width, expectedShift }) => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  await mount([ordinary, { ...ordinary, id: "other", sessionId: "two" }]);
  const css = readFileSync("src/global.css", "utf8");
  const style = document.createElement("style");
  style.textContent = css.match(/[^{}]*\.pane-(?:heading-row|tabs-anchor)\s*\{[^{}]*\}/g)!.join("\n");
  host.append(style);
  const trigger = find(".pane-hidden-tabs");
  const anchor = trigger.parentElement!;
  const row = anchor.parentElement!;
  expect(getComputedStyle(row).display).toBe("flex");
  // jsdom does not lay out flex items. Resolve their order from the real dock stylesheet.
  const order = (e: Element) => Number(getComputedStyle(e).order || 0);
  expect(Array.from(row.children).sort((a, b) => order(a) - order(b))[0]).toBe(anchor);
  const pane = find("[data-dnd-pane-id]");
  expect(pane.style.width).toBe("100%");
  const shift = parseFloat(host.style.getPropertyValue("--cmux-dock-shift"));
  const edge = parseFloat(host.style.getPropertyValue("--cmux-dock-panel-width")) + 32;
  expect(shift).toBe(expectedShift);
  expect(shift).toBeGreaterThanOrEqual(edge);
  const button = new DOMRect(shift + 280 + 8, 40, 40, 24);
  expect(button.left).toBeGreaterThanOrEqual(edge);
  expect(button.right).toBeLessThan(window.innerWidth);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === trigger) return button;
    return this.matches(".pane-tab-menu") ? new DOMRect(0, 0, 300, 96) : new DOMRect();
  });
  await click(".pane-hidden-tabs");
  const menu = find(".pane-tab-menu");
  expect(menu.parentElement).toBe(host);
  expect(menu.style.visibility).toBe("visible");
  const left = parseFloat(menu.style.getPropertyValue("--cmux-tab-menu-left"));
  expect(left).toBe(button.right - 300);
  const rule = css.match(/\[data-settings-dock="side"\] > \.pane-tab-menu\s*\{[^}]*\}/)?.[0];
  expect(rule).toContain("left: max(var(--cmux-tab-menu-left), calc(var(--cmux-dock-panel-width) + 2 * var(--cmux-overlay-gutter)))");
  expect(Math.max(left, edge) + 300).toBeLessThan(window.innerWidth);
  await click('[data-menu-tab-id="other"]');
  expect(current().activeTabId).toBe("other");
  expect(find(".pane-active-heading").dataset.tabId).toBe("other");
  expect(find(".pane-tab-menu")).toBeNull();
});

it("switches from one ordinary tab to the trial conversation and back through their headings", async () => {
  await mount([ordinary], true);
  expect(find(".pane-hidden-tabs")).toBeNull();
  await click('[data-trial-tab="trial"]');
  expect(selectedTrialPaneTab(place)?.tabId).toBe("trial");
  expect(find(".pane-active-heading").getAttribute("aria-selected")).toBe("false");
  await click(".pane-active-heading-name");
  expect(selectedTrialPaneTab(place)).toBeUndefined();
  expect(find(".pane-active-heading").getAttribute("aria-selected")).toBe("true");
  expect(find('[data-trial-tab="trial"]').getAttribute("aria-pressed")).toBe("false");
});

it("only selects a declared or dormant tab and leaves the dashboard and query alone", async () => {
  const agentSessionId = "11111111-1111-4111-8111-111111111111";
  useSessionAttentionStore.setState({ dormantCompletionsBySession: { saved: {
    tabIds: ["dormant"],
    receipt: { ptySessionId: "saved", agentKind: "claude", agentSessionId, ptyGeneration: 1, savedAt: 1, bytes: 64 },
    attention: { sessionId: "saved", sessionEpoch: 1, attentionId: "id", kind: "done", detail: null,
      sessionRevision: 1, uiState: "done", stateSince: 1, occurrenceOrder: 1 },
  } } });
  await mount([ordinary,
    { ...ordinary, id: "declared", sessionId: "two", lifecycle: "declared", agentId: "claude" },
    { ...ordinary, id: "dormant", sessionId: "saved", agentKind: "claude", agentSessionId },
  ]);
  await click(".pane-hidden-tabs");
  await click('[data-menu-tab-id="declared"]');
  expect(current().activeTabId).toBe("declared");
  expect(find("[data-declared-tab-placeholder]")).not.toBeNull();
  expect(launch).not.toHaveBeenCalled();
  await click(".pane-hidden-tabs");
  const saved = '[data-menu-tab-id="dormant"]';
  expect(find(saved).title).toContain("休止中");
  await click(saved);
  expect(current().activeTabId).toBe("dormant");
  expect(useDashboardViewStore.getState()).toMatchObject({ open: false, query: "keep this query" });
});
