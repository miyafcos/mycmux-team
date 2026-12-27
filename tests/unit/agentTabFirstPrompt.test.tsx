// @vitest-environment jsdom
import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), mappings: vi.fn(), send: vi.fn(), release: vi.fn(), connectRelease: vi.fn(), tail: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<typeof import("../../src/lib/ipc")>(), readAgentSessionMappings: mocks.mappings }));
vi.mock("../../src/stores/liveBriefStore", async original => ({ ...await original<typeof import("../../src/stores/liveBriefStore")>(), holdDetailSession: () => mocks.release, connectLiveBriefStore: () => mocks.connectRelease }));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: mocks.send, readPaneTail: mocks.tail }));
import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { AgentTabConversation } from "../../src/components/terminal/AgentTabConversation";
import { awaitsFirstPrompt, showsStartupDialog } from "../../src/components/terminal/agentTabConversationModel";
import { agentTabStrings } from "../../src/components/terminal/agentTabStrings";
import { FIRST_PROMPT_ROWS, FIRST_RECORD_WAIT_MS } from "../../src/components/terminal/useFirstPromptConversation";
import { useToastStore } from "../../src/stores/toastStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { useRecentInputStore } from "../../src/stores/recentInputStore";
import { useUiStore } from "../../src/stores/uiStore";
import {
  beginTerminalBufferWrite, cancelTerminalBufferWrites, isTerminalParsingCurrentOutput, liveTerms, markTerminalBufferReady, registerCurrentOutputParser,
} from "../../src/components/terminal/terminalCache";
import { clearSessionFrontendActivity, markSessionFrontendActivity } from "../../src/lib/agentDormancy";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { ptyReadGeneration, retainPtyReads } from "../../src/lib/ptyReadGeneration";
import type { PaneTab, Workspace } from "../../src/types";

const RULE = "─".repeat(60);
const CLAUDE = ["▐▛███▛█   Claude Code v2.1.357", "▝▜██████▀  Opus 5.6 with xhigh effort", "▝▝   ▝▝   C:\\work\\hikari-sta"];
const claudeScreen = (input = "", ...between: string[]) => [...CLAUDE, ...between, RULE, input ? `❯ ${input}` : "❯", RULE, "? for shortcuts"];
const codexScreen = (input = "Ask Codex to do anything", ...between: string[]) => [
  "│ >_ OpenAI Codex (v0.177.4) │", "│ model:     gpt-6 /model to change │", ...between, RULE, `› ${input}`, RULE, "Context 100% left · ~ · Ready",
];
const trustScreen = [...CLAUDE, RULE, "Do you trust the files in this folder?", "❯ 1. Yes, proceed", "2. No, exit", "Enter to confirm · Esc to cancel"];

