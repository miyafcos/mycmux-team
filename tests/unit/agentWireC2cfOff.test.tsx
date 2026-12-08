// @vitest-environment jsdom

import { act, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DashboardView } from "../../src/components/dashboard/DashboardView";
import { AgentTabConversation } from "../../src/components/terminal/AgentTabConversation";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import type { StateCreator } from "zustand";
import type { Workspace } from "../../src/types";

const subscriptions = vi.hoisted(() => vi.fn());
vi.mock("zustand", async original => {
  const { createStore, useStore, ...rest } = await original<typeof import("zustand")>();
  function bind<T>(initializer: StateCreator<T>) {
    const store = createStore(initializer);
    const initial = store.getInitialState();
    if (initial && typeof initial === "object" && "closed" in initial && "selection" in initial && "entries" in initial) {
      const subscribe = store.subscribe;
      store.subscribe = listener => {
        subscriptions();
        return subscribe(listener);
      };
    }
    return Object.assign((selector: (state: T) => unknown = state => state) => useStore(store, selector), store);
  }
  return { ...rest, createStore, useStore, create: (initializer?: StateCreator<unknown>) => initializer ? bind(initializer) : bind };
});
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false, invoke: vi.fn().mockResolvedValue(null), Channel: class {},
  convertFileSrc: (path: string) => path,
}));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(),
  onSavepointPublishProgress: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../src/stores/liveBriefStore", async original => ({ ...await original<object>(),
  connectLiveBriefStore: () => () => {}, syncDashboardEvents: vi.fn(), stopEventPolling: vi.fn(),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  default: () => null, hasMountedTerminal: () => false, hasTerminalBuffer: () => false,
  getTerminalWriteCounter: () => 0,
}));

const workspace: Workspace = {
  id: "sample-workspace", name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
  panes: [{
    id: "sample-place", activeTabId: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter",
    tabs: [{ id: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter", type: "terminal" }],
  }],
};

it("C2CR-001 does not subscribe the default-off pane, tab bar or dashboard to the trial store", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const root = createRoot(document.createElement("div"));
  try {
    expect(window.__MYCMUX_AGENT_WIRE_BOOT__).toBeUndefined();
    await act(async () => root.render(<>
      <TerminalPane pane={workspace.panes[0]!} workspaceId={workspace.id} />
      <DashboardView onClose={() => {}} />
    </>));
    expect(subscriptions).toHaveBeenCalledTimes(0);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("C2CR-001 keeps the v0.90.16 Fragment as the direct child of the normal conversation", () => {
  let immediateType: unknown;
  function Probe() {
    const result = AgentTabConversation({
      tabId: "ordinary-tab", sessionId: "ordinary-session", agentKind: "codex", visible: false, active: false,
      inputRef: { current: null }, onTerminal() {}, onEscape() {}, onVisible() {},
    });
    immediateType = result.type;
    return result;
  }

  renderToStaticMarkup(<Probe />);
  expect(immediateType).toBe(Fragment);
});
