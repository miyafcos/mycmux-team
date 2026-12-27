// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), nextContext: 0, fitHeights: [] as number[],
  terminalInstances: [] as Array<{ dispose: ReturnType<typeof vi.fn> }>,
  observers: [] as Array<{ disconnect: ReturnType<typeof vi.fn>; target?: Element; notify: () => void }>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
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

    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
      this.textarea?.addEventListener("keydown", handler);
    }
    focus(): void { this.textarea?.focus(); }
    refresh(): void {}
    reset(): void {}
    scrollToBottom(): void {}
    write(_data: string | Uint8Array, callback?: () => void): void { callback?.(); }
    writeln(): void {}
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
    terminal?: { element?: HTMLElement; rows: number };
    activate(terminal: { element?: HTMLElement; rows: number }): void { this.terminal = terminal; }
    dispose(): void {}
    fit(): void {
      const height = this.terminal?.element?.parentElement?.getBoundingClientRect().height;
      if (height !== undefined) { mocks.fitHeights.push(height); this.terminal!.rows = Math.floor(height / 20); }
    }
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


import { markSessionFrontendActivity } from "../../src/lib/agentDormancy";
import { observeSessionInput } from "../../src/lib/inputLineDraft";
import XTermWrapper from "../../src/components/terminal/XTermWrapper";
import PaneTabBar from "../../src/components/workspace/PaneTabBar";
import { terminalPaneStrings } from "../../src/components/workspace/terminalPaneStrings";
import { agentTabStrings } from "../../src/components/terminal/agentTabStrings";
import { DetachedContentSwitch } from "../../src/components/terminal/ContentSwitch";
import { TERMINAL_SEARCH_EVENT } from "../../src/components/terminal/terminalSearchEvents";
import { evictTerminalCache } from "../../src/components/terminal/terminalCache";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAgentTabViewStore } from "../../src/stores/agentTabViewStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useUiStore } from "../../src/stores/uiStore";
import type { TranscriptPage } from "../../src/lib/livebrief";

vi.mock("../../src/stores/liveBriefStore", async original => ({
  ...await original<typeof import("../../src/stores/liveBriefStore")>(),
  holdDetailSession: vi.fn(() => () => {}), connectLiveBriefStore: vi.fn(() => () => {}),
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: vi.fn() }));

let host: HTMLDivElement, root: Root, sequence = 0, sessionId: string, tabId: string;
let agentKind: "claude" | "grok";
const originalSetView = useAgentTabViewStore.getState().setView;
const archivePage = (): TranscriptPage => ({
  readerId: "search-request-fixture", sourceGeneration: "generation", snapshotEnd: "10",
  items: [{ occurrenceId: "archive:0:0", sourceStart: "0", sourceEnd: "10", slot: 0, kind: "assistant",
    timestamp: Date.now(), text: "Fixture response", bodyRef: null, callId: null, tool: null, target: null, aliases: [] }],
  olderCursor: null, newerCursor: "tail", latestCursor: "latest", scanContinuation: null,
  reachedStart: true, reachedFence: true, diagnostics: [],
});
const panel = () => host.querySelector<HTMLElement>(".terminal-transcript-panel--tab")!;
const segment = (view: "terminal" | "conversation") =>
  host.querySelectorAll<HTMLButtonElement>(".pane-agent-content-switch > button")[view === "terminal" ? 0 : 1]!;
const shownWord = () => host.querySelector(".pane-agent-content-switch > [aria-pressed=true]")?.textContent;
const reply = () => host.querySelector<HTMLTextAreaElement>(".cmux-dashboard-composer-input")!;
const transcriptSearch = () => host.querySelector<HTMLInputElement>("[data-transcript-search-input]");
const terminalSearch = () => host.querySelector<HTMLInputElement>("[data-terminal-search] input");

async function render(kind: "claude" | "grok" = "claude", empty = false, withHeader = false) {
  agentKind = kind;
  useLiveBriefStore.setState({
    briefsBySession: { [sessionId]: { ptySessionId: sessionId, agentKind, agentSessionId: "agent",
      serviceEpoch: "epoch", ptyInstanceId: "instance", ptyGeneration: 1, sourceRevision: 1,
      ptyInputRevision: 1, briefRevision: 1, telemetryHealth: "live", operationalState: "running" } as never },
    eventsBySession: { [sessionId]: empty ? [] : [{ eventId: "u", sourceRevision: 1, occurredAt: Date.now(),
      sourceByteStart: 0, sourceByteEnd: 10, kind: { type: "userMessage", kind: "taskStart", text: "Fixture request", digest: "u" } }] },
  });
  await act(async () => root.render(<div data-agent-tab-surface="true" data-dnd-pane-id={withHeader ? "p" : undefined}
    data-dnd-workspace-id={withHeader ? "w" : undefined} data-session-id={withHeader ? sessionId : undefined}
    style={{ position: "relative", height: 800, width: 720 }}>
    {withHeader ? <PaneTabBar pane={useWorkspaceListStore.getState().workspaces[0].panes[0]} workspaceId="w" hasTerminalBuffer={() => true} /> : null}
    <XTermWrapper workspaceId="w" sessionId={sessionId} command="powershell.exe" args={[]}
      agentId="shell-starter" agentKind={agentKind} />
  </div>));
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "create_session")).toHaveLength(1), { timeout: 10000 });
  if (empty) {
    await vi.waitFor(() => expect(host.querySelector("[data-agent-tab-fallback=empty]")).not.toBeNull(), { timeout: 10000 });
  } else {
    await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
    await vi.waitFor(() => {
      expect(panel()).not.toBeNull(); expect(reply()).not.toBeNull();
      expect(host.querySelector(".xterm-helper-textarea")?.parentElement?.parentElement?.hasAttribute("inert")).toBe(true);
    }, { timeout: 10000 });
  }
}
async function openMenu() {
  await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${terminalPaneStrings.paneActions}"]`)!.click());
  const menu = document.querySelector<HTMLElement>(".pane-actions-menu")!;
  expect(menu).not.toBeNull();
  return menu;
}

