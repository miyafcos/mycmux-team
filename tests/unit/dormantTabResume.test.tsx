// @vitest-environment jsdom
// Opening a stopped tab continues its conversation: the command that opened it never runs
// again, and a tab whose conversation cannot be named asks before anything starts.
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), nextContext: 0, alive: false,
  terminalInstances: [] as Array<{ dispose: ReturnType<typeof vi.fn>; writeln: ReturnType<typeof vi.fn> }>,
  observers: [] as Array<{ disconnect: ReturnType<typeof vi.fn>; target?: Element }>,
}));

vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  Channel: class<T> { onmessage?: (message: T) => void; },
  invoke: async (command: string, ...parameters: any[]) => {
    const args = parameters[0] ?? {};
    if (command === "get_session_attachment_contexts" && args.existingOnly && !mocks.alive) throw "tearout_session_not_alive";
    if (command === "get_session_attachment_contexts") return args.sessionIds.map((session_id: string) => ({
      backend_epoch: "fixture-backend", transfer_id: args.transferToken ?? null, transfer_token: args.transferToken ?? null,
      session_id, window_label: "main", window_incarnation: "fixture-window",
      attachment_epoch: ++mocks.nextContext, nonce: String(mocks.nextContext), existing_only: args.existingOnly,
    }));
    const result = await mocks.invoke(command, ...parameters);
    return command === "create_session" || command === "tearout_attach" ? result ?? args.attachmentContext : result;
  },
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", setTitle: vi.fn(async () => {}) }) }));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(() => Promise.resolve()),
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(() => Promise.resolve()) }));

vi.mock("allotment", async () => {
  const React = await import("react");
  const Pane = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Allotment = Object.assign(
    React.forwardRef(function MockAllotment(
      { children }: { children?: React.ReactNode },
      _ref: React.ForwardedRef<unknown>,
    ) {
      return <div data-allotment>{children}</div>;
    }),
    { Pane },
  );
  return { Allotment };
});

vi.mock("@xterm/xterm", () => {
  const disposable = () => ({ dispose: vi.fn() });
  class FakeTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    element: HTMLElement | undefined;
    textarea: HTMLTextAreaElement | undefined;
    onDataCallback: ((data: string) => void) | undefined;
    unicode = { activeVersion: "" };
    parser = {
      registerOscHandler: vi.fn(() => disposable()),
      registerCsiHandler: vi.fn(() => disposable()),
      registerEscHandler: vi.fn(() => disposable()),
    };
    buffer = {
      active: {
        length: 0,
        baseY: 0,
        cursorY: 0,
        viewportY: 0,
        getLine: () => undefined,
      },
    };
    dispose = vi.fn();

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      mocks.terminalInstances.push(this);
    }

    loadAddon(addon: { activate?: (terminal: FakeTerminal) => void }): void {
      addon.activate?.(this);
    }

    open(container: HTMLElement): void {
      this.element = document.createElement("div");
      this.textarea = document.createElement("textarea");
      this.textarea.className = "xterm-helper-textarea";
      this.element.appendChild(this.textarea);
      container.appendChild(this.element);
    }

    attachCustomKeyEventHandler(): void {}
    focus(): void { this.textarea?.focus(); }
    refresh(): void {}
    reset(): void {}
    scrollToBottom(): void {}
    write(_data: string | Uint8Array, callback?: () => void): void { callback?.(); }
    writeln = vi.fn();
    getSelection(): string { return ""; }
    onBinary(): { dispose: () => void } { return disposable(); }
    onData(callback: (data: string) => void): { dispose: () => void } { this.onDataCallback = callback; return disposable(); }
    onRender(): { dispose: () => void } { return disposable(); }
    onScroll(): { dispose: () => void } { return disposable(); }
    onSelectionChange(): { dispose: () => void } { return disposable(); }
    onTitleChange(): { dispose: () => void } { return disposable(); }
    onWriteParsed(): { dispose: () => void } { return disposable(); }
    registerLinkProvider(): { dispose: () => void } { return disposable(); }
    registerMarker(): { dispose: () => void } { return disposable(); }
  }
  return { Terminal: FakeTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    activate(): void {}
    dispose(): void {}
    fit(): void {}
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    activate(): void {}
    dispose(): void {}
    clearDecorations(): void {}
    findNext(): boolean { return false; }
    findPrevious(): boolean { return false; }
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class { activate(): void {} } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class { activate(): void {} } }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class { activate(): void {} dispose(): void {} } }));

