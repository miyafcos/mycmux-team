// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The screen scan of a real XTermWrapper over a fake terminal: what reaches the
// session-state reducer. No PTY is opened.
const mocks = vi.hoisted(() => ({
  rows: [] as Array<{ text: string; isWrapped?: boolean }>,
  baseY: 0,
  cols: 80,
  parsed: [] as Array<() => void>,
  frontendVisibility: [] as boolean[],
  emit: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class { id = 1; onmessage?: (message: unknown) => void; },
  invoke: async (command: string, args: any = {}) => {
    if (command === "get_session_attachment_contexts") return args.sessionIds.map((session_id: string) => ({
      backend_epoch: "fixture-backend", transfer_id: null, transfer_token: null, session_id,
      window_label: "main", window_incarnation: "fixture-window", attachment_epoch: 1, nonce: "1", existing_only: args.existingOnly,
    }));
    if (command === "get_terminal_config") return { font_size: 14, shell: "fixture-shell", background: "#000000", foreground: "#ffffff", ansi: [] };
    if (command === "create_session") return args.attachmentContext;
    if (command === "set_frontend_visible") mocks.frontendVisibility.push(args.visible);
    if (command === "get_session_scrollback") {
      const empty = new Uint8Array(48);
      empty.set([0x4d, 0x43, 0x53, 0x32]);
      empty[24] = 1;
      return empty.buffer;
    }
    return undefined;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: mocks.emit, listen: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }) }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(() => Promise.resolve()) }));