async function requestSearch(id = sessionId) {
  await act(async () => window.dispatchEvent(new CustomEvent(TERMINAL_SEARCH_EVENT, { detail: { sessionId: id } })));
}
async function key(target: Element, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true,
    bubbles: true, cancelable: true, ...options });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}
function expectVisibleConversationSearch() {
  expect(transcriptSearch()).not.toBeNull();
  expect(panel().querySelector(".terminal-transcript-panel__head[data-tab-search-open] [data-transcript-search-input]")).toBe(transcriptSearch());
  expect(document.activeElement).toBe(transcriptSearch());
  expect(host.querySelector("[data-terminal-search]")).toBeNull();
}
function expectNoPtyWrites() {
  expect(mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session")).toHaveLength(0);
  expect(handleSocketCommand).not.toHaveBeenCalled();
}
async function typeInFocusedSearch(text: string) {
  const input = transcriptSearch()!;
  expect(document.activeElement).toBe(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.value).toBe(text);
  expect(useComposerStore.getState().draftBySession[sessionId] ?? "").toBe("");
  expectNoPtyWrites();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const notify = () => this.callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as never);
      mocks.observers.push({ target, notify, disconnect: vi.fn() });
      notify();
    }
    disconnect() {}
  });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0,
    right: 720, bottom: 800, width: 720, height: 800, toJSON: () => ({}) });
  sessionId = `conversation-search-${++sequence}`; tabId = `conversation-search-tab-${sequence}`;
  mocks.observers.length = 0; mocks.fitHeights.length = 0; mocks.terminalInstances.length = 0; mocks.invoke.mockReset(); vi.mocked(handleSocketCommand).mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "get_terminal_config") return { font_size: 14, shell: "powershell.exe", background: "#000000",
      foreground: "#ffffff", ansi: [], windows_build_number: null };
    if (command === "read_agent_session_mappings") return agentKind === "claude"
      ? { [sessionId]: { agent_kind: "claude", session_id: "agent" } } : {};
    if (command === "open_transcript_history") return archivePage();
    if (command === "refresh_transcript_history_tail") return { ...archivePage(), items: [] };
    if (command === "heartbeat_transcript_history") return { hasNewBytes: false };
    return undefined;
  });
  useSettingsStore.setState({ agentTabContent: "conversation", conversationHistoryMode: "manual",
    terminalRenderer: "dom", notificationsEnabled: false, showTerminalHistoryButton: true });
  useKeybindingStore.getState().resetAll(); useAgentTabViewStore.setState({ views: {}, conversationTabs: {} });
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, commandKindBySession: {},
    dashboardOptimisticMessagesBySession: {}, dashboardRetryBySession: {} });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  useSessionAttentionStore.getState().resetForTests();
  useDashboardViewStore.setState({ open: false }); useLiveBriefStore.getState().reset();
  useUiStore.setState({ activePaneId: sessionId, focusRevision: 0 });
  useWorkspaceListStore.setState({ activeWorkspaceId: "w", workspaces: [{ id: "w", name: "Fixture",
    gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "p", sessionId, agentId: "shell-starter", activeTabId: tabId,
      tabs: [{ id: tabId, sessionId, agentId: "shell-starter", type: "terminal", agentKind: "claude" }] }] }] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); evictTerminalCache(sessionId); host.remove();
  useKeybindingStore.getState().resetAll(); vi.restoreAllMocks();
  // Zustand snapshots copy spied actions, so restore the action on the current snapshot too.
  useAgentTabViewStore.setState({ setView: originalSetView });
  vi.unstubAllGlobals();
});

describe("conversation destinations in the pane menu", () => {
  it.each(["first", "images"] as const)("lands on the requested message from the %s action", async action => {
    const page = archivePage();
    page.items = ["First request", "Request with a picture", "Latest request"].map((text, index) => ({
      ...page.items[0], kind: "user" as const, text, occurrenceId: `archive:${index}:0`,
      sourceStart: String(index), sourceEnd: String(index + 1),
    }));
    page.items[1].images = [{ id: "menu-picture", mime: "image/png" }];
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: any[]) => {
      if (command === "open_transcript_history" || command === "read_transcript_history_page") return page;
      if (command === "read_transcript_history_image") return new ArrayBuffer(1);
      return base(command, ...rest);
    });
    vi.stubGlobal("IntersectionObserver", undefined);
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:menu-picture"; }
      static revokeObjectURL() {}
    });
    vi.spyOn(await import("../../src/lib/attachmentPreviews"), "thumbnail").mockResolvedValue(new Blob(["preview"]));
    await render("claude", false, true);

    await vi.waitFor(() => expect(panel().querySelectorAll(".cmux-archive-log [data-archive-row]")).toHaveLength(3));
    // jsdom has no layout. Start with only the last message in view.
    const log = panel().querySelector<HTMLElement>(".cmux-archive-log")!;
    const rows = [...log.querySelectorAll<HTMLElement>("[data-archive-row]")];
    const height = log.getBoundingClientRect().height;
    expect(height).toBeGreaterThan(0);
    Object.defineProperties(log, { clientHeight: { value: height }, scrollHeight: { value: height * rows.length } });
    log.scrollTop = height * 2;
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () => new DOMRect(0, index * height - log.scrollTop, 720, height);
    });
    expect(rows[2].getBoundingClientRect().top).toBe(0);

    const menu = await openMenu();
    const entry = menu.querySelector<HTMLButtonElement>(`[data-pane-action="conversation-${action}"]`)!;
    expect(entry.textContent).toBe(action === "first" ? "会話の最初へ" : "会話の画像");
    await act(async () => entry.click());
    if (action === "images") {
      const thumbnail = document.querySelector<HTMLButtonElement>('.cmux-image-gallery [aria-label="画像1を拡大"]')!;
      expect(thumbnail.querySelector("img")).not.toBeNull();
      await act(async () => thumbnail.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="この発言へ移動"]')!.click());
      expect(document.querySelector(".cmux-image-gallery")).toBeNull();
    }
    const target = action === "first" ? 0 : 1;
    expect(log.scrollTop).toBe(target * height);
    expect(log.contains(rows[target])).toBe(true);
    expect(rows[target].getBoundingClientRect().top).toBe(log.getBoundingClientRect().top);
    expect(rows[target].textContent).toContain(page.items[target].text);
    expect(useDashboardViewStore.getState().userTurnRequests[tabId]).toBeUndefined();
    expectNoPtyWrites();
  }, 15000);
});