import XTermWrapper, { evictTerminalCache } from "../../src/components/terminal/XTermWrapper";
import DetachedPaneShell from "../../src/components/layout/DetachedPaneShell";
import { toConfig } from "../../src/components/layout/SocketListener";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { getAgent, getDefaultAgent } from "../../src/lib/agents";
import { markSessionStarted } from "../../src/lib/agentDormancy";
import { buildGrokForkPaneOptions } from "../../src/lib/duplicateSession";
import { buildTerminalPaneLaunch, unnamedConversationKind } from "../../src/lib/terminalPaneLaunch";
import { restoreWorkspaceConfigs } from "../../src/lib/workspaceRestore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import type { DetachedWorkspace } from "../../src/lib/detachedPane";
import type { PaneTab, Workspace } from "../../src/types";

const agents = { getAgent, getDefaultAgent };
const SOURCE = "11111111-2222-4333-8444-555555555555";
const SAVED = "99999999-2222-4333-8444-555555555555";
const REQUEST = "first request text";
let host: HTMLDivElement;
let root: Root;
let sequence = 0;
const sessions: string[] = [];

function nextSession() {
  const id = `stopped-pty-${++sequence}`;
  sessions.push(id);
  return id;
}
function workspaceWith(tab: Partial<PaneTab> & { sessionId: string }): Workspace {
  const full: PaneTab = { id: `tab-${tab.sessionId}`, agentId: "shell-starter", type: "terminal", ...tab };
  return { id: "w", name: "Fixture", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "p", sessionId: full.sessionId, agentId: full.agentId, activeTabId: full.id, tabs: [full] }] };
}
function setWorkspace(workspace: Workspace) {
  useWorkspaceListStore.setState({ activeWorkspaceId: workspace.id, workspaces: [workspace] });
  return { pane: workspace.panes[0], tab: workspace.panes[0].tabs[0] };
}
const creates = () => mocks.invoke.mock.calls.filter(([command]) => command === "create_session").map(call => call[1]);
const button = (name: string) => [...host.querySelectorAll("button")].find(item => item.textContent === name);
const panelText = () => host.querySelector("[data-agent-resume-recovery='missing']")?.textContent ?? "";
async function mountTab(visible = true) {
  const { pane, tab } = { pane: useWorkspaceListStore.getState().workspaces[0].panes[0], tab: useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0] };
  const launch = buildTerminalPaneLaunch(pane, tab, agents);
  await act(async () => root.render(<div style={{ position: "relative", height: 800, width: 720 }}>
    <XTermWrapper workspaceId="w" sessionId={tab.sessionId} command={launch.launchCommand} args={launch.launchArgs}
      launchEnv={launch.launchEnv} agentId={tab.agentId} agentKind={tab.agentKind} historyVisible={visible} />
  </div>));
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { constructor(private callback: ResizeObserverCallback) {} observe(target: Element) { this.callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as never); } disconnect() {} });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 720, bottom: 800, width: 720, height: 800, toJSON: () => ({}) });
  mocks.alive = false;
  mocks.terminalInstances.length = 0;
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "get_terminal_config") return { font_size: 14, shell: "powershell.exe", background: "#000000", foreground: "#ffffff", ansi: [], windows_build_number: null };
    if (command === "is_session_alive") return mocks.alive;
    if (command === "list_running_session_ids") return [];
    if (command === "get_session_status_snapshot") return { server_epoch: "fixture", seq: 1, sessions: [] };
    return undefined;
  });
  useSettingsStore.setState({ agentTabContent: "terminal", conversationHistoryMode: "legacy", terminalRenderer: "dom", notificationsEnabled: false, paneComposerEnabled: false });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const id of sessions.splice(0)) evictTerminalCache(id);
  host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("a stopped tab with a saved conversation", () => {
  it.each([["claude", "claude-code"], ["codex", "codex"]] as const)("resumes %s instead of running its launch command again", (kind) => {
    const { pane, tab } = setWorkspace(workspaceWith({ sessionId: nextSession(), agentKind: kind, agentSessionId: SAVED, commandArgv: [kind, REQUEST] }));
    const launch = buildTerminalPaneLaunch(pane, tab, agents);
    expect(launch.launchCommand).toBe(kind);
    expect(launch.launchArgs).toContain(SAVED);
    expect(launch.launchArgs).not.toContain(REQUEST);
  });
  it("still runs the command of a tab that has no conversation yet", () => {
    const { pane, tab } = setWorkspace(workspaceWith({ sessionId: nextSession(), commandArgv: ["claude", REQUEST] }));
    expect(buildTerminalPaneLaunch(pane, tab, agents).launchArgs).toEqual([REQUEST]);
  });
  it("resumes in a detached window too", async () => {
    const workspace = workspaceWith({ sessionId: nextSession(), agentKind: "claude", agentSessionId: SAVED, commandArgv: ["claude", REQUEST] });
    setWorkspace(workspace);
    await act(async () => root.render(<DetachedPaneShell workspace={{ ...workspace, detached: true } as DetachedWorkspace} />));
    await vi.waitFor(() => expect(creates()).toHaveLength(1), { timeout: 5000 });
    expect(creates()[0].args).toContain(SAVED);
    expect(creates()[0].args).not.toContain(REQUEST);
  });
});

