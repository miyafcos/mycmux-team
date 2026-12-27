// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), nextContext: 0, nextChannel: 0,
  terminalInstances: [] as Array<{
    dispose: ReturnType<typeof vi.fn>; buffer: { active: { type: string } };
    invalidate: () => void; paint: () => void;
  }>,
  observers: [] as Array<{ disconnect: ReturnType<typeof vi.fn>; target?: Element }>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
    id = ++mocks.nextChannel;
    onmessage?: (message: T) => void;
  },
  invoke: async (command: string, ...parameters: any[]) => {
    const args = parameters[0] ?? {};
    if (command === "get_session_attachment_contexts") return args.sessionIds.map((session_id: string) => ({
      backend_epoch: "fixture-backend", transfer_id: args.transferToken ?? null, transfer_token: args.transferToken ?? null,
      session_id, window_label: "main", window_incarnation: "fixture-window",
      attachment_epoch: ++mocks.nextContext, nonce: String(mocks.nextContext), existing_only: args.existingOnly,
    }));
    const result = await mocks.invoke(command, ...parameters);
    return command === "create_session" || command === "tearout_attach" ? result ?? args.attachmentContext : result;
  },
}));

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
  function rowEvent() {
    const listeners = new Set<(range: { start: number; end: number }) => void>();
    return {
      on(callback: (range: { start: number; end: number }) => void) {
        listeners.add(callback);
        return { dispose: () => listeners.delete(callback) };
      },
      fire(rows: number) { listeners.forEach(listener => listener({ start: 0, end: rows - 1 })); },
    };
  }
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
      registerDcsHandler: vi.fn(() => disposable()),
      registerEscHandler: vi.fn(() => disposable()),
    };
    buffer = {
      active: {
        type: "normal",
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
      const screen = document.createElement("div");
      screen.className = "xterm-screen";
      this.element.append(this.textarea, screen);
      container.appendChild(this.element);
    }

    attachCustomKeyEventHandler(): void {}
    focus(): void { this.textarea?.focus(); }
    refresh(): void {}
    reset(): void {}
    scrollToBottom(): void {}
    write(_data: string | Uint8Array, callback?: () => void): void { callback?.(); }
    writeln(): void {}
    getSelection(): string { return ""; }
    hasSelection(): boolean { return false; }
    onBinary(): { dispose: () => void } { return disposable(); }
    onData(callback: (data: string) => void): { dispose: () => void } { this.onDataCallback = callback; return disposable(); }
    private refreshRows = rowEvent();
    private rendered = rowEvent();
    _core = { _inputHandler: { onRequestRefreshRows: this.refreshRows.on } };
    onRender = this.rendered.on;
    invalidate(): void { this.refreshRows.fire(this.rows); }
    paint(): void { this.rendered.fire(this.rows); }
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


import XTermWrapper from "../../src/components/terminal/XTermWrapper";
import { evictTerminalCache, isTerminalParsingCurrentOutput } from "../../src/components/terminal/terminalCache";
import { stripTerminalMouseModeControlSequencesForSession } from "../../src/components/terminal/terminalMouseInputFilter";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAgentTabViewStore, AGENT_TAB_VIEW_KEY } from "../../src/stores/agentTabViewStore";
import { beginTerminalVisit } from "../../src/components/terminal/useTerminalVisit";
import { useComposerStore } from "../../src/stores/composerStore";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useUiStore } from "../../src/stores/uiStore";
import { focusController } from "../../src/lib/focusController";
import { endReplyStop } from "../../src/lib/interruptConversation";
import PaneTabBar from "../../src/components/workspace/PaneTabBar";
vi.mock("../../src/stores/liveBriefStore", async original => ({
  ...await original<typeof import("../../src/stores/liveBriefStore")>(), holdDetailSession: vi.fn(() => () => {}), connectLiveBriefStore: vi.fn(() => () => {}),
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: vi.fn() }));
let host: HTMLDivElement, root: Root, sequence = 0, sessionId: string, tabId: string;
async function render(visible = true, withHeader = false) {
  await act(async () => root.render(<div data-agent-tab-surface="true" style={{ position: "relative", height: 800, width: 720 }}>
    {withHeader && <PaneTabBar pane={useWorkspaceListStore.getState().workspaces[0].panes[0]} workspaceId="w" hasTerminalBuffer={() => true} />}
    <XTermWrapper workspaceId="w" sessionId={sessionId} command="powershell.exe" args={[]} agentId="shell-starter" agentKind="grok" historyVisible={visible} />
  </div>));
}
function publishConversation() {
  useLiveBriefStore.setState({
    briefsBySession: { [sessionId]: { ptySessionId: sessionId, agentKind: "grok", agentSessionId: "agent", serviceEpoch: "epoch", ptyInstanceId: "instance", ptyGeneration: 1, sourceRevision: 1, ptyInputRevision: 1, briefRevision: 1, telemetryHealth: "live", operationalState: "running" } as never },
    eventsBySession: { [sessionId]: [{ eventId: "u", sourceRevision: 1, occurredAt: Date.now(), sourceByteStart: 0, sourceByteEnd: 10, kind: { type: "userMessage", kind: "taskStart", text: "Fixture conversation", digest: "u" } }] },
  });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { constructor(private callback: ResizeObserverCallback) {} observe(target: Element) { this.callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as never); } disconnect() {} });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 720, bottom: 800, width: 720, height: 800, toJSON: () => ({}) });
  sessionId = `conversation-pty-${++sequence}`; tabId = `conversation-tab-${sequence}`;
  mocks.terminalInstances.length = 0; mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "get_terminal_config") return { font_size: 14, shell: "powershell.exe", background: "#000000", foreground: "#ffffff", ansi: [], windows_build_number: null };
    if (command === "get_session_scrollback") {
      // One byte of current output gives this terminal a real parse callback.
      const frame = new ArrayBuffer(49);
      new Uint8Array(frame).set([0x4d, 0x43, 0x53, 0x32]);
      new DataView(frame).setBigUint64(16, 1n, true);
      new Uint8Array(frame)[48] = 0x50;
      return frame;
    }
    return undefined;
  });
  useSettingsStore.setState({ agentTabContent: "terminal", conversationHistoryMode: "legacy", terminalRenderer: "dom", notificationsEnabled: false });
  useAgentTabViewStore.setState({ views: {}, visits: {} });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  useDashboardViewStore.setState({ open: false }); useLiveBriefStore.getState().reset();
  useSessionAttentionStore.setState({ attentionBySession: {}, statusSignalsBySession: {}, seatBySession: {} });
  useUiStore.setState({ activePaneId: sessionId, focusRevision: 0 });
  useWorkspaceListStore.setState({ activeWorkspaceId: "w", workspaces: [{ id: "w", name: "Fixture", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "p", sessionId, agentId: "shell-starter", activeTabId: tabId, tabs: [{ id: tabId, sessionId, agentId: "shell-starter", type: "terminal", agentKind: "grok" }] }] }] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); evictTerminalCache(sessionId); host.remove();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