describe("conversation search requests through the running terminal", () => {
  it("1: routes the menu event into visible conversation search and keeps typed text out of the PTY", async () => {
    await render();
    await act(async () => reply().focus());
    await requestSearch();
    expectVisibleConversationSearch();
    await typeInFocusedSearch("Fixture");
  }, 15000);

  it.each(["reply", "panel"])("2: handles the search shortcut from the %s without terminal search or PTY writes", async target => {
    await render();
    const focused = target === "reply" ? reply() : panel();
    await act(async () => focused.focus());
    const event = await key(focused);
    expectVisibleConversationSearch();
    expect(event.defaultPrevented).toBe(true);
    await typeInFocusedSearch("response");
  }, 15000);

  it("3: refocuses the already open conversation search without replacing or clearing it", async () => {
    await render("claude", false, true);
    expect(panel().querySelector(".terminal-transcript-panel__head")).toBeNull();
    const menu = await openMenu();
    const search = menu.querySelector<HTMLButtonElement>('[data-pane-action="search"]')!;
    expect(search.textContent).toBe(agentTabStrings.search);
    await act(async () => search.click());
    expectVisibleConversationSearch();
    await typeInFocusedSearch("Fixture");
    const input = transcriptSearch();
    await act(async () => reply().focus());
    await requestSearch();
    expectVisibleConversationSearch();
    expect(transcriptSearch()).toBe(input); expect(input!.value).toBe("Fixture");
    await act(async () => reply().focus());
    await requestSearch();
    expectVisibleConversationSearch(); expect(transcriptSearch()).toBe(input);
    expectNoPtyWrites();
  }, 15000);

  it("4: keeps the menu event opening terminal search after switching the same tab to terminal view", async () => {
    await render();
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "terminal"));
    expect(panel()).toBeNull();
    // The switch focuses the xterm a little later (a 0 ms timer, then an animation frame); a request inside that
    // window loses focus to it, which made this case depend on timing. Let that focus land first.
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(".xterm-helper-textarea")), { timeout: 10000 });
    await requestSearch();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)); });
    expect(terminalSearch()).not.toBeNull(); expect(document.activeElement).toBe(terminalSearch());
    expect(transcriptSearch()).toBeNull(); expectNoPtyWrites();
  }, 15000);

  it("5: leaves search unavailable and focus unchanged for a Grok recent-event conversation", async () => {
    await render("grok");
    expect(host.querySelector(".agent-tab-search-toggle")).toBeNull();
    for (const focused of [reply(), panel()]) {
      await act(async () => focused.focus());
      await requestSearch();
      expect(transcriptSearch()).toBeNull(); expect(terminalSearch()).toBeNull();
      expect(document.activeElement).toBe(focused);
      await key(focused);
      expect(transcriptSearch()).toBeNull(); expect(terminalSearch()).toBeNull();
      expect(document.activeElement).toBe(focused); expectNoPtyWrites();
    }
  }, 15000);

  it("handles a rebound search shortcut from the search field and preserves other assigned keys", async () => {
    await render();
    useKeybindingStore.getState().setOverride("terminal.search", "ctrl+alt+f");
    const bubble = vi.fn(); window.addEventListener("keydown", bubble);
    try {
      const unassigned = await key(reply());
      expect(unassigned.defaultPrevented).toBe(false); expect(transcriptSearch()).toBeNull();
      const rebound = { key: "f", ctrlKey: true, altKey: true, shiftKey: false };
      await key(reply(), rebound); expectVisibleConversationSearch();
      const input = transcriptSearch()!;
      bubble.mockClear();
      expect((await key(input, rebound)).defaultPrevented).toBe(true);
      expect(bubble).not.toHaveBeenCalled(); expectVisibleConversationSearch();
      const other = await key(input, { key: "Enter", code: "Enter" });
      expect(useKeybindingStore.getState().getActionsForEvent(other)).toContain("pane.zoom.toggle");
      expect(other.defaultPrevented).toBe(false); expect(bubble).toHaveBeenCalledTimes(1);
      expectVisibleConversationSearch(); expectNoPtyWrites();
    } finally { window.removeEventListener("keydown", bubble); }
  }, 15000);

  it("keeps terminal search available under a fallback strip and ignores events for other sessions", async () => {
    await render("grok", true);
    await requestSearch("another-session");
    expect(terminalSearch()).toBeNull(); expect(transcriptSearch()).toBeNull();
    await requestSearch();
    expect(terminalSearch()).not.toBeNull(); expect(document.activeElement).toBe(terminalSearch());
    expect(transcriptSearch()).toBeNull(); expectNoPtyWrites();
  }, 15000);
});