describe("a stopped tab whose conversation cannot be named", () => {
  it("does not run a Grok copy's command again after a restart, and asks first", async () => {
    const options = buildGrokForkPaneOptions({ agentSessionId: SOURCE } as never, SAVED);
    const sessionId = nextSession();
    setWorkspace(workspaceWith({ sessionId, agentId: options.agentId, agentKind: options.agentKind, commandArgv: options.commandArgv }));
    const saved = JSON.parse(JSON.stringify(toConfig(useWorkspaceListStore.getState().workspaces[0])));
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    restoreWorkspaceConfigs([saved], { dockDetached: false });
    const restored = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0];
    sessions.push(restored.sessionId);
    await mountTab();
    await vi.waitFor(() => expect(panelText()).toContain("この会話の番号が分かりません"), { timeout: 5000 });
    expect(creates()).toHaveLength(0);
    expect(button("新しい会話で始める")).toBeDefined();
    expect(button("やめる")).toBeDefined();

    await act(async () => button("新しい会話で始める")!.click());
    await vi.waitFor(() => expect(creates()).toHaveLength(1), { timeout: 5000 });
    expect(creates()[0].command).toBe("grok");
    expect(creates()[0].args).not.toContain("--fork-session");
    expect(creates()[0].args).not.toContain(SOURCE);
    await vi.waitFor(() => expect(panelText()).toBe(""), { timeout: 5000 });
  });
  it.each(["claude", "codex", "grok", "claude-codex"] as const)(
    "asks before starting a %s command tab that was closed before its conversation had a number", async (kind) => {
      setWorkspace(workspaceWith({ sessionId: nextSession(), commandArgv: [kind, REQUEST] }));
      const saved = JSON.parse(JSON.stringify(toConfig(useWorkspaceListStore.getState().workspaces[0])));
      expect(saved.panes[0].tabs[0].agent_kind).toBe(kind);
      useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
      restoreWorkspaceConfigs([saved], { dockDetached: false });
      sessions.push(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].sessionId);
      await mountTab();
      await vi.waitFor(() => expect(panelText()).toContain("この会話の番号が分かりません"), { timeout: 5000 });
      expect(creates()).toHaveLength(0);
    });
  it("starts a new conversation without the first request, and asks again after being turned down", async () => {
    const sessionId = nextSession();
    setWorkspace(workspaceWith({ sessionId, agentId: "claude-code", agentKind: "claude", initialPrompt: REQUEST }));
    markSessionStarted(sessionId);
    await mountTab();
    await vi.waitFor(() => expect(button("やめる")).toBeDefined(), { timeout: 5000 });
    await act(async () => button("やめる")!.click());
    expect(panelText()).toBe("");
    expect(creates()).toHaveLength(0);
    expect(mocks.terminalInstances.flatMap(term => term.writeln.mock.calls).join()).toContain("起動しませんでした");

    await mountTab(false);
    await mountTab(true);
    await vi.waitFor(() => expect(button("新しい会話で始める")).toBeDefined(), { timeout: 5000 });
    await act(async () => button("新しい会話で始める")!.click());
    await vi.waitFor(() => expect(creates()).toHaveLength(1), { timeout: 5000 });
    expect(creates()[0].args).toContain("--session-id");
    expect(creates()[0].args).not.toContain(REQUEST);
  });
  it("attaches without asking while the terminal is still running", async () => {
    const sessionId = nextSession();
    setWorkspace(workspaceWith({ sessionId, agentId: "claude-code", agentKind: "claude" }));
    markSessionStarted(sessionId);
    mocks.alive = true;
    await mountTab();
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("tearout_attach", expect.objectContaining({
      sessionId, attachmentContext: expect.objectContaining({ existing_only: true }),
    })), { timeout: 5000 });
    expect(creates()).toHaveLength(0);
    expect(panelText()).toBe("");
  });
  it.each(["get_session_attachment_contexts", "tearout_attach"])(
    "asks before starting over if a command tab exits at %s after a positive liveness check", async (exitAt) => {
      const sessionId = nextSession();
      setWorkspace(workspaceWith({ sessionId, commandArgv: ["claude", REQUEST] }));
      markSessionStarted(sessionId);
      mocks.alive = exitAt === "tearout_attach";
      const invoke = mocks.invoke.getMockImplementation()!;
      mocks.invoke.mockImplementation(async (command, ...args) => {
        if (command === "is_session_alive") return true;
        if (command === "tearout_attach" && command === exitAt) throw "tearout_session_not_alive";
        return invoke(command, ...args);
      });
      await mountTab();
      await vi.waitFor(() => expect(panelText()).toContain("この会話の番号が分かりません"), { timeout: 5000 });
      expect(creates()).toHaveLength(0);
      await act(async () => button("新しい会話で始める")!.click());
      await vi.waitFor(() => expect(creates()).toHaveLength(1), { timeout: 5000 });
      expect(creates()[0].args).not.toContain(REQUEST);
    });
  it("is not started by a command either", async () => {
    const sessionId = nextSession();
    setWorkspace(workspaceWith({ sessionId, agentId: "claude-code", agentKind: "claude" }));
    markSessionStarted(sessionId);
    await expect(handleSocketCommand("pane.start_tab", { sessionId })).rejects.toThrow("この会話の番号が分かりません");
    expect(creates()).toHaveLength(0);
  });
  it("asks only for agents whose conversation has a number", () => {
    const pane = { launchEnv: undefined };
    const tab = (extra: Partial<PaneTab>) => ({ id: "t", sessionId: "s", agentId: "shell-starter", ...extra });
    expect(unnamedConversationKind(pane, tab({}))).toBeNull();
    expect(unnamedConversationKind(pane, tab({ agentId: "shell" }))).toBeNull();
    expect(unnamedConversationKind(pane, tab({ agentId: "claude-code", agentSessionId: SAVED, agentKind: "claude" }))).toBeNull();
    expect(unnamedConversationKind(pane, tab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "codex" } }))).toBe("codex");
    expect(unnamedConversationKind(pane, tab({ launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" }, agentKind: "claude" }))).toBeNull();
    expect(unnamedConversationKind(pane, tab({ launchEnv: { MYCMUX_HANDOFF: "1" }, agentKind: "claude" }))).toBeNull();
    expect(unnamedConversationKind(pane, tab({ commandArgv: ["codex", REQUEST] }))).toBe("codex");
  });
});