vi.mock("@xterm/xterm", () => {
  const disposable = () => ({ dispose: vi.fn() });
  class FakeTerminal {
    cols = mocks.cols;
    rows = 24;
    options: Record<string, unknown>;
    element: HTMLElement | undefined;
    textarea: HTMLTextAreaElement | undefined;
    unicode = { activeVersion: "" };
    parser = { registerOscHandler: () => disposable(), registerCsiHandler: () => disposable(), registerEscHandler: () => disposable() };
    buffer = { active: {
      get length() { return mocks.rows.length; },
      get baseY() { return mocks.baseY; },
      cursorY: 0, viewportY: 0,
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
import { markTerminalHasLiveOutput } from "../../src/components/terminal/terminalFocusHelpers";
import { replacePtyReadOwners } from "../../src/lib/ptyReadGeneration";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";

const reached = readFileSync("tests/unit/fixtures/rateLimitClaudeReached.txt", "utf8").trim();
const layoutOwner = Symbol("terminal scan layout");
let host: HTMLDivElement, root: Root, sessionId: string, sequence = 0;

const published = (): string[] => (mocks.emit.mock.calls as unknown as Array<[string, { session_id: string; attention: string }]>)
  .filter(([event, payload]) => event === "mycmux:session-state-evidence" && payload.session_id === sessionId)
  .map(([, payload]) => payload.attention);

async function render(agentKind?: "claude" | "claude-codex" | "codex"): Promise<void> {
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
  // Keep the PTY readable after attach, as the workspace does for a mounted tab.
  replacePtyReadOwners(layoutOwner, new Set([sessionId]));
  mocks.frontendVisibility.length = 0;
  mocks.rows = [];
  mocks.baseY = 0;
  mocks.cols = 80;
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
  useSessionAttentionStore.getState().resetForTests();
  replacePtyReadOwners(layoutOwner, new Set());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a Gemini dialog on a tall terminal", () => {
  it("is read although the bottom rows are empty", async () => {
    await render();
    await act(async () => usePaneMetadataStore.getState().setLiveAgent(sessionId, "antigravity", true));
    await draw("Do you trust the contents of this project?", "> Yes, I trust this folder", "  No, exit",
      ...Array<string>(30).fill(""));
    expect(published()).toEqual(["approval"]);
  });
});

describe("the folder trust question on a tall terminal", () => {
  it.each(["claude", "codex"] as const)("is read although the bottom rows are empty (%s)", async (kind) => {
    await render(kind);
    await draw("Trust this folder?", "", "D:\\work\\new", "", "\u276f No, exit", "  Yes, I trust this folder", "",
      "enter to confirm \u00b7 esc to cancel", ...Array<string>(20).fill(""));
    expect(published()).toEqual(["approval"]);
  });
});

describe("the folder trust question on a narrow terminal", () => {
  const dialog = ["Trust this", "folder?", "", ...Array<string>(12).fill("C:\\Users\\name"), "\u276f No, exit",
    "  Yes, I trust", "  this folder", "", "enter to confirm", "\u00b7 esc to cancel"];

  it.each(["claude", "codex"] as const)("is read across its broken rows (%s)", async (kind) => {
    mocks.cols = 18;
    await render(kind);
    await draw(...dialog, ...Array<string>(20).fill(""));
    expect(published()).toEqual(["approval"]);
    await draw("Welcome back", ...Array<string>(30).fill(""));
    await draw("Welcome back", "\u276f", ...Array<string>(30).fill(""));
    expect(published()).toEqual(["approval", "none"]);
  });

  it("does not notify for separate shell rows even above the last sixteen", async () => {
    mocks.cols = 40;
    useSettingsStore.setState({ notificationsEnabled: true, notificationSoundEnabled: true });
    await render();
    await draw("1.", "", "No changes");
    await draw("1.", "No changes");
    await draw("1.", "", "No changes", ...Array<string>(16).fill("output"));
    expect(published()).toEqual([]);
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBeUndefined();
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.notificationCount ?? 0).toBe(0);
    useSettingsStore.setState({ notificationSoundEnabled: false });
    await draw("1.", { text: "No changes", isWrapped: true });
    expect(published()).toEqual(["approval"]);
  });

  it("does not read what scrolled off the screen", async () => {
    mocks.cols = 18;
    await render("codex");
    mocks.baseY = 4;
    await draw(...dialog.slice(0, 3), "", ...Array<string>(20).fill("output"));
    expect(published()).toEqual([]);
  });
});

describe("questions on a ten-row terminal", () => {
  it("ignores past approvals but keeps a clipped folder dialog while the choices are visible", async () => {
    await render("codex");
    mocks.baseY = 20;
    const past = Array<string>(19).fill("");
    await draw(...past, "1. Yes", ...Array<string>(10).fill("output"));
    expect(published()).toEqual([]);

    await draw(...past, "Trust this folder?", "\u276f No, exit", "  Yes, I trust this folder", ...Array<string>(8).fill(""));
    expect(published()).toEqual(["approval"]);

    await draw(...past, "Trust this folder?", ...Array<string>(10).fill("running"));
    await draw(...past, "Trust this folder?", ...Array<string>(10).fill("done"));
    expect(published()).toEqual(["approval", "none"]);

    await draw(...past, "Ask User Question", "Type your answer", ...Array<string>(9).fill(""));
    expect(published()).toEqual(["approval", "none", "approval"]);
  });

  it("uses a question above the screen only while its options remain visible", async () => {
    await render("claude");
    markTerminalHasLiveOutput(sessionId);
    const question = ["Which layout?", "\u276f 1. Compact", "2. Roomy", "Enter to select \u00b7 \u2191/\u2193 to navigate"];
    mocks.baseY = question.length;
    await draw(...question, ...Array<string>(10).fill(""));
    expect(published()).toEqual([]);
    mocks.baseY = 1;
    await draw(...question, ...Array<string>(7).fill(""));
    expect(published()).toEqual(["input"]);
  });

  it("does not pick up a Gemini question from scrollback", async () => {
    await render();
    await act(async () => usePaneMetadataStore.getState().setLiveAgent(sessionId, "antigravity", true));
    mocks.baseY = 1;
    await draw("Question 1/2: Which layout?", ...Array<string>(10).fill("output"));
    expect(published()).toEqual([]);
  });
});

describe("approvals across a reply boundary", () => {
  const plan = ["Implement this plan?", "\u203a 1. Yes, implement this plan", "  2. No, stay in Plan mode"];
  const waiting = () => usePaneMetadataStore.getState().metadata[sessionId];
  const setSeat = (seat: ReturnType<typeof sampleSeat>) =>
    useSessionAttentionStore.setState({ seatBySession: { [sessionId]: seat } });

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 480));
    useSettingsStore.setState({ notificationsEnabled: true, notificationSoundEnabled: false });
  });

  it("reports a Plan choice after Codex finishes and clears it when the editor returns", async () => {
    setSeat(sampleSeat("ended", { turn_ended_at: 10 }));
    await render("codex");
    await draw(...plan);
    expect(published()).toEqual(["approval"]);
    expect(waiting()).toMatchObject({ agentStatus: "waiting", notificationCount: 1 });
    await draw(...plan, "\u203a Ask a follow-up question", "? for shortcuts");
    expect(published()).toEqual(["approval", "none"]);
    expect(waiting()?.agentStatus).toBeUndefined();
  });

  it.each([
    ["claude", 40, "-- INSERT -- auto mode on"],
    ["claude-codex", 60, "-- NORMAL --"],
    ["claude", 120, "? for shortcuts"],
  ] as const)("ignores quoted choices above the %s editor at %i columns", async (cli, cols, hint) => {
    mocks.cols = cols;
    const rule = "\u2500".repeat(cols);
    setSeat(sampleSeat("ended"));
    await render(cli);
    await draw("Do you want to proceed?", "\u276f 1. Yes", "2. No", rule, "\u276f draft", rule, "Model", "session", hint);
    expect(published()).toEqual([]);
    expect(waiting()?.notificationCount ?? 0).toBe(0);
  });

  it.each([false, true])("reasserts a choice once when the end record follows the screen (hidden=%s)", async hidden => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const show = async (state: "visible" | "hidden") => {
      visibility.mockReturnValue(state);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(700);
      });
    };
    setSeat(sampleSeat("working", { turn_active: true }));
    await render("codex");
    await draw(...plan);
    expect(published()).toEqual(["approval"]);
    setSeat(sampleSeat("needs_answer", { turn_active: true, ask: { kind: "approval", since: 1, count: 1, blocking: true } }));
    if (hidden) await show("hidden");
    setSeat(sampleSeat("ended", { turn_ended_at: 10 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    if (hidden) {
      expect(published()).toEqual(["approval"]);
      await show("visible");
    }
    expect(published()).toEqual(["approval", "approval"]);
    await draw(...plan);
    expect(published()).toHaveLength(2);
    expect(waiting()).toMatchObject({ agentStatus: "waiting", notificationCount: 1 });
  });

  it.each(["codex", "claude", "claude-codex"] as const)("reports folder trust when %s resumes an ended turn", async cli => {
    setSeat(sampleSeat("ended", { turn_ended_at: 10 }));
    await render(cli);
    const trust = cli === "codex"
      ? ["Do you trust the contents of this directory?", "\u203a Yes, I trust this folder", "  No, exit"]
      : ["Quick safety check", "\u276f 1. Yes, I trust this folder", "  2. No, exit"];
    await draw(...trust, "Enter to confirm", ...Array<string>(20).fill(""));
    expect(published()).toEqual(["approval"]);
    expect(waiting()).toMatchObject({ agentStatus: "waiting", notificationCount: 1 });
  });

  it("reports a child's command approval after the Codex parent finishes", async () => {
    setSeat(sampleSeat("background", { turn_ended_at: 10, work: {
      count: null, shown: null, kinds: [{ kind: "subagent", count: 1 }],
    } }));
    await render("codex");
    await draw("Would you like to run the following command?", "  1. Yes, proceed", "\u203a 2. No");
    expect(published()).toEqual(["approval"]);
    expect(waiting()).toMatchObject({ agentStatus: "waiting", notificationCount: 1 });
  });

  it("keeps an approval while Codex shows its diff over the whole screen", async () => {
    const edit = ["Would you like to make the following edits?", "Destination: D:\\work\\a.ts", "\u203a 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)", "Press enter to confirm or esc to cancel"];
    const diff = (from: number) => ["/ P A T C H / / / / /", ...[0, 1, 2].map(row => `    ${from + row} +line`),
      " \u2191/\u2193 to scroll \u00b7 pgup/pgdn to page \u00b7 home/end to jump", " q close"];
    setSeat(sampleSeat("working", { turn_active: true }));
    await render("codex");
    await draw(...edit);
    for (const from of [1, 2, 3]) await draw(...diff(from));
    expect(published()).toEqual(["approval"]);
    expect(waiting()).toMatchObject({ agentStatus: "waiting", notificationCount: 1 });
    await draw(...edit);
    expect(published()).toEqual(["approval"]);
    await draw("Edited a.ts", "Working");
    await draw("Edited a.ts", "Working...");
    expect(published()).toEqual(["approval", "none"]);
    expect(waiting()?.notificationCount).toBe(1);
  });

  it.each([40, 60, 120])("keeps old wording quiet through new output at %i columns", async cols => {
    mocks.cols = cols;
    const quote = "1. No changes";
    setSeat(sampleSeat("working", { turn_active: true }));
    await render("codex");
    await draw(quote);
    setSeat(sampleSeat("ended", { turn_ended_at: 10 }));
    await draw(quote, "\u203a Ask a follow-up question", "? for shortcuts");
    expect(published()).toEqual(["approval", "none"]);

    setSeat(sampleSeat("working", { turn_active: true }));
    await draw(quote, "\u203a Continue", "Working");
    await draw("More output", quote, "Working...");
    expect(published()).toEqual(["approval", "none"]);
    expect(waiting()?.notificationCount).toBe(1);
    expect(waiting()?.agentStatus).toBeUndefined();

    // Different words with the same pattern number must not be suppressed.
    await draw("1. Yes, proceed");
    expect(published()).toEqual(["approval", "none", "approval"]);
    expect(waiting()?.notificationCount).toBe(2);
  });

  it("notices a new prompt below matching lines left in the reply", async () => {
    const reply = ["Would you like to proceed?", "1. No changes"];
    setSeat(sampleSeat("ended"));
    await render("codex");
    await draw(...reply, "\u203a Ask a follow-up question");
    setSeat(sampleSeat("working", { turn_active: true }));
    await draw(...reply, "Working");
    expect(published()).toEqual([]);
    await draw(...reply, "Working", "Would you like to run the following command?");
    expect(published()).toEqual(["approval"]);
    expect(waiting()?.notificationCount).toBe(1);
  });

  it.each([false, true])("accepts the same text only after it disappears (editor=%s)", async editor => {
    const quote = "Would you like to proceed?";
    setSeat(sampleSeat("ended"));
    await render("codex");
    await draw(quote, ...(editor ? ["\u203a", "Context 2% used \u00b7 ready"] : []));
    setSeat(sampleSeat("working", { turn_active: true }));
    await draw(quote, "Working");
    expect(published()).toEqual([]);
    await draw("Working");
    await draw(quote);
    expect(published()).toEqual(["approval"]);
    expect(waiting()?.notificationCount).toBe(1);
  });
});