describe("legacy conversation search keeps the terminal covered", () => {
  function holdArchiveOpen(error?: string) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: any[]) => {
      if (command === "open_transcript_history") {
        await gate;
        if (error) throw new Error(error);
      }
      return base(command, ...rest);
    });
    return async () => { await act(async () => { release(); await gate; }); };
  }

  function expectCoveredSearch(input: HTMLInputElement) {
    expect(host.querySelector("[data-agent-tab-fallback]")).toBeNull();
    expect(panel()).not.toBeNull();
    const terminal = host.querySelector(".xterm-helper-textarea");
    expect(terminal).not.toBeNull();
    expect(terminal?.parentElement?.parentElement?.hasAttribute("inert")).toBe(true);
    expect(transcriptSearch()).toBe(input);
    expect(input.value).toBe("F");
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(terminal);
    expectNoPtyWrites();
  }

  it("1: keeps the search, cover and focus before and after a delayed archive opens", async () => {
    useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    const release = holdArchiveOpen();
    await render();
    await requestSearch();
    const input = transcriptSearch()!;
    await typeInFocusedSearch("F");
    expectCoveredSearch(input);
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "open_transcript_history")).toBe(true), { timeout: 10000 });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expectCoveredSearch(input);
    await release();
    await vi.waitFor(() => expect(host.querySelector("[data-archive-row]")).not.toBeNull(), { timeout: 10000 });
    expectCoveredSearch(input);
  }, 20000);

  it.each(["recordMissing", "readError"])("2: keeps the search and cover when the delayed archive fails with %s", async error => {
    useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    const release = holdArchiveOpen(error);
    await render();
    await requestSearch();
    const input = transcriptSearch()!;
    await typeInFocusedSearch("F");
    expectCoveredSearch(input);
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "open_transcript_history")).toBe(true), { timeout: 10000 });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expectCoveredSearch(input);
    await release();
    await vi.waitFor(() => {
      const empty = panel().querySelector('.cmux-dashboard-chat-empty[data-dashboard-chat-empty="unavailable"][role="status"]');
      expect(empty).not.toBeNull();
      expect(empty!.querySelector("span")?.textContent).toBe(error === "recordMissing"
        ? "この会話の記録はまだ見つかりません" : "会話を読み取れませんでした。再試行できます");
      expect(empty!.closest("[hidden]")).toBeNull();
      expect(empty!.querySelector("button")?.textContent).toBe("もう一度開く");
      expect(empty!.querySelector("button")?.disabled).toBe(false);
      expect(panel().querySelector(".cmux-conversation-notice")).toBeNull();
      expect(panel().querySelector(".terminal-transcript-panel__head .agent-tab-archive-status")).toBeNull();
    }, { timeout: 10000 });
    expectCoveredSearch(input);
  }, 20000);

  it("3: keeps the search and cover without an archive descriptor", async () => {
    useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: any[]) =>
      command === "read_agent_session_mappings" ? {} : base(command, ...rest));
    await render();
    await requestSearch();
    const input = transcriptSearch()!;
    await typeInFocusedSearch("F");
    expectCoveredSearch(input);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expectCoveredSearch(input);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "open_transcript_history")).toHaveLength(0);
  }, 20000);

  it.each(["escape", "button", "clear"])("4: returns to recent events without uncovering the terminal after %s", async close => {
    useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    const release = holdArchiveOpen();
    await render();
    await requestSearch();
    await typeInFocusedSearch("F");
    await release();
    await vi.waitFor(() => expect(host.querySelector("[data-archive-row]")).not.toBeNull(), { timeout: 10000 });
    expectCoveredSearch(transcriptSearch()!);
    if (close === "escape") {
      await key(transcriptSearch()!, { key: "Escape", code: "Escape", ctrlKey: false, shiftKey: false });
    } else if (close === "button") {
      await act(async () => host.querySelector<HTMLButtonElement>(".agent-tab-search-toggle")!.click());
    } else {
      await typeInFocusedSearch("");
    }
    expect(host.querySelector("[data-agent-tab-fallback]")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(host.querySelector("[data-archive-view]")).toBeNull();
    expect(panel().textContent).toContain("Fixture request");
    expect(host.querySelector(".xterm-helper-textarea")?.parentElement?.parentElement?.hasAttribute("inert")).toBe(true);
    if (close === "clear") {
      expect(transcriptSearch()?.value).toBe("");
      expect(document.activeElement).toBe(transcriptSearch());
    } else {
      expect(transcriptSearch()).toBeNull();
      expect(document.activeElement).toBe(reply());
    }
    expectNoPtyWrites();
  }, 20000);
});

describe("terminal search when the conversation covers the tab", () => {
  it("5: closes terminal search on cover and leaves it closed when returning to the terminal", async () => {
    useSettingsStore.setState({ conversationHistoryMode: "agent-wheel" });
    await render();
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "terminal"));
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(".xterm-helper-textarea")), { timeout: 10000 });
    await requestSearch();
    const input = terminalSearch()!;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "F");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("F");
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "conversation"));
    await vi.waitFor(() => {
      expect(panel()).not.toBeNull();
      expect(host.querySelector(".xterm-helper-textarea")?.parentElement?.parentElement?.hasAttribute("inert")).toBe(true);
    }, { timeout: 10000 });
    expect(host.querySelector("[data-terminal-search]")).toBeNull();
    expect(document.activeElement).toBe(reply());
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "terminal"));
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(".xterm-helper-textarea")), { timeout: 10000 });
    expect(host.querySelector("[data-terminal-search]")).toBeNull();
    expectNoPtyWrites();
  }, 20000);
});

