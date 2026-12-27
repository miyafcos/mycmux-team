// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import { terminalPaneStrings } from "../../src/components/workspace/terminalPaneStrings";
import { markSeatsOpened } from "../../src/lib/ipc";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { selectTrialTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { Workspace } from "../../src/types";

// C3f1 stage review, round 2, F1B2-10: the pane's own tab strip is outside the conversation's root, so its
// "selected" rule has to match what the real PaneTabBar draws (aria-pressed), not a look-alike.

const native = vi.hoisted(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  return { invoke: vi.fn() };
});
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false, invoke: native.invoke, Channel: class {},
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", async original => ({ ...await original<object>(), listen: vi.fn(async () => () => {}) }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(),
  onSavepointPublishProgress: vi.fn().mockResolvedValue(() => {}),
  markSeatsOpened: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/lib/userPresence", () => ({ isUserPresent: () => true }));
vi.mock("../../src/stores/liveBriefStore", async original => ({ ...await original<object>(),
  connectLiveBriefStore: () => () => {}, syncDashboardEvents: vi.fn(), stopEventPolling: vi.fn(),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  default: () => null, hasMountedTerminal: () => false, hasTerminalBuffer: () => false,
  getTerminalWriteCounter: () => 0,
}));

const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const tabs: AgentWireTabProjection[] = [
  { place, tabId: "trial-tab", allocation: "trial-allocation-1", activity: "ready", hasHistory: false },
  { place, tabId: "trial-tab-2", allocation: "trial-allocation-2", activity: "ready", hasHistory: false },
];
const workspace: Workspace = {
  id: place.workspaceId, name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
  panes: [{ id: place.paneId, activeTabId: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter",
    tabs: [{ id: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter", type: "terminal" }] }],
};
let host: HTMLDivElement;
let root: Root;

function CurrentWindow() {
  const pane = useWorkspaceListStore(state => state.workspaces[0]!.panes[0]!);
  return <TerminalPane pane={pane} workspaceId={workspace.id} />;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media, media: query }));
  window.matchMedia = globalThis.matchMedia;
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  native.invoke.mockImplementation(async (_command, args) => {
    if (args?.request?.action === "placement") return { generation: "boot", revision: "1", tabs };
    if (args?.request?.action === "conversation") return { tabId: args.request.tabId, activity: "stopped", draft: "", hasHistory: false };
    return null;
  });
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  useTrialConversationStore.setState({ tabs, ready: true, entries: {}, selection: {}, closed: null });
  useDashboardViewStore.getState().close();
  selectTrialTab(place, "trial-tab-2");
  host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<CurrentWindow />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useSessionAttentionStore.getState().resetForTests();
});

// Splits a selector list at the commas that are not inside parentheses (:is(h1, h2) is one selector).
function splitSelectors(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let index = 0; index < list.length; index++) {
    if (list[index] === "(") depth++;
    else if (list[index] === ")") depth--;
    else if (list[index] === "," && depth === 0) {
      parts.push(list.slice(from, index).trim());
      from = index + 1;
    }
  }
  parts.push(list.slice(from).trim());
  return parts.filter(Boolean);
}

it("F1B2-10 draws the selected tab of the pane's strip with the weight of its rule", () => {
  const strip = host.querySelector("[data-trial-pane-tabs]")!;
  expect(strip).not.toBeNull();
  const buttons = Array.from(strip.querySelectorAll<HTMLButtonElement>("button[data-trial-tab]"));
  expect(buttons.map(button => button.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const bold = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, , body]) => /font-weight:\s*600\s*;/.test(body!))
    .flatMap(([, selector]) => splitSelectors(selector!));
  const weighted = (button: Element) => bold.some(selector => button.matches(selector));
  expect(buttons.map(weighted)).toEqual([false, true]);
});

it("draws a conversation tab like the pane's own tab, and marks only the shown one", () => {
  const strip = host.querySelector("[data-trial-pane-tabs]")!;
  const conversations = Array.from(strip.children);
  expect(conversations.map(tab => tab.className)).toEqual(["trial-conversation__tab", "trial-conversation__tab is-active"]);
  for (const tab of conversations) {
    expect((tab as HTMLElement).style.getPropertyValue("--agent-kind-color")).not.toBe("");
    expect(tab.querySelector("[data-trial-tab] svg, [data-trial-tab] img")).not.toBeNull();
  }
  const own = host.querySelector(".pane-active-heading")!;
  expect(own.classList.contains("is-active")).toBe(false);
  expect(own.getAttribute("aria-selected")).toBe("false");
});

it("moves a conversation tab's dot with the conversation's own state, not with the tab list read before", async () => {
  const [first] = Array.from(host.querySelectorAll<HTMLElement>("[data-trial-pane-tabs] [data-mark-source]"));
  const seen = () => [first!.querySelector("[role=img][title]")?.getAttribute("title") ?? null, first!.style.opacity];
  const live = (activity: AgentWireTabProjection["activity"]) => act(async () => useTrialConversationStore.setState(state => ({
    entries: { ...state.entries, "trial-tab": { ownsLive: true, live: { status: {
      activity, activeTurnId: activity === "ready" ? null : "turn", pending: activity === "awaitingAnswer" ? [{}] : [] } } } as never },
  })));
  expect(seen()).toEqual([null, "1"]);
  await live("turning");
  const working = seen();
  expect(working[0]).not.toBeNull();
  await live("awaitingAnswer");
  expect(seen()[0]).not.toBeNull();
  expect(seen()[0]).not.toBe(working[0]);
  await live("ready");
  expect(seen()).toEqual([null, "1"]);
  await act(async () => useTrialConversationStore.setState(state => ({
    entries: { ...state.entries, "trial-tab": { stopped: true } },
  })));
  expect(seen()).toEqual([null, "0.45"]);
});

it("requires a fresh second of terminal text after a trial conversation covers it", async () => {
  vi.useFakeTimers();
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const terminal = host.querySelector<HTMLElement>("[data-agent-tab-content]")!;
  await act(async () => {
    selectTrialTab(place);
    useSessionAttentionStore.setState({ seatBySession: {
      "ordinary-session": sampleSeat("ended", { unread: true, turn_ended_at: 1_000 }),
    } });
  });
  expect(terminal.style.display).not.toBe("none");
  await pass(750);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-trial-tab="trial-tab"]')!.click());
  expect(terminal.style.display).toBe("none");
  await pass(1_500);
  expect(markSeatsOpened).not.toHaveBeenCalled();

  await act(async () => selectTrialTab(place));
  expect(terminal.style.display).not.toBe("none");
  await pass(750);
  expect(markSeatsOpened).not.toHaveBeenCalled();
  await pass(500);
  expect(markSeatsOpened).toHaveBeenCalledOnce();
});

it("offers no view switch while a trial conversation tab is selected", async () => {
  await act(async () => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes: [{ ...workspace.panes[0]!,
      tabs: [{ ...workspace.panes[0]!.tabs[0]!, agentKind: "claude" }] }] }] });
  });
  expect(host.querySelector(".pane-agent-content-switch")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${terminalPaneStrings.paneActions}"]`)!.click());
  expect(document.querySelector('[data-pane-action="agent-tab-content"]')).toBeNull();
});