describe("conversation overlay keeps the running terminal", () => {
  it("switches without recreating/unmounting xterm or resizing the PTY, and routes registered focus to the reply", async () => {
    await render(true, true);
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "create_session")).toHaveLength(1), { timeout: 5000 });
    await act(async () => new Promise(resolve => setTimeout(resolve, 150)));
    const input = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    const instance = mocks.terminalInstances[0];
    const counts = () => ({
      create: mocks.invoke.mock.calls.filter(([command]) => command === "create_session").length,
      resize: mocks.invoke.mock.calls.filter(([command]) => command === "resize_session").length,
    });
    const before = counts(), box = input.parentElement!.parentElement!.getAttribute("style");
    await act(async () => { publishConversation(); useSettingsStore.getState().setAgentTabContent("conversation"); });
    expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull();
    expect(input.isConnected).toBe(true);
    expect(input.parentElement!.parentElement!.getAttribute("style")).toBe(box);
    expect(input.parentElement!.parentElement!.hasAttribute("inert")).toBe(true);
    // The panel can render before its lazy reply controls. Mount them before testing focus routing.
    await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
    await vi.waitFor(() => expect(host.querySelector(".cmux-dashboard-composer-input")).not.toBeNull(), { timeout: 5000 });
    await act(async () => focusController.request("tab-click", { sessionId, focus: true }));
    await act(async () => new Promise(resolve => setTimeout(resolve, 100)));
    expect(document.activeElement).toBe(host.querySelector(".cmux-dashboard-composer-input"));
    const switches = () => [...host.querySelectorAll<HTMLButtonElement>(".pane-agent-content-switch > button")];
    expect(switches().map(button => [button.textContent, button.getAttribute("aria-pressed")])).toEqual([
      ["端末", "false"], ["会話", "true"],
    ]);
    expect(host.querySelector(".terminal-transcript-panel--tab .pane-agent-content-switch")).toBeNull();
    await act(async () => switches()[0].click());
    await act(async () => new Promise(resolve => setTimeout(resolve, 100)));
    expect(host.querySelector(".terminal-transcript-panel--tab")).toBeNull();
    expect(switches().map(button => button.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(useAgentTabViewStore.getState().views[tabId]).toBe("terminal");
    expect(host.querySelector(".xterm-helper-textarea")).toBe(input);
    expect(input.parentElement!.parentElement!.hasAttribute("inert")).toBe(false);
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(mocks.terminalInstances).toHaveLength(1); expect(counts()).toEqual(before);
  });
  it("keeps the unsent reply across a switch to the terminal and back while the setting stays on the terminal", async () => {
    publishConversation(); useComposerStore.setState({ draftBySession: {} });
    await render();
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "conversation"));
    await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
    const reply = () => host.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer-input");
    await vi.waitFor(() => expect(reply()).not.toBeNull(), { timeout: 5000 });
    await act(async () => useComposerStore.getState().setDraft(sessionId, "half written"));
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "terminal"));
    expect(reply()).toBeNull();
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "conversation"));
    await vi.waitFor(() => expect(reply()?.value).toBe("half written"), { timeout: 5000 });
    expect(mocks.terminalInstances).toHaveLength(1);
  });
  it("shows the running xterm for a slash command, and comes back with the next reply", async () => {
    publishConversation(); useSettingsStore.setState({ agentTabContent: "conversation" });
    useComposerStore.setState({ draftBySession: {}, dashboardOptimisticMessagesBySession: {}, dashboardRetryBySession: {} });
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "create_session")).toHaveLength(1), { timeout: 5000 });
    await vi.waitFor(() => expect(host.querySelector(".cmux-dashboard-composer-input")).not.toBeNull(), { timeout: 5000 });
    const terminalInput = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    const instance = mocks.terminalInstances[0];
    const send = vi.mocked(handleSocketCommand);
    send.mockClear();
    let complete!: (value: unknown) => void;
    send.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await act(async () => useComposerStore.getState().setDraft(sessionId, "/cost"));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="送信"]')!.click());
    expect(send).toHaveBeenCalledExactlyOnceWith("pane.send_text", { sessionId, text: "\x1b[200~/cost\x1b[201~", enter: true,
      expectedAgentKind: "grok", expectedAgentSessionId: "agent" });
    expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull();
    expect(host.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    await act(async () => complete({ confirmed: false, reason: "submit_unconfirmed" }));
    await vi.waitFor(() => expect(host.querySelector(".terminal-transcript-panel--tab")).toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(document.activeElement).toBe(terminalInput), { timeout: 5000 });
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    expect(localStorage.getItem(AGENT_TAB_VIEW_KEY) ?? "").not.toContain(tabId);
    expect(useComposerStore.getState().dashboardOptimisticMessagesBySession[sessionId] ?? []).toHaveLength(0);
    expect(useComposerStore.getState().draftBySession[sessionId] ?? "").toBe("");
    expect(host.querySelector(".xterm-helper-textarea")).toBe(terminalInput);
    expect(terminalInput.parentElement!.parentElement!.hasAttribute("inert")).toBe(false);
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(mocks.terminalInstances).toHaveLength(1);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "create_session")).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => useSessionAttentionStore.setState({
      seatBySession: { [sessionId]: sampleSeat("working", { turn_active: true, turn_started_at: Date.now() }) },
    }));
    await vi.waitFor(() => expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull(), { timeout: 5000 });
    // The keyboard was in the terminal that is covered now.
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(".cmux-dashboard-composer-input")), { timeout: 5000 });
    expect(mocks.terminalInstances).toHaveLength(1);
  });
  it("reads what a hidden terminal missed as soon as the conversation is taken off it", async () => {
    const hide = document.head.appendChild(document.createElement("style"));
    // From themeBackground.css, which this test does not load.
    hide.textContent = '[data-hanabi-terminal-surface][aria-hidden="true"] { visibility: hidden; }';
    const reads = () => mocks.invoke.mock.calls.filter(([command]) => command === "get_session_scrollback").length;
    try {
      await render();
      await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true), { timeout: 5000 });
      await act(async () => { publishConversation(); useSettingsStore.getState().setAgentTabContent("conversation"); });
      await vi.waitFor(() => expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull(), { timeout: 5000 });
      await act(async () => new Promise(resolve => setTimeout(resolve, 100)));
      expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
      const before = reads();
      await act(async () => beginTerminalVisit(tabId, sessionId));
      // The health check would notice after ten seconds; the person is looking now.
      await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true), { timeout: 1000 });
      expect(reads()).toBeGreaterThan(before);
    } finally { hide.remove(); }
  });
  it("does not take the keyboard from elsewhere when a visit to the terminal ends", async () => {
    publishConversation(); useSettingsStore.setState({ agentTabContent: "conversation" });
    await render();
    await vi.waitFor(() => expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull(), { timeout: 5000 });
    const visit = async () => {
      await act(async () => beginTerminalVisit(tabId, sessionId));
      await vi.waitFor(() => expect(host.querySelector(".terminal-transcript-panel--tab")).toBeNull(), { timeout: 5000 });
      await act(async () => new Promise(resolve => setTimeout(resolve, 100)));
      elsewhere.focus();
    };
    const back = async () => {
      await vi.waitFor(() => expect(host.querySelector(".cmux-dashboard-composer-input")).not.toBeNull(), { timeout: 5000 });
      await act(async () => new Promise(resolve => setTimeout(resolve, 100)));
    };
    const elsewhere = document.body.appendChild(document.createElement("input"));
    try {
      await visit();
      await act(async () => useSessionAttentionStore.setState({
        seatBySession: { [sessionId]: sampleSeat("working", { turn_active: true, turn_started_at: Date.now() }) },
      }));
      await back();
      expect(document.activeElement).toBe(elsewhere);
      // A person who chooses the conversation during a visit goes to its reply field.
      await visit();
      await act(async () => useAgentTabViewStore.getState().setView(tabId, "conversation"));
      await back();
      expect(document.activeElement).toBe(host.querySelector(".cmux-dashboard-composer-input"));
    } finally { elsewhere.remove(); }
  });
  it("routes a click through the PTY queue only when the running terminal accepts input", async () => {
    await render();
    await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true), { timeout: 5000 });
    const screen = host.querySelector<HTMLElement>(".xterm-screen")!;
    mocks.terminalInstances[0].buffer.active.type = "alternate";
    mocks.terminalInstances[0].paint();
    const point = { bubbles: true, clientX: 94, clientY: 150 };
    const click = () => {
      const init = { ...point, pointerType: "mouse", isPrimary: true, button: 0 };
      screen.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1 }));
      screen.dispatchEvent(new PointerEvent("pointerup", init));
    };
    const writes = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session");
    const data = "\x1b[<0;11;5M\x1b[<0;11;5m";

    // The agent fallback still forwards a wheel tick, but cannot enable clicks.
    await act(async () => {
      click();
      screen.dispatchEvent(new WheelEvent("wheel", { ...point, deltaY: 40, cancelable: true }));
    });
    expect(writes()).toEqual([["write_to_session", { sessionId, data: "\x1b[<65;11;5M" }]]);
    mocks.invoke.mockClear();

    stripTerminalMouseModeControlSequencesForSession(sessionId, "\x1b[?1000;1006h");
    const defer = vi.spyOn(focusController, "deferHoverFocusReport").mockReturnValueOnce(true);
    const accept = vi.spyOn(focusController, "shouldAcceptTerminalInput").mockReturnValueOnce(false);
    mocks.terminalInstances[0].invalidate();
    click();
    expect(defer).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    mocks.terminalInstances[0].paint();
    click();
    expect(defer).toHaveBeenCalledWith(sessionId, data, expect.any(Function));
    expect(accept).not.toHaveBeenCalled();
    click();
    expect(accept).toHaveBeenCalledWith(sessionId);
    expect(writes()).toEqual([]);

    await act(async () => click());
    expect(writes()).toEqual([["write_to_session", { sessionId, data }]]);
    await act(async () => { publishConversation(); useSettingsStore.getState().setAgentTabContent("conversation"); });
    expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull();
    click();
    expect(writes()).toHaveLength(1);
  });
  const writes = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session");
  const escape = async (panel: HTMLElement) => {
    await act(async () => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  };
  const turnStart = Date.now();
  const running = (at = turnStart) => sampleSeat("working", { turn_active: true, turn_started_at: at });
  const attend = (seat: ReturnType<typeof sampleSeat>, uiState: string, kind = "none", health = "fresh",
    hookTurnActiveAt: number | null = uiState === "working" ? turnStart : null) => useSessionAttentionStore.setState({
    attentionBySession: { [sessionId]: { sessionId, sessionEpoch: 1, attentionId: null, kind, detail: null,
      sessionRevision: 1, uiState, stateSince: Date.now(), occurrenceOrder: 1 } as never },
    statusSignalsBySession: { [sessionId]: { activity: "running_silent", health, lastOutputAt: Date.now(),
      lastMonitorAt: Date.now(), lastEvidenceAt: Date.now(), processStartedAt: null, hookTurnActiveAt } as never },
    seatBySession: { [sessionId]: seat },
  });
  it("blocks hidden-terminal data and cancels a running grok turn with one Ctrl+C", async () => {
    publishConversation(); attend(running(), "working"); useSettingsStore.setState({ agentTabContent: "conversation" });
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true), { timeout: 5000 });
    const panel = host.querySelector<HTMLElement>(".terminal-transcript-panel--tab")!;
    panel.focus();
    await act(async () => {
      (mocks.terminalInstances[0] as unknown as { onDataCallback: (data: string) => void }).onDataCallback("accidental input");
      panel.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(writes()).toHaveLength(0);
    await escape(panel);
    await escape(panel);
    expect(writes()).toEqual([["write_to_session", { sessionId, data: "\x03" }]]);
    // The turn that was stopped may still read as working: no time makes a second Ctrl+C right for it.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_000);
    await act(async () => attend(running(), "working", "none", "fresh", turnStart + 2_000));
    await escape(panel);
    expect(writes()).toHaveLength(1);
    // A new reply is cancellable even if the old notification has not caught up.
    await act(async () => attend(running(turnStart + 3_000), "done", "done", "stale"));
    await escape(panel);
    expect(writes()).toHaveLength(2);
    now.mockRestore();
  });
  it("cancels a grok reply once when approval is pending but the turn is still active", async () => {
    publishConversation();
    attend(sampleSeat("needs_answer", {
      turn_active: true, turn_started_at: turnStart, ask: { kind: "approval", blocking: true, count: 1, since: turnStart },
    }), "waiting", "approval");
    useSettingsStore.setState({ agentTabContent: "conversation" });
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true), { timeout: 5000 });
    const panel = host.querySelector<HTMLElement>(".terminal-transcript-panel--tab")!;
    await escape(panel);
    await escape(panel);
    expect(writes()).toEqual([["write_to_session", { sessionId, data: "\x03" }]]);
  });
  // The brief keeps operationalState "running" in every case, as Rust does after a finished turn.
  it.each([
    ["the turn ended", () => attend(sampleSeat("ended"), "done", "done")],
    ["the turn ended and the signals are stale", () => attend(sampleSeat("ended"), "done", "done", "stale")],
    ["there is no attention", () => {}],
    ["it only printed something, and no turn was reported", () => attend(sampleSeat("idle"), "working", "none", "fresh", null)],
    ["the seat says no turn runs, whatever the notification still says", () => attend(sampleSeat("ended"), "working")],
    ["grok is awaiting approval", () => attend(sampleSeat("needs_answer", {
      turn_active: false, turn_started_at: turnStart, ask: { kind: "approval", blocking: true, count: 1, since: turnStart },
    }), "waiting", "approval")],
    ["only background work is left despite the old running signal", () => attend(sampleSeat("background", {
      turn_active: false, turn_started_at: turnStart, work: { count: null, shown: null, kinds: [] },
    }), "working")],
  ])("sends grok nothing when %s", async (_case, arrange) => {
    publishConversation(); arrange(); useSettingsStore.setState({ agentTabContent: "conversation" });
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true), { timeout: 5000 });
    const panel = host.querySelector<HTMLElement>(".terminal-transcript-panel--tab")!;
    await escape(panel);
    await escape(panel);
    expect(writes()).toHaveLength(0);
  });
  it.each(["claude", "claude-codex", "codex"])("keeps ESC for %s, running or not", async (kind) => {
    publishConversation(); useSettingsStore.setState({ agentTabContent: "conversation" });
    usePaneMetadataStore.setState({ volatileMetadata: { [sessionId]: { ptyAlive: true, liveAgentKind: kind } } });
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true), { timeout: 5000 });
    const panel = host.querySelector<HTMLElement>(".terminal-transcript-panel--tab")!;
    // Before the session has a state, only its record may tell of a question.
    const asks = (patch: object) => act(async () => useLiveBriefStore.setState(({ briefsBySession }) => ({
      briefsBySession: { [sessionId]: { ...briefsBySession[sessionId], agentKind: kind, ...patch } as LiveSessionBrief },
    })));
    await asks({ pendingInputKind: "permission", pendingPrompt: null });
    await escape(panel);
    await asks({ pendingInputKind: null, pendingPrompt: "どちらにしますか？" });
    await escape(panel);
    expect(writes()).toEqual([]);
    await asks({ pendingInputKind: null, pendingPrompt: null });
    await escape(panel);
    expect(writes()).toEqual([["write_to_session", { sessionId, data: "\x1b" }]]);
  });
  it.each(["claude", "claude-codex", "codex"])("does not turn down what %s asks with ESC, and stops a reply once", async (kind) => {
    publishConversation(); attend(running(), "working"); useSettingsStore.setState({ agentTabContent: "conversation" });
    usePaneMetadataStore.setState({ volatileMetadata: { [sessionId]: { ptyAlive: true, liveAgentKind: kind } } });
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true), { timeout: 5000 });
    const panel = host.querySelector<HTMLElement>(".terminal-transcript-panel--tab")!;
    for (const [ask, attention] of [["input", "input"], ["approval", "approval"]] as const) {
      await act(async () => attend(sampleSeat("needs_answer", { turn_active: true, turn_started_at: turnStart,
        ask: { kind: ask, blocking: true, count: 1, since: turnStart } }), "waiting", attention));
      await escape(panel);
    }
    // The seat hears of a question later than the notice does.
    await act(async () => attend(running(), "waiting", "input"));
    await escape(panel);
    await act(async () => attend(sampleSeat("ended"), "done", "done"));
    await escape(panel);
    expect(writes()).toEqual([]);
    await act(async () => attend(running(), "working"));
    await escape(panel);
    await escape(panel);
    expect(writes()).toEqual([["write_to_session", { sessionId, data: "\x1b" }]]);
    endReplyStop(sessionId);
  });
  it("detects an agent started inside a shell and releases the full view when the shell returns", async () => {
    useSettingsStore.setState({ agentTabContent: "conversation" });
    usePaneMetadataStore.setState({ volatileMetadata: { [sessionId]: { ptyAlive: true, liveAgentKind: null } } });
    await render(); expect(host.querySelector("[data-terminal-transcript-panel]")).toBeNull();
    await act(async () => {
      publishConversation();
      usePaneMetadataStore.setState({ volatileMetadata: { [sessionId]: { ptyAlive: true, liveAgentKind: "grok" } } });
    });
    expect(host.querySelector(".terminal-transcript-panel--tab")).not.toBeNull();
    await act(async () => usePaneMetadataStore.setState({ volatileMetadata: { [sessionId]: { ptyAlive: true, liveAgentKind: null } } }));
    expect(host.querySelector("[data-terminal-transcript-panel]")).toBeNull();
    expect(mocks.terminalInstances).toHaveLength(1);
  });
});

describe("terminal setting does not mount live strips", () => {
  it("does not create a 250ms strip timer in terminal mode", async () => {
    const intervals = vi.spyOn(window, "setInterval");
    publishConversation();
    await render();
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "create_session")).toHaveLength(1), { timeout: 5000 });
    expect(host.querySelector(".agent-tab-live-strip")).toBeNull();
    expect(host.querySelector(".terminal-transcript-panel--tab")).toBeNull();
    expect(intervals.mock.calls.filter(([, milliseconds]) => milliseconds === 250)).toHaveLength(0);
  });
});