describe("C1a conversation focus and search regressions", () => {
  it("B06 does not move a terminal's in-progress input when records recover automatically", async () => {
    await render("grok", true);
    const terminal = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    await act(async () => terminal.focus());
    // A terminal under the conversation is inert, so keeping its input means keeping it in front.
    markSessionFrontendActivity(sessionId);
    observeSessionInput(sessionId, "unfinished line");
    await act(async () => useLiveBriefStore.setState({ eventsBySession: { [sessionId]: [{
      eventId: "recovered", sourceRevision: 1, occurredAt: Date.now(), sourceByteStart: 0, sourceByteEnd: 10,
      kind: { type: "userMessage", kind: "taskStart", text: "recovered record", digest: "recovered" },
    }] } }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)); });
    expect(reply()).toBeNull();
    expect(terminal.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(terminal);
    // Sent. The reply takes over once nothing more is typed.
    observeSessionInput(sessionId, "\r");
    await vi.waitFor(() => { expect(reply()).not.toBeNull(); expect(document.activeElement).toBe(reply()); }, { timeout: 5000 });
    expect(terminal.closest("[inert]")).not.toBeNull();
    expectNoPtyWrites();
  }, 15000);

  it("B06 does not focus the terminal when a focused conversation editor disappears", async () => {
    await render("grok");
    await act(async () => { useComposerStore.getState().setDraft(sessionId, "unfinished draft"); reply().focus(); });
    await act(async () => useLiveBriefStore.setState({ eventsBySession: { [sessionId]: [] } }));
    expect(host.querySelector("[data-agent-tab-fallback=empty]")).not.toBeNull();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)); });
    expect(document.activeElement).not.toBe(host.querySelector(".xterm-helper-textarea"));
    expect(useComposerStore.getState().draftBySession[sessionId]).toBe("unfinished draft");
    expectNoPtyWrites();
  }, 15000);

  it.each(["events", "brief", "mode"] as const)("B06/201 keeps readable archive search independent of recent %s", async cause => {
    useSettingsStore.setState({ conversationHistoryMode: cause === "mode" ? "manual" : "legacy" });
    await render();
    await requestSearch();
    await typeInFocusedSearch("F");
    await vi.waitFor(() => expect(host.querySelector("[data-archive-row]")).not.toBeNull());
    const input = transcriptSearch()!;
    await act(async () => {
      if (cause === "brief") useLiveBriefStore.setState({ briefsBySession: {} });
      else useLiveBriefStore.setState({ eventsBySession: { [sessionId]: [] } });
      if (cause === "mode") useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    });
    expect(host.querySelector("[data-agent-tab-fallback]")).toBeNull();
    expect(transcriptSearch()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("F");
    expect(host.querySelector(".xterm-helper-textarea")?.parentElement?.parentElement?.hasAttribute("inert")).toBe(true);
    expectNoPtyWrites();
  }, 15000);

  it.each([{ key: "f", shiftKey: false }, { key: "F", shiftKey: true }])("B11 preserves plain $key input in both conversation editors", async plain => {
    await render();
    useKeybindingStore.getState().setOverride("terminal.search", plain.shiftKey ? "shift+f" : "f");
    const options = { ...plain, code: "KeyF", ctrlKey: false, altKey: false, metaKey: false };
    await act(async () => reply().focus());
    expect((await key(reply(), options)).defaultPrevented).toBe(false);
    expect(transcriptSearch()).toBeNull();
    await requestSearch();
    expect((await key(transcriptSearch()!, options)).defaultPrevented).toBe(false);
    expectVisibleConversationSearch();
    expectNoPtyWrites();
  }, 15000);

  it("B07 fits terminal rows below the measured fallback band", async () => {
    let bandHeight = 24;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      const reserve = Number(this.style.height.match(/calc\(100% - (\d+)px\)/)?.[1] ?? 0);
      const height = this.classList.contains("agent-tab-conversation-fallback") ? bandHeight : 800 - reserve;
      return { x: 0, y: 0, top: 0, left: 0, right: 720, bottom: height, width: 720, height, toJSON: () => ({}) };
    });
    await render("grok", true);
    expect(host.querySelector(".agent-tab-conversation-fallback")).toBeNull();
    await act(async () => useLiveBriefStore.setState(state => ({ briefsBySession: {
      ...state.briefsBySession,
      [sessionId]: { ...state.briefsBySession[sessionId], telemetryHealth: "unavailable", telemetryDetail: "readError" },
    } })));
    await vi.waitFor(() => expect(mocks.fitHeights).toContain(776));
    const terminal = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    expect(terminal.parentElement!.parentElement!.style.top).toBe("24px");
    await act(async () => {
      bandHeight = 48;
      mocks.observers.filter(observer => observer.target?.classList.contains("agent-tab-conversation-fallback"))
        .forEach(observer => observer.notify());
    });
    await vi.waitFor(() => expect(mocks.fitHeights).toContain(752));
    expect(terminal.parentElement!.parentElement!.style.top).toBe("48px");
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "terminal"));
    expect(terminal.parentElement!.parentElement!.style.height).toBe("100%");
    expect(terminal.parentElement!.parentElement!.style.top).toBe("");
    await vi.waitFor(() => expect(mocks.fitHeights.at(-1)).toBe(800));
    expect(mocks.terminalInstances).toHaveLength(1);
  }, 15000);
});