describe("what the screen proves before a first message", () => {
  it("accepts the empty input box of a newly started CLI", () => {
    expect(awaitsFirstPrompt("claude", claudeScreen())).toBe(true);
    expect(awaitsFirstPrompt("claude", claudeScreen('Try "fix lint errors"'))).toBe(true);
    expect(awaitsFirstPrompt("claude-codex", claudeScreen())).toBe(true);
    expect(awaitsFirstPrompt("codex", codexScreen())).toBe(true);
    // The marker of the Ultra effort.
    expect(awaitsFirstPrompt("codex", codexScreen().map(row => row.replace("›", "»")))).toBe(true);
    // An answered question left in scrollback sits above the banner of the running CLI.
    expect(awaitsFirstPrompt("claude", ["Do you trust the files in this folder?", ...claudeScreen()])).toBe(true);
    // The check for a new version ends seconds after the start; its notice takes nothing away from the box.
    expect(awaitsFirstPrompt("claude", [...claudeScreen(), "Update available! Run: claude update"])).toBe(true);
  });

  it.each([
    ["nothing", "claude", []],
    ["a shell", "claude", ["PS C:\\work> claude"]],
    ["a start without an input box", "claude", CLAUDE],
    ["a box without the banner", "claude", [RULE, "❯", RULE, "? for shortcuts"]],
    ["folder trust", "claude", trustScreen],
    ["folder trust under a box", "claude", claudeScreen("", "Do you trust the files in this folder?")],
    ["sign in", "claude", [...CLAUDE, "Select login method:", "❯ 1. Claude account with subscription", "2. Console account"]],
    ["a signed out footer", "claude", [...claudeScreen(), "Not logged in · Run /login"]],
    ["a highlighted choice", "claude", claudeScreen("", "❯ 2. Keep the current model")],
    ["a typed draft", "claude", claudeScreen("half a message")],
    ["a continued conversation", "claude", claudeScreen("", "❯ first request", "● reply")],
    ["a CLI that left the shell below its old box", "claude", [...claudeScreen(), "PS C:\\work>"]],
    ["a running turn", "claude", claudeScreen("", "esc to interrupt")],
    ["a loading model", "codex", codexScreen("Ask Codex to do anything", "│ model:     loading │")],
    ["an update menu", "codex", [...codexScreen().slice(0, 1), "Update available! 1.0 -> 2.0", "› 1. Update now", "2. Skip", "Press enter to continue"]],
    ["an unknown placeholder", "codex", codexScreen("Explain this codebase")],
    ["earlier Codex prompts", "codex", codexScreen("Ask Codex to do anything", "› first request", "• reply")],
    ["earlier Ultra prompts", "codex", codexScreen("Ask Codex to do anything", "» first request")],
    ["Grok, whose startup screens are not captured", "grok", ["┌──────┐", "│ >    │", "└──────┘", "Ctrl+x:shortcuts"]],
  ])("keeps the terminal for %s", (_name, kind, rows) => {
    expect(awaitsFirstPrompt(kind, rows)).toBe(false);
  });

  it("does not take the recorded mid-conversation screens for a new one", () => {
    const screens: Record<string, string[]> = JSON.parse(readFileSync(resolve("tests/fixtures/liveTail/cliScreens.json"), "utf8"));
    for (const [name, kind] of [["claude_done", "claude"], ["claude_codex_done", "claude-codex"], ["codex_done", "codex"]]) {
      expect(awaitsFirstPrompt(kind, screens[name].map(row => row.trim()).filter(Boolean)), name).toBe(false);
    }
  });

  it("ends a busy view only for a dialog", () => {
    expect(showsStartupDialog(trustScreen)).toBe(true);
    expect(showsStartupDialog([...trustScreen, ...claudeScreen()])).toBe(false);
    expect(showsStartupDialog(claudeScreen("", "❯ explain /login"))).toBe(false);
    for (const marker of ["›", "»"]) {
      expect(showsStartupDialog(codexScreen("Ask Codex to do anything", `${marker} explain /login`)), marker).toBe(false);
      expect(showsStartupDialog(codexScreen("Ask Codex to do anything", `${marker} what does "Sign in with ChatGPT" do`)), marker).toBe(false);
    }
    expect(showsStartupDialog(["Sign in with ChatGPT", "Press enter to continue"])).toBe(true);
    expect(showsStartupDialog(claudeScreen("", "● The page says: do you trust this folder?"))).toBe(false);
    expect(showsStartupDialog([...CLAUDE, "✻ Thinking…", RULE, "❯ 1. one", "2. two", RULE])).toBe(false);
  });
});

const sessionId = "s1", tabId = "t1";
const workspace = (tab: Partial<PaneTab> = {}): Workspace => ({ id: "w", name: "Fixture", gridTemplateId: "1x1", status: "running", createdAt: 1, panes: [
  { id: "p", sessionId, agentId: "claude", activeTabId: tabId, tabs: [{ id: tabId, sessionId, agentId: "claude", agentKind: "claude", type: "terminal", label: "Fixture agent", ...tab }] },
] });
let host: HTMLDivElement, root: Root, rows: string[];
let input = createRef<HTMLTextAreaElement>();
const onVisible = vi.fn();
// What is under the conversation is not drawn: it still shows the empty box the conversation opened on.
const readScreen = () => panel() ? claudeScreen() : rows;
let releaseReads: () => void;
const term = () => liveTerms.get(sessionId)!;
const beginWrite = () => beginTerminalBufferWrite(sessionId, term(), ptyReadGeneration(sessionId));

