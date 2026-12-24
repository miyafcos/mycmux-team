// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The screen scan of a real XTermWrapper over a fake terminal: what reaches the
// session-state reducer. No PTY is opened.
const mocks = vi.hoisted(() => ({
  rows: [] as Array<{ text: string; isWrapped?: boolean }>,
  parsed: [] as Array<() => void>,
  emit: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class { onmessage?: (message: unknown) => void; },
  invoke: async (command: string, args: any = {}) => {
    if (command === "get_session_attachment_contexts") return args.sessionIds.map((session_id: string) => ({
      backend_epoch: "fixture-backend", transfer_id: null, transfer_token: null, session_id,
      window_label: "main", window_incarnation: "fixture-window", attachment_epoch: 1, nonce: "1", existing_only: args.existingOnly,
    }));
    if (command === "get_terminal_config") return { font_size: 14, shell: "fixture-shell", background: "#000000", foreground: "#ffffff", ansi: [] };
    if (command === "create_session") return args.attachmentContext;
    return undefined;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: mocks.emit, listen: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }) }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(() => Promise.resolve()) }));
vi.mock("@xterm/xterm", () => {
  const disposable = () => ({ dispose: vi.fn() });
  class FakeTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    element: HTMLElement | undefined;
    textarea: HTMLTextAreaElement | undefined;
    unicode = { activeVersion: "" };
    parser = { registerOscHandler: () => disposable(), registerCsiHandler: () => disposable(), registerEscHandler: () => disposable() };
    buffer = { active: {
      get length() { return mocks.rows.length; }, baseY: 0, cursorY: 0, viewportY: 0,
      getLine: (index: number) => mocks.rows[index] && {
        isWrapped: mocks.rows[index].isWrapped === true,
        translateToString: () => mocks.rows[index].text,
      },
    } };
    constructor(options: Record<string, unknown>) { this.options = { ...options }; }
    loadAddon(addon: { activate?: (terminal: FakeTerminal) => void }): void { addon.activate?.(this); }
    open(container: HTMLElement): void {
      this.element = document.createElement("div");
      this.textarea = document.createElement("textarea");
      this.element.appendChild(this.textarea);
      container.appendChild(this.element);
    }
    dispose(): void {}
    attachCustomKeyEventHandler(): void {}
    focus(): void {}
    refresh(): void {}
    reset(): void {}
    scrollToBottom(): void {}
    write(_data: string | Uint8Array, callback?: () => void): void { callback?.(); }
    writeln(): void {}
    getSelection(): string { return ""; }
    onBinary() { return disposable(); }
    onData() { return disposable(); }
    onRender() { return disposable(); }
    onScroll() { return disposable(); }
    onSelectionChange() { return disposable(); }
    onTitleChange() { return disposable(); }
    onWriteParsed(callback: () => void) { mocks.parsed.push(callback); return disposable(); }
    registerLinkProvider() { return disposable(); }
    registerMarker() { return disposable(); }
  }
  return { Terminal: FakeTerminal };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { activate(): void {} dispose(): void {} fit(): void {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class { activate(): void {} dispose(): void {} clearDecorations(): void {} } }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class { activate(): void {} } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class { activate(): void {} } }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class { activate(): void {} dispose(): void {} } }));

import XTermWrapper from "../../src/components/terminal/XTermWrapper";
import { evictTerminalCache } from "../../src/components/terminal/terminalCache";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";

const reached = readFileSync("tests/unit/fixtures/rateLimitClaudeReached.txt", "utf8").trim();
let host: HTMLDivElement, root: Root, sessionId: string, sequence = 0;

const published = (): string[] => (mocks.emit.mock.calls as unknown as Array<[string, { session_id: string; attention: string }]>)
  .filter(([event, payload]) => event === "mycmux:session-state-evidence" && payload.session_id === sessionId)
  .map(([, payload]) => payload.attention);

async function render(agentKind?: "claude" | "codex"): Promise<void> {
  await act(async () => root.render(
    <XTermWrapper workspaceId="w" sessionId={sessionId} command="fixture-shell" args={[]} agentKind={agentKind} />,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
}

async function draw(...rows: Array<string | { text: string; isWrapped: boolean }>): Promise<void> {
  mocks.rows = rows.map((row) => typeof row === "string" ? { text: row } : row);
  expect(mocks.parsed.length).toBeGreaterThan(0);
  await act(async () => { mocks.parsed.at(-1)!(); await vi.advanceTimersByTimeAsync(700); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  sessionId = `rate-limit-scan-${++sequence}`;
  mocks.rows = [];
  mocks.parsed.length = 0;
  mocks.emit.mockClear();
  useSettingsStore.setState({ terminalRenderer: "dom", notificationsEnabled: false });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  evictTerminalCache(sessionId);
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("limit notice on the terminal screen", () => {
  it("reports the notice an agent draws", async () => {
    await render("claude");
    await draw(`  ⎿  ${reached}`);
    expect(published()).toEqual(["rate_limited"]);
  });

  it("stays quiet for quoted, wrapped and shell output", async () => {
    await render("claude");
    await draw(`     ${reached}`, { text: reached, isWrapped: true }, "HTTP 429 Too Many Requests");
    expect(published()).toEqual([]);
  });

  it("reads nothing in a shell, or after the agent has left it", async () => {
    await render();
    await draw(reached);
    expect(published()).toEqual([]);
    await act(async () => usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true));
    await draw(reached, "$");
    expect(published()).toEqual(["rate_limited"]);
    await act(async () => usePaneMetadataStore.getState().setLiveAgent(sessionId, null, true));
    await draw(reached, "$ ");
    await draw(reached, "$ ls");
    expect(published()).toEqual(["rate_limited", "none"]);
  });

  it("lets an approval take the limit's place without clearing it", async () => {
    await render("claude");
    await draw(reached, "Do you want to proceed?");
    expect(published()).toEqual(["approval"]);
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBe("waiting");
    await draw(reached);
    await draw(reached, " ");
    expect(published().at(-1)).toBe("rate_limited");
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBeUndefined();
    await draw(reached, "Do you want to proceed?");
    await draw(reached, "Do you want to proceed?", "still waiting");
    expect(published().at(-1)).toBe("approval");
  });

  it("notifies the same approval again after one was answered under the notice", async () => {
    useSettingsStore.setState({ notificationsEnabled: true, notificationSoundEnabled: false });
    const notified = () => usePaneMetadataStore.getState().metadata[sessionId]?.notificationCount;
    await render("claude");
    await draw(reached, "Do you want to proceed?");
    expect(notified()).toBe(1);
    await draw(reached);
    await draw(reached, " ");
    await draw(reached, "Do you want to proceed?");
    expect(notified()).toBe(2);
    expect(published()).toEqual(["approval", "rate_limited", "approval"]);
  });
});