describe("C1a visible header and history menu", () => {
  const historyPanel = () => host.querySelector<HTMLElement>(".terminal-transcript-panel:not(.terminal-transcript-panel--tab)");
  it.each(["conversation", "fallback"] as const)("B09 opens menu history from %s and keeps the running terminal", async view => {
    if (view === "fallback") useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    await render("claude", view === "fallback", true);
    const terminal = host.querySelector(".xterm-helper-textarea");
    const instance = mocks.terminalInstances[0];
    const menu = await openMenu();
    const entry = menu.querySelector<HTMLButtonElement>("[data-terminal-magnifier]")!;
    await vi.waitFor(() => expect(entry.getAttribute("aria-disabled")).toBe("false"));
    await act(async () => entry.click());
    await vi.waitFor(() => expect(historyPanel()).not.toBeNull());
    // Opening history is not a choice of view.
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    expect(panel()).toBeNull();
    expect(host.querySelector(".xterm-helper-textarea")).toBe(terminal);
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(mocks.terminalInstances).toHaveLength(1);
    expectNoPtyWrites();
    const first = historyPanel();
    const reopened = await openMenu();
    await act(async () => reopened.querySelector<HTMLButtonElement>("[data-terminal-magnifier]")!.click());
    expect(historyPanel()).toBe(first);
    await act(async () => historyPanel()!.querySelector<HTMLButtonElement>(".terminal-transcript-panel__close")!.click());
    expect(historyPanel()).toBeNull();
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    if (view === "conversation") await vi.waitFor(() => expect(panel()).not.toBeNull());
  }, 15000);


  it.each(["empty", "missing", "unsupported", "unreadable", "partial", "loading"] as const)(
    "RB-03 lets the chosen conversation be taken back during %s fallback", async reason => {
      useSettingsStore.setState({ conversationHistoryMode: "legacy" });
      useAgentTabViewStore.setState({ views: { [tabId]: "conversation" } });
      let release = () => {};
      const gate = new Promise<void>(done => { release = done; });
      const base = mocks.invoke.getMockImplementation()!;
      mocks.invoke.mockImplementation(async (command: string, ...rest: any[]) => {
        if (command === "read_agent_session_mappings" && reason === "missing") return {};
        if (command === "open_transcript_history") {
          if (reason === "loading") await gate;
          if (reason === "unsupported") throw new Error("unsupportedAgent");
          if (reason === "partial") return { ...archivePage(), items: [],
            diagnostics: [{ reason: "readerBusy", sourceStart: "0", sourceEnd: "10" }] };
        }
        return base(command, ...rest);
      });
      try {
        await render("claude", true, true);
        if (reason === "unreadable") {
          await act(async () => useLiveBriefStore.setState(state => ({ briefsBySession: {
            ...state.briefsBySession,
            [sessionId]: { ...state.briefsBySession[sessionId], telemetryHealth: "unavailable", telemetryDetail: "readError" },
          } })));
        } else if (reason !== "empty") {
          await act(async () => useSettingsStore.setState({ conversationHistoryMode: "manual" }));
        }
        await vi.waitFor(() => expect(host.querySelector(`[data-agent-tab-fallback="${reason}"]`)).not.toBeNull());
        if (reason === "loading") {
          const status = host.querySelector('[data-agent-tab-fallback="loading"]')!;
          expect.soft(status.textContent).toBe("");
          expect.soft(status.querySelector("svg")).not.toBeNull();
          expect.soft(status.querySelector("[title]")).toBeNull();
        } else if (reason === "unreadable") {
          expect(host.querySelector('[data-agent-tab-fallback="unreadable"]')?.textContent).toBe(agentTabStrings.fallback.unreadable);
        }
        const button = segment("terminal");
        const menu = await openMenu();
        const action = menu.querySelector<HTMLButtonElement>('[data-pane-action="agent-tab-content"]')!;
        const setView = vi.spyOn(useAgentTabViewStore.getState(), "setView");
        const unavailable = "会話の記録を読めるようになると、会話の表示に戻ります";
        expect.soft(button.disabled).toBe(false);
        expect.soft(shownWord()).toBe("端末");
        expect(button.getAttribute("aria-pressed")).toBe("true");
        expect(segment("conversation").getAttribute("aria-pressed")).toBe("false");
        expect(segment("conversation").dataset.waiting).toBe("true");
        expect(segment("conversation").title).toBe(agentTabStrings.contentSwitchWaiting);
        expect(segment("conversation").getAttribute("aria-description")).toBe(segment("conversation").title);
        expect.soft(action.getAttribute("aria-disabled")).not.toBe("true");
        expect.soft(action.textContent).toBe(agentTabStrings.toTerminal);
        expect.soft(host.querySelector(`[data-agent-tab-fallback="${reason}"]`)).not.toBeNull();
        expect(useAgentTabViewStore.getState().views[tabId]).toBe("conversation");
        if (reason === "empty" || reason === "unreadable" || reason === "loading") {
          await act(async () => {
            release();
            if (reason !== "loading") useLiveBriefStore.setState(state => ({
              briefsBySession: { ...state.briefsBySession,
                [sessionId]: { ...state.briefsBySession[sessionId], telemetryHealth: "live", telemetryDetail: undefined } },
              eventsBySession: { [sessionId]: [{
                eventId: "rb03-recovery", sourceRevision: 2, occurredAt: Date.now(), sourceByteStart: 0, sourceByteEnd: 10,
                kind: { type: "userMessage", kind: "taskStart", text: "readable again", digest: "rb03" },
              }] },
            }));
          });
          await vi.waitFor(() => expect(panel()).not.toBeNull());
          expect.soft(button.disabled).toBe(false);
          expect.soft(button.getAttribute("aria-disabled")).not.toBe("true");
          expect.soft(shownWord()).toBe("会話");
          expect.soft(segment("conversation").disabled).toBe(false);
          expect(segment("conversation").dataset.waiting).toBeUndefined();
          expect(segment("conversation").getAttribute("title")).toBeNull();
          expect(segment("conversation").getAttribute("aria-description")).toBeNull();
          expect.soft(action.getAttribute("aria-disabled")).not.toBe("true");
          expect.soft(action.getAttribute("title")).not.toBe(unavailable);
          expect(action.textContent).toBe(agentTabStrings.toTerminal);
        } else {
          await act(async () => button.click());
          expect(setView).toHaveBeenCalledExactlyOnceWith(tabId, "terminal");
        }
        expectNoPtyWrites();
      } finally { release(); }
    }, 15000,
  );

  it.each(["heading", "menu"] as const)("RB-03 goes back to the terminal from the %s before any record exists", async entry => {
    useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    useAgentTabViewStore.setState({ views: { [tabId]: "conversation" } });
    await render("claude", true, true);
    await vi.waitFor(() => expect(host.querySelector('[data-agent-tab-fallback="empty"]')).not.toBeNull());
    const menu = await openMenu();
    const button = entry === "heading" ? segment("terminal")
      : menu.querySelector<HTMLButtonElement>('[data-pane-action="agent-tab-content"]')!;
    await act(async () => button.click());
    expect(useAgentTabViewStore.getState().views[tabId]).toBe("terminal");
    expect(shownWord()).toBe("端末");
    expectNoPtyWrites();
  }, 15000);

  it("RB-03 also disables the implicit conversation choice during empty fallback", async () => {
    await render("grok", true, true);
    const setView = vi.spyOn(useAgentTabViewStore.getState(), "setView");
    const button = segment("conversation");
    const menu = await openMenu();
    const action = menu.querySelector<HTMLButtonElement>('[data-pane-action="agent-tab-content"]')!;
    expect.soft(button.disabled || button.getAttribute("aria-disabled") === "true").toBe(true);
    expect.soft(action.getAttribute("aria-disabled")).toBe("true");
    expect.soft(button.getAttribute("title")).toBe("会話の記録を読めるようになると、会話の表示に戻ります");
    expect(button.getAttribute("aria-description")).toBe(button.title);
    expect(action.title).toBe(button.title);
    expect(action.getAttribute("aria-description")).toBe(button.title);
    await act(async () => { button.click(); action.click(); });
    expect.soft(setView).not.toHaveBeenCalled();
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    expectNoPtyWrites();
  }, 15000);

  it.each(["heading", "menu"] as const)("RB-03 keeps the %s switch enabled after choosing terminal view", async entry => {
    await render("claude", false, true);
    await act(async () => useAgentTabViewStore.getState().setView(tabId, "terminal"));
    const menu = await openMenu();
    const button = entry === "heading" ? segment("conversation")
      : menu.querySelector<HTMLButtonElement>('[data-pane-action="agent-tab-content"]')!;
    const setView = vi.spyOn(useAgentTabViewStore.getState(), "setView");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).not.toBe("true");
    expect(button.textContent).toBe(entry === "heading" ? "会話" : agentTabStrings.toConversation);
    await act(async () => button.click());
    expect(setView).toHaveBeenCalledExactlyOnceWith(tabId, "conversation");
    await vi.waitFor(() => expect(panel()).not.toBeNull());
    expectNoPtyWrites();
  }, 15000);

  it.each(["heading", "menu"] as const)("RB-03 keeps the %s switch enabled while menu history is open", async entry => {
    await render("claude", false, true);
    const menu = await openMenu();
    const history = menu.querySelector<HTMLButtonElement>("[data-terminal-magnifier]")!;
    await vi.waitFor(() => expect(history.getAttribute("aria-disabled")).toBe("false"));
    await act(async () => history.click());
    await vi.waitFor(() => expect(historyPanel()).not.toBeNull());
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    const reopened = await openMenu();
    const button = entry === "heading" ? segment("conversation")
      : reopened.querySelector<HTMLButtonElement>('[data-pane-action="agent-tab-content"]')!;
    const setView = vi.spyOn(useAgentTabViewStore.getState(), "setView");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).not.toBe("true");
    expect(button.textContent).toBe(entry === "heading" ? "会話" : agentTabStrings.toConversation);
    await act(async () => button.click());
    expect(setView).toHaveBeenCalledExactlyOnceWith(tabId, "conversation");
    await vi.waitFor(() => { expect(panel()).not.toBeNull(); expect(historyPanel()).toBeNull(); });
    expectNoPtyWrites();
  }, 15000);

  it("B10 labels the header and menu from actual content through fallback and recovery", async () => {
    await render("grok", true, true);
    expect(shownWord()).toBe("端末");
    const menu = await openMenu();
    const action = menu.querySelector<HTMLElement>('[data-pane-action="agent-tab-content"]')!;
    expect(action.textContent).toBe(agentTabStrings.toConversation);
    expect([...menu.querySelectorAll("[data-pane-action]")].slice(0, 3).map(item => item.getAttribute("data-pane-action")))
      .toEqual(["agent-tab-content", "tab-account", "new-tab"]);
    await act(async () => useLiveBriefStore.setState({ eventsBySession: { [sessionId]: [{
      eventId: "header-recovery", sourceRevision: 1, occurredAt: Date.now(), sourceByteStart: 0, sourceByteEnd: 10,
      kind: { type: "userMessage", kind: "taskStart", text: "recovered record", digest: "recovered" },
    }] } }));
    expect(shownWord()).toBe("会話");
    expect(segment("conversation").dataset.waiting).toBeUndefined();
    expect(action.getAttribute("aria-description")).toBeNull();
    expect(action.textContent).toBe(agentTabStrings.toTerminal);
    expect(useAgentTabViewStore.getState().views[tabId]).toBeUndefined();
    await act(async () => action.click());
    expect(useAgentTabViewStore.getState().views[tabId]).toBe("terminal");
    expect(shownWord()).toBe("端末");
    expectNoPtyWrites();
  }, 15000);
});

