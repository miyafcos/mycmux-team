// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import { buildDashboardCards } from "../../src/components/dashboard/dashboardModel";
import LauncherPane from "../../src/components/workspace/LauncherPane";
import { launchItems } from "../../src/components/workspace/launcherModel";
import { launcherStrings as S } from "../../src/components/workspace/launcherStrings";
import { resolveTerminalCommandEnv } from "../../src/lib/terminalShellCommand";
import { resetWindowContextCacheForTests, windowLabel } from "../../src/lib/windowContext";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { fixture } from "./fixtures/paneClose";

const native = vi.hoisted(() => ({ label: "main", invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: native.invoke }));
vi.mock("@tauri-apps/api/window", async original => ({
  ...await original<object>(), getCurrentWindow: () => ({ label: native.label }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("../../src/stores/launcherDirsStore", () => {
  const dirs = { load: vi.fn(), view: { entries_exist: [], doc: {
    sections: [{ id: "recent", label: "Recent" }],
    entries: [{ id: "recent-dir", section: "recent", path: "/test/recent", label: "recent", source: "auto" }],
  } } };
  return { useLauncherDirsStore: (select: (state: typeof dirs) => unknown) => select(dirs) };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};
const catalog = launchItems();
const installed = Object.fromEntries(catalog.map(item => [item.target, true]));
const command = "echo launcher-cleanup-123";
const currentPane = () => useWorkspaceListStore.getState().workspaces[0].panes[0];
let host: HTMLDivElement, root: Root;

beforeEach(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  let revision = 0;
  native.invoke.mockReset().mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "get_window_tab_index") return [];
    if (cmd === "session_open_check") return { ...args, status: "ready", account_id: null };
    if (cmd === "agent_wire_status") return { generation: "boot", revision: String(++revision), tabs: [] };
    if (cmd === "agent_wire_close") throw new Error("trial_close_targets_changed");
    if (cmd === "detect_agent_services") return { status: "success", installed };
    if (cmd === "crsm_list_sessions") return {
      sessions: [{ id: "resume-test", kind: "codex", label: "Resume", preview: "Resume test",
        cwd: "/test/resume", last_activity: "2026-12-22T01:00:00Z", has_user_messages: true }],
      cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60_000, refreshing: false,
    };
    return null;
  });
  useAgentServiceDetectionStore.setState({ detection: { status: "success", installed } });
  useSettingsStore.setState({ launcherHiddenIds: [], agentServiceVisibility: {}, crsmShowCodex: true,
    savedClaudeLaunches: [{ name: "Saved", profile: {} }] });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  native.label = "main";
  resetWindowContextCacheForTests();
});

function button(title: string) {
  const el = Array.from(host.querySelectorAll("button")).find(item => item.title === title);
  expect(el, title).toBeDefined();
  return el!;
}

describe.each(["normal", "dashboard", "other window"])("launcher cleanup in %s", location => {
  it.each([...catalog.map(item => item.target), "terminal", "saved", "recent", "resume", "command"])(
    "keeps the new tab and the unrelated sibling after opening %s", async route => {
      native.label = location === "other window" ? "mycmux-w1" : "main";
      resetWindowContextCacheForTests();
      expect(windowLabel()).toBe(native.label);
      const workspace = fixture(1, 2);
      const pane = workspace.panes[0];
      const [launcher, sibling] = pane.tabs;
      launcher.type = "launcher";
      useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
      const dashboard = location === "dashboard";
      useDashboardViewStore.setState({ open: dashboard, chatColumnTabIds: [launcher.id, sibling.id],
        pinnedChatColumnTabIds: [launcher.id], activeChatColumn: 0, selectedTabId: launcher.id });
      const [card] = buildDashboardCards([workspace], {
        metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {}, lastLogAtBySession: {},
        attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {},
        now: 1, hasTerminalBuffer: () => false,
      });
      await act(async () => root.render(dashboard
        ? <ChatColumn card={card} events={[]} now={1} active pinned dragging={false} dropPreview={false}
            motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
            onActivate={vi.fn()} onTogglePin={vi.fn()} onClose={vi.fn()} onFocusComposer={vi.fn()}
            onJump={vi.fn()} onReorderKeyDown={vi.fn()} />
        : <LauncherPane workspaceId={workspace.id} paneId={pane.id} tabId={launcher.id}
            sessionId={launcher.sessionId} isActive />));

      const item = catalog.find(entry => entry.target === route);
      if (route === "recent") {
        await act(async () => button("/test/recent").click());
        expect(currentPane().tabs).toEqual([launcher, sibling]);
      }
      if (route === "command") {
        const input = host.querySelector<HTMLInputElement>("[data-launcher-pane] input")!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, command);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      const action = route === "command" ? host.querySelector<HTMLButtonElement>("[data-terminal-command]")!
        : route === "saved" ? host.querySelector<HTMLButtonElement>('button[aria-label="Saved"]')!
        : route === "resume" ? host.querySelector<HTMLButtonElement>('button[data-nav][title$="/test/resume"]')!
        : button(route === "claude-codex" ? S.hybridLaunchTooltip : item?.label ?? S.terminal);
      await act(async () => action.click());

      const next = currentPane();
      const created = next.tabs.find(tab => tab.id === next.activeTabId)!;
      expect(created.id).not.toBe(launcher.id);
      expect(created.id).not.toBe(sibling.id);
      expect(next.sessionId).toBe(created.sessionId);
      if (item?.kind === "web") expect(created).toMatchObject({ type: "web", presetId: route.slice(4) });
      else if (route === "resume") expect(created.agentSessionId).toBe("resume-test");
      else if (route === "command") expect(resolveTerminalCommandEnv(created.launchEnv!)?.MYCMUX_LAUNCH_COMMAND).toBe(command);
      else expect(created.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe(route === "saved" ? "claude" : item?.target ?? "shell");
      if (route === "recent") expect(created.cwd).toBe("/test/recent");
      if (dashboard) expect(useDashboardViewStore.getState()).toMatchObject({
        chatColumnTabIds: [created.id, sibling.id], pinnedChatColumnTabIds: [created.id], selectedTabId: created.id,
      });
      expect(next.tabs.map(tab => tab.id)).toEqual([sibling.id, created.id]);
      expect(native.invoke.mock.calls.filter(([cmd]) => cmd === "agent_wire_status" || cmd === "agent_wire_close")).toEqual([]);
    });
});