function Tab({ active, below, request }: { active?: boolean; below: ReactNode; request?: number }) {
  const selected = useUiStore(state => state.activePaneId === sessionId);
  return <div data-agent-tab-surface="true"><textarea data-terminal-input="true" /><AgentTabConversation sessionId={sessionId} tabId={tabId}
    agentKind="claude" visible active={active ?? selected} inputRef={input} composerFocusRequest={request} onTerminal={() => {}} onEscape={() => {}} onVisible={onVisible} readScreen={readScreen} />{below}</div>;
}
async function render(active?: boolean, below: ReactNode = null, request?: number) {
  await act(async () => root.render(<Tab active={active} below={below} request={request} />));
}
const tick = (ms = 500) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const panel = () => host.querySelector<HTMLElement>(".terminal-transcript-panel--tab");
const welcome = () => host.querySelector<HTMLElement>(".agent-tab-new-conversation");
async function open() {
  rows = claudeScreen();
  await render();
  await tick(); await tick();
  await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
  await tick(0);
  expect(welcome()).not.toBeNull();
  expect(input.current).not.toBeNull();
}
async function type(value: string) {
  await act(async () => useComposerStore.getState().setDraft(sessionId, value));
}
async function enter() {
  await act(async () => { input.current!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await tick(0);
}
const recordArrives = () => act(async () => useLiveBriefStore.setState({
  briefsBySession: { [sessionId]: { ptySessionId: sessionId, agentKind: "claude", agentSessionId: "agent-1", telemetryHealth: "live", operationalState: "idle",
    pendingOptions: [], taskSourceEventIds: [], checkpointEvidenceEventIds: [], eventSeq: 2, lastEventAt: Date.now(), lastSuccessfulReadAt: Date.now() } as never },
  eventsBySession: { [sessionId]: [
    { eventId: "u", sourceRevision: 1, occurredAt: Date.now(), sourceByteStart: 0, sourceByteEnd: 10, kind: { type: "userMessage", kind: "taskStart", text: "first request", digest: "u" } },
    { eventId: "a", sourceRevision: 2, occurredAt: Date.now(), sourceByteStart: 10, sourceByteEnd: 20, kind: { type: "agentMessage", text: "**the reply**" } },
  ] },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  mocks.invoke.mockReset(); mocks.invoke.mockResolvedValue(null);
  mocks.mappings.mockReset(); mocks.mappings.mockResolvedValue({});
  mocks.send.mockReset(); mocks.send.mockResolvedValue({ confirmed: true });
  onVisible.mockClear();
  useSettingsStore.setState({ conversationHistoryMode: "legacy", agentTabContent: "conversation" });
  useWorkspaceListStore.setState({ workspaces: [workspace()], activeWorkspaceId: "w" });
  usePaneMetadataStore.setState({ metadata: { [sessionId]: { agentKind: "claude", cwd: "C:\\work\\hikari-sta" } }, lastLog: {}, lastLogAt: {},
    volatileMetadata: { [sessionId]: { ptyAlive: true, liveAgentKind: "claude", liveAgentStartedAt: Date.now() } } });
  useSessionAttentionStore.getState().resetForTests();
  useLiveBriefStore.getState().reset();
  useDashboardViewStore.setState({ open: false });
  useRecentInputStore.setState({ recentBySession: {} });
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, commandKindBySession: {}, questionGuardBySession: {},
    dashboardOptimisticMessagesBySession: {}, dashboardRetryBySession: {}, pendingBySession: {}, dashboardSentAtBySession: {} });
  useUiStore.setState({ activePaneId: sessionId });
  input = createRef<HTMLTextAreaElement>();
  rows = [];
  mocks.tail.mockReset(); mocks.tail.mockImplementation(async () => rows);
  useToastStore.setState({ toasts: [] });
  clearSessionFrontendActivity(sessionId);
  forgetSessionDraft(sessionId);
  releaseReads = retainPtyReads(sessionId);
  liveTerms.set(sessionId, {} as never);
  markTerminalBufferReady(term());
  registerCurrentOutputParser(sessionId, term(), () => !panel());
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  cancelTerminalBufferWrites(term());
  liveTerms.delete(sessionId);
  releaseReads();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("a new tab starting in the conversation view", () => {
  it("stays on the terminal until the input box has been there for two reads", async () => {
    rows = ["PS C:\\work> claude"];
    await render(); await tick(3000);
    expect(panel()).toBeNull();
    rows = claudeScreen();
    await tick();
    expect(panel()).toBeNull();
    await tick();
    expect(welcome()?.textContent).toBe("新しい会話hikari-sta");
    expect(panel()!.textContent).not.toContain("まだ返事はありません");
    expect(onVisible).toHaveBeenLastCalledWith(true, expect.anything());
  });

  it("requires two fresh prompt reads after a pending write", async () => {
    rows = claudeScreen();
    await render(); await tick();
    const finish = beginWrite();
    await tick(1000);
    expect(panel()).toBeNull();
    finish(true);
    await tick();
    expect(panel()).toBeNull();
    await tick();
    expect(welcome()).not.toBeNull();
  });

  it("leaves the terminal in front while words are being converted in it", async () => {
    const element = document.createElement("div");
    const words = element.appendChild(document.createElement("div"));
    words.className = "composition-view active";
    Object.assign(term(), { element });
    rows = claudeScreen();
    await render(); await tick(3000);
    expect(panel()).toBeNull();
    // Given up. Two reads must agree again before anything is covered.
    words.className = "composition-view";
    await tick();
    expect(panel()).toBeNull();
    await tick();
    expect(welcome()).not.toBeNull();
  });

  it("leaves a message being written below the terminal in front until it is taken back", async () => {
    rows = claudeScreen();
    // Another pane is selected: the press on the field is all that says which tab is being used.
    useUiStore.setState({ activePaneId: "other" });
    await render(undefined, <PaneComposer sessionId={sessionId} target={{ command: "claude", agentKind: "claude" }} presendVisible={false} />);
    const below = host.querySelector<HTMLTextAreaElement>("[data-composer-session] textarea")!;
    await act(async () => below.focus());
    expect(useUiStore.getState().activePaneId).toBe(sessionId);
    await type("なおして");
    await tick(5000);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(below);
    await type("");
    await tick();
    expect(panel()).toBeNull();
    await tick();
    expect(welcome()).not.toBeNull();
    await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
    await tick(0);
    expect(document.activeElement).toBe(input.current);
  });

  describe("when the record of a message sent from the terminal arrives", () => {
    const below = () => host.querySelector<HTMLTextAreaElement>("[data-composer-session] textarea")!;
    const terminal = () => host.querySelector<HTMLTextAreaElement>("[data-terminal-input]")!;
    async function sentFromTerminal(props: { active?: boolean; composerFocusRequest?: number } = {}) {
      rows = claudeScreen("", "❯ first request", "● reply");
      await render(props.active, <PaneComposer sessionId={sessionId} target={{ command: "claude", agentKind: "claude" }} presendVisible={false} />, props.composerFocusRequest);
      await tick();
      expect(panel()).toBeNull();
    }
    const settled = async () => {
      await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
      await tick(0);
    };

    it("moves the keyboard from the terminal to the reply", async () => {
      await sentFromTerminal();
      terminal().focus();
      await recordArrives(); await settled();
      expect(panel()!.textContent).toContain("the reply");
      expect(document.activeElement).toBe(input.current);
    });

    it("leaves the keyboard in a field outside the tab", async () => {
      await sentFromTerminal();
      const elsewhere = document.body.appendChild(document.createElement("input"));
      elsewhere.focus();
      await recordArrives(); await settled();
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(elsewhere);
      elsewhere.remove();
    });

    it("waits while the next message is being written below the terminal", async () => {
      await sentFromTerminal();
      await act(async () => below().focus());
      await type("続きは");
      await recordArrives();
      await tick(5000);
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(below());
      // Sent, or taken back.
      await type("");
      await tick(); await settled();
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(input.current);
    });

    it("waits while words are being converted in the terminal", async () => {
      const element = document.createElement("div");
      const words = element.appendChild(document.createElement("div"));
      words.className = "composition-view active";
      Object.assign(term(), { element });
      await sentFromTerminal();
      terminal().focus();
      await recordArrives();
      await tick(5000);
      expect(panel()).toBeNull();
      words.className = "composition-view";
      await tick(); await settled();
      expect(document.activeElement).toBe(input.current);
    });

    it("waits for a line begun in the terminal, but not without end", async () => {
      await sentFromTerminal();
      terminal().focus();
      markSessionFrontendActivity(sessionId);
      observeSessionInput(sessionId, "続きは");
      await recordArrives();
      await tick(9000);
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(terminal());
      await tick(1500); await settled();
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(input.current);
    });

    it("waits for a pause in the typing", async () => {
      await sentFromTerminal();
      terminal().focus();
      for (let at = 0; at < 6; at++) {
        markSessionFrontendActivity(sessionId);
        if (at === 1) await recordArrives();
        await tick();
        expect(panel()).toBeNull();
      }
      await tick(); await settled();
      expect(document.activeElement).toBe(input.current);
    });

    it("keeps the wait through a render that changes nothing", async () => {
      await sentFromTerminal();
      terminal().focus();
      markSessionFrontendActivity(sessionId);
      await recordArrives();
      await tick(200);
      markSessionFrontendActivity(sessionId);
      await tick(1100);
      // The typing is over, and the next look at it is still to come.
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(panel()).toBeNull();
      await tick(200); await settled();
      expect(onVisible).toHaveBeenLastCalledWith(true, expect.anything());
      expect(document.activeElement).toBe(input.current);
    });

    it("does not make a person who asks for the conversation wait", async () => {
      await sentFromTerminal();
      await act(async () => below().focus());
      await type("続きは");
      await recordArrives();
      await tick();
      expect(panel()).toBeNull();
      await render(undefined, <PaneComposer sessionId={sessionId} target={{ command: "claude", agentKind: "claude" }} presendVisible={false} />, 1);
      await settled();
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(input.current);
      expect(input.current!.value).toBe("続きは");
    });

    it("does not make a person who asked before the record came wait, until they type again", async () => {
      const composer = <PaneComposer sessionId={sessionId} target={{ command: "claude", agentKind: "claude" }} presendVisible={false} />;
      await sentFromTerminal();
      terminal().focus();
      markSessionFrontendActivity(sessionId);
      observeSessionInput(sessionId, "続きは");
      await render(undefined, composer, 1);
      await recordArrives(); await settled();
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(input.current);

      // The record is lost, and the terminal is back with what was written there.
      await act(async () => useLiveBriefStore.setState({ eventsBySession: {} }));
      expect(panel()).toBeNull();
      await render(undefined, composer, 2);
      terminal().focus();
      await act(async () => { terminal().dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); });
      markSessionFrontendActivity(sessionId);
      await recordArrives(); await settled();
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(terminal());
    });

    it("shows a conversation that was readable from the start at once", async () => {
      rows = claudeScreen("", "❯ first request", "● reply");
      markSessionFrontendActivity(sessionId);
      await recordArrives();
      await render();
      expect(panel()).not.toBeNull();
    });
  });

  it("opens once the input box is empty, whatever was typed and taken back", async () => {
    rows = claudeScreen();
    await render();
    markSessionFrontendActivity(sessionId);
    observeSessionInput(sessionId, "never mind");
    // A slow CLI still draws the empty box, long after the last key.
    await tick(3000);
    expect(panel()).toBeNull();
    markSessionFrontendActivity(sessionId);
    observeSessionInput(sessionId, "\x15");
    await tick(2000);
    expect(panel()).not.toBeNull();
  });

  it("leaves the keyboard alone in a tab nobody selected", async () => {
    useUiStore.setState({ activePaneId: "other" });
    rows = claudeScreen();
    await render(); await tick(); await tick(); await tick(0);
    expect(welcome()).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(useUiStore.getState().activePaneId).toBe("other");
  });

  it("gives a key typed into the terminal time to show in its input box", async () => {
    rows = claudeScreen();
    await render(); await tick();
    markSessionFrontendActivity(sessionId);
    await tick();
    expect(panel()).toBeNull();
    rows = claudeScreen("a");
    await tick(3000);
    expect(panel()).toBeNull();
    rows = claudeScreen();
    await tick(); await tick();
    expect(welcome()).not.toBeNull();
  });

  it("sends the first message although the terminal under the conversation is not drawn", async () => {
    await open();
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    await tick(5000);
    expect(welcome()).not.toBeNull();
    expect(mocks.tail).toHaveBeenLastCalledWith(sessionId, FIRST_PROMPT_ROWS, false, { purpose: "observation" });
    await type("first request");
    await enter();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(useComposerStore.getState().draftBySession[sessionId] ?? "").toBe("");
  });

  it("keeps one read of a slow backend going, not one for every tick", async () => {
    await open();
    mocks.tail.mockClear();
    mocks.tail.mockImplementation(() => new Promise(() => {}));
    await tick(5000);
    expect(mocks.tail).toHaveBeenCalledOnce();
    expect(welcome()).not.toBeNull();
  });

  it("keeps the conversation and its send for a notice of a new version", async () => {
    await open();
    rows = [...claudeScreen(), "Update available! Run: claude update"];
    await tick(3000);
    expect(welcome()).not.toBeNull();
    await type("first request");
    await enter();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it.each(["first message", "follow-up"])("holds the %s back for a dialog the covered terminal has not drawn", async message => {
    await open();
    if (message === "follow-up") {
      await type("first request");
      await enter();
    }
    const sent = message === "follow-up" ? 1 : 0;
    await type(message);
    rows = trustScreen;
    await enter();
    expect(mocks.send).toHaveBeenCalledTimes(sent);
    expect(useComposerStore.getState().draftBySession[sessionId]).toBe(message);
    expect(panel()).toBeNull();
    // The composer that would say it is gone with the conversation.
    expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual([expect.stringContaining(agentTabStrings.promptUnavailable)]);
  });

  it("keeps the message and says so when the screen cannot be read, then sends it", async () => {
    await open();
    await type("kept");
    mocks.tail.mockRejectedValue(new Error("PTY read generation changed"));
    await enter();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(welcome()).not.toBeNull();
    expect(host.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(useComposerStore.getState().draftBySession[sessionId]).toBe("kept");
    expect(host.textContent).toContain(agentTabStrings.screenUnread);
    mocks.tail.mockImplementation(async () => rows);
    await enter();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it("takes the keyboard from the terminal it replaces, and not from elsewhere", async () => {
    rows = claudeScreen();
    await render();
    host.querySelector<HTMLTextAreaElement>("[data-terminal-input]")!.focus();
    await tick(); await tick();
    await act(async () => { await import("../../src/components/terminal/AgentTabConversationControls"); });
    await tick(0);
    expect(document.activeElement).toBe(input.current);
  });

  it("leaves the keyboard in a field outside the tab", async () => {
    const elsewhere = document.body.appendChild(document.createElement("input"));
    rows = claudeScreen();
    await render(); elsewhere.focus();
    await tick(); await tick(); await tick(0);
    expect(welcome()).not.toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("keeps the terminal while the folder question is up", async () => {
    rows = trustScreen;
    await render(); await tick(5000);
    expect(panel()).toBeNull();
    expect(host.querySelector("[data-agent-tab-fallback=empty]")).not.toBeNull();
  });

  it.each([
    ["a resumed launch", () => useWorkspaceListStore.setState({ workspaces: [workspace({ launchEnv: { MYCMUX_RESUME: "claude" } })] })],
    ["a tab already typed into", () => useRecentInputStore.setState({ recentBySession: { [sessionId]: [{ text: "earlier", at: Date.now() }] } as never })],
  ])("keeps the terminal for %s", async (_name, prepare) => {
    prepare();
    rows = claudeScreen();
    await render(); await tick(3000);
    expect(panel()).toBeNull();
  });

  it("goes back to the terminal when a dialog appears afterwards, at once", async () => {
    await open();
    rows = trustScreen;
    await tick();
    expect(panel()).toBeNull();
  });

  it("does not type into a dialog drawn since the last read", async () => {
    await open();
    await type("hello");
    rows = trustScreen;
    await enter();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(panel()).toBeNull();
    expect(useComposerStore.getState().draftBySession[sessionId]).toBe("hello");
  });

  it("does not press the send button into a dialog either", async () => {
    await open();
    await type("hello");
    rows = trustScreen;
    await act(async () => host.querySelector<HTMLButtonElement>(".cmux-composer-send")!.click());
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("shows the sent message before the record, then continues with the same reply field", async () => {
    await open();
    await type("first request");
    await enter();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(host.querySelector("[data-dashboard-optimistic-message]")?.textContent).toContain("first request");
    rows = [...CLAUDE, "❯ first request", "✻ Thinking…", RULE, "❯", RULE, "esc to interrupt"];
    await tick(2000);
    expect(welcome()).not.toBeNull();
    const field = input.current!;
    await type("the next one");
    field.focus(); field.setSelectionRange(3, 3);
    await recordArrives(); await tick();
    expect(welcome()).toBeNull();
    expect(host.querySelector("strong")?.textContent).toBe("the reply");
    expect(input.current).toBe(field);
    expect(field.value).toBe("the next one");
    expect(field.selectionStart).toBe(3);
    expect(document.activeElement).toBe(field);
  });

  it.each([
    "Run /login", "Not logged in", "Invalid API key", "Do you trust the files in this folder?",
    "Select login method:", "› Sign in with a browser",
  ])("uncovers %s beside an empty prompt before the first record", async message => {
    await open();
    await type("first request");
    await enter();
    rows = claudeScreen("", message);
    await tick();
    expect(panel()).toBeNull();
    expect(onVisible).toHaveBeenLastCalledWith(false, expect.anything());
  });

  it("checks for expired login again before sending a follow-up", async () => {
    await open();
    await type("first request");
    await enter();
    await type("kept");
    rows = [...claudeScreen(), "Not logged in · Run /login"];
    await enter();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(useComposerStore.getState().draftBySession[sessionId]).toBe("kept");
    expect(panel()).toBeNull();
  });

  it("keeps the conversation for an update notice before the first record", async () => {
    await open();
    await type("first request");
    await enter();
    rows = [...CLAUDE, "Update available!", "❯ 1. Update now", "2. Skip", "Press enter to continue"];
    await tick(1000);
    expect(welcome()).not.toBeNull();
  });

  it("returns to the terminal when no record follows a send", async () => {
    await open();
    await type("first request");
    await enter();
    await tick(FIRST_RECORD_WAIT_MS - 1000);
    expect(welcome()).not.toBeNull();
    await tick(1500);
    expect(panel()).toBeNull();
  });

  it("keeps the reply field while the new record is being opened", async () => {
    useSettingsStore.setState({ conversationHistoryMode: "manual" });
    await open();
    await type("kept");
    const field = input.current!;
    let finish!: (page: unknown) => void;
    const page = new Promise(done => { finish = done; });
    mocks.mappings.mockResolvedValue({ [sessionId]: { agent_kind: "claude", session_id: "agent-1" } });
    mocks.invoke.mockImplementation(async command => command === "open_transcript_history" ? page
      : command === "heartbeat_transcript_history" ? { hasNewBytes: false } : null);
    await tick(10_000);
    expect(input.current).toBe(field);
    expect(welcome()).not.toBeNull();
    await act(async () => finish({ readerId: "r", sourceGeneration: "g", snapshotEnd: "10", olderCursor: null, newerCursor: "tail", latestCursor: "latest",
      scanContinuation: null, reachedStart: true, reachedFence: true, diagnostics: [], items: [{ occurrenceId: "a:0", sourceStart: "0", sourceEnd: "10", slot: 0,
        kind: "assistant", timestamp: Date.now(), text: "**from the record**", bodyRef: null, callId: null, tool: null, target: null, aliases: [] }] }));
    await tick(100);
    expect(welcome()).toBeNull();
    expect(input.current).toBe(field);
    expect(field.value).toBe("kept");
  });
});