describe("a readable conversation that waits for a line in the terminal", () => {
  async function waitForLine() {
    await render("grok", true, true);
    const terminal = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    await act(async () => terminal.focus());
    markSessionFrontendActivity(sessionId);
    observeSessionInput(sessionId, "unfinished line");
    await act(async () => useLiveBriefStore.setState({ eventsBySession: { [sessionId]: [{
      eventId: "held", sourceRevision: 1, occurredAt: Date.now(), sourceByteStart: 0, sourceByteEnd: 10,
      kind: { type: "userMessage", kind: "taskStart", text: "a record to read", digest: "held" },
    }] } }));
    expect(panel()).toBeNull();
    return terminal;
  }

  it.each([
    ["default", "heading"], ["default", "menu"], ["default", "detached"],
    ["chosen", "heading"], ["chosen", "menu"], ["chosen", "detached"],
  ] as const)("shows the %s conversation asked for from the %s, and goes back", async (choice, entry) => {
    if (choice === "chosen") {
      useSettingsStore.setState({ agentTabContent: "terminal" });
      useAgentTabViewStore.setState({ views: { [tabId]: "conversation" } });
    }
    const terminal = await waitForLine();
    const aside = document.body.appendChild(document.createElement("div"));
    const detached = createRoot(aside);
    try {
      if (entry === "detached") await act(async () => detached.render(
        <DetachedContentSwitch tab={useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0]} />));
      const words = () => [...(entry === "detached" ? aside : host).querySelectorAll<HTMLButtonElement>(".pane-agent-content-switch > button")];
      const menuEntry = async () => (await openMenu()).querySelector<HTMLButtonElement>('[data-pane-action="agent-tab-content"]')!;
      expect(words()[1].disabled).toBe(false);
      expect(words()[1].title).toBe(agentTabStrings.contentSwitchHeld);
      expect(words()[1].getAttribute("aria-description")).toBe(agentTabStrings.contentSwitchHeld);
      let asked: HTMLButtonElement = words()[1];
      if (entry === "menu") {
        asked = await menuEntry();
        expect(asked.textContent).toBe(agentTabStrings.toConversation);
        expect(asked.getAttribute("aria-disabled")).not.toBe("true");
      }
      await act(async () => asked.click());
      await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
      await vi.waitFor(() => { expect(panel()).not.toBeNull(); expect(reply()).not.toBeNull(); });
      if (entry !== "menu") expect(document.activeElement).toBe(reply());
      expect(words()[1].getAttribute("aria-pressed")).toBe("true");
      expect(words()[1].getAttribute("title")).toBeNull();
      // Asking for it is not a new choice.
      expect(useAgentTabViewStore.getState().views[tabId]).toBe(choice === "chosen" ? "conversation" : undefined);

      const back = entry === "menu" ? await menuEntry() : words()[0];
      if (entry === "menu") expect(back.textContent).toBe(agentTabStrings.toTerminal);
      await act(async () => back.click());
      expect(panel()).toBeNull();
      expect(terminal.closest("[inert]")).toBeNull();
      expect(useAgentTabViewStore.getState().views[tabId]).toBe("terminal");
      expectNoPtyWrites();
    } finally {
      await act(async () => detached.unmount());
      aside.remove();
    }
  }, 15000);

  it("drops its waiting mark with the panel that waited", async () => {
    await waitForLine();
    expect(useAgentTabViewStore.getState().waitingTabs).toEqual({ [tabId]: true });
    await act(async () => segment("terminal").click());
    expect(useAgentTabViewStore.getState().waitingTabs).toEqual({});
    expectNoPtyWrites();
  }, 15000);
});