describe("approval transitions on the terminal screen", () => {
  it("does not reopen approval text in a finished Codex reply on return", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 480));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const seat = (working: boolean) => useSessionAttentionStore.setState({ seatBySession: {
      [sessionId]: working ? sampleSeat("working", { turn_active: true }) : sampleSeat("ended"),
    } });
    seat(true);
    await render("codex");
    await draw("Would you like to proceed?");
    expect(published()).toEqual(["approval"]);
    seat(false);
    for (const state of ["hidden", "visible", "hidden", "visible"] as const) {
      visibility.mockReturnValue(state);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(700);
      });
    }
    expect(published().filter(kind => kind === "approval")).toHaveLength(1);
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).not.toBe("waiting");

    // Starting another turn alone must not revive the same words.
    seat(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(published().filter(kind => kind === "approval")).toHaveLength(1);
    seat(false);

    // A new prompt can reach the screen before the next turn reaches the seat.
    await draw("Would you like to run the following command?");
    expect(published().filter(kind => kind === "approval")).toHaveLength(1);
    seat(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(published().filter(kind => kind === "approval")).toHaveLength(2);
  });

  it.each([
    ["codex", "approval", ["Would you like to run the following command?"]],
    ["codex", "approval", ["Type your answer"]],
    ["claude", "input", ["Which layout?", "\u276f 1. Compact", "2. Roomy", "Enter to select \u00b7 \u2191/\u2193 to navigate"]],
  ] as const)("reports the %s %s once more when the same screen returns (%j)", async (cli, kind, rows) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 480));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    useSettingsStore.setState({ notificationsEnabled: true, notificationSoundEnabled: false });
    await render(cli);
    markTerminalHasLiveOutput(sessionId);
    await draw(...rows);
    expect(published()).toEqual([kind]);
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBe("waiting");

    for (const state of ["hidden", "visible", "visible"] as const) {
      visibility.mockReturnValue(state);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(700);
      });
    }
    expect(mocks.frontendVisibility.slice(-2)).toEqual([false, true]);
    expect(published()).toEqual([kind, kind]);
    await draw(...rows);
    expect(published()).toEqual([kind, kind]);
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.notificationCount).toBe(1);
    await draw("Running");
    await draw("Finished");
    expect(published().at(-1)).toBe("none");
    expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBeUndefined();
  });

  it("publishes only waiting entry and clear transitions to the Rust reducer", async () => {
    await render("claude");
    const prompt = "Do you want to proceed?";
    await draw("Ready");
    await draw(prompt);
    await draw("More output", prompt);
    expect(published()).toEqual(["approval"]);

    await draw("Running");
    await draw("Finished");
    expect(published()).toEqual(["approval", "none"]);
    expect(mocks.emit).toHaveBeenCalledWith("mycmux:session-state-evidence", expect.objectContaining({
      session_id: sessionId, attention: "none", attention_id: null, detail: null, complete: true, resync: false,
    }));
  });
});

describe("limit notice on the terminal screen", () => {
  it("keeps approval and limit lines off the evidence channel", async () => {
    await render("claude");
    const approval = "Do you want to run this private command?";
    await draw(approval);
    await draw(reached);
    expect(published()).toEqual(["approval", "rate_limited"]);
    for (const [event, payload] of mocks.emit.mock.calls as unknown as Array<[string, unknown]>) {
      if (event !== "mycmux:session-state-evidence") continue;
      expect(JSON.stringify(payload)).not.toContain(approval);
      expect(JSON.stringify(payload)).not.toContain(reached);
    }
  });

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