describe("C1a-B20 notices while real tab search is open", () => {
  it.each(["manual", "legacy"] as const)("keeps the reader notice visible through search in %s mode", async mode => {
    useSettingsStore.setState({ conversationHistoryMode: mode });
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: any[]) => command === "open_transcript_history"
      ? { ...archivePage(), diagnostics: [{ reason: "readerBusy", sourceStart: "0", sourceEnd: "10" }] }
      : base(command, ...rest));
    await render();
    await requestSearch();
    await typeInFocusedSearch("F");
    await vi.waitFor(() => {
      const notice = panel().querySelector(".cmux-conversation-notice[role=status]");
      expect(notice).not.toBeNull();
      expect(notice!.querySelector("span")?.textContent).toBe("記録の読み取りが混み合っています。少し待ってからもう一度お試しください");
      expect(notice!.querySelector("button")?.textContent).toBe("もう一度開く");
      expect(notice!.closest("[hidden]")).toBeNull();
      expect(notice!.nextElementSibling?.getAttribute("role")).toBe("log");
      expect(panel().querySelector("[data-archive-row]")?.textContent).toContain("Fixture response");
    });
    expectVisibleConversationSearch();
    expect(transcriptSearch()!.value).toBe("F");
    expect(panel().querySelector(".agent-tab-navigation")).toBeNull();
    expectNoPtyWrites();
  }, 15000);
});
