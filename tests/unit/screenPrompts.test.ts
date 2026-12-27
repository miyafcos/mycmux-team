import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rowsOf } from "./fixtures/askDialog";

const mocks = vi.hoisted(() => ({
  emit: vi.fn(async () => {}),
  unlisten: vi.fn(),
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(),
  emit: mocks.emit,
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.handlers.set(name, handler);
    return mocks.unlisten;
  }),
}));

import {
  liveTerms, markTerminalBufferReady, registerCurrentOutputParser, terminalSizeCache,
} from "../../src/components/terminal/terminalCache";
import { ptyReadGeneration, retainPtyReads } from "../../src/lib/ptyReadGeneration";
import { answerScreenReads, promptOnScreen } from "../../src/lib/screenPrompts";
import type { Seat } from "../../src/lib/seat";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

const rule = "─".repeat(80);
// Claude Code 2.1.358 and Grok 1.0.116 drew these.
const trust = [
  "$ cd 'D:/work/算数' && claude.cmd --model haiku", rule, " Trust this folder?", " D:\\work\\算数",
  " Files here can run code without asking.", " ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel",
];
const declined = [
  ...trust, "Claude Code didn't start because this folder isn't trusted.",
  "Run claude again and choose Yes, or run it in another folder.", "sample@PC MINGW64 /d/work", "$",
];
const grokTrust = [
  "Do you trust the contents of this directory?", "D:\\work\\算数", "Grok Build may run or modify contents in this directory,",
  "posing security risks.", "Yes, proceed                 y", "No, quit                     n", "Grok Build  1.0.116 [stable]",
];
const codexCommand = [
  "› 1. 表を直して", "• 直します。", "Would you like to run the following command?", "$ npm test",
  "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "Press enter to confirm or esc to cancel",
];
// Codex 0.180.0 tells of none of these with a hook.
const codexAsks = {
  plan: ["Implement this plan?", "› 1. Yes, implement this plan          Switch to Default and start coding",
    "  2. Yes, clear context and implement  Fresh thread with this plan", "  3. No, stay in Plan mode             Continue planning with the model",
    "enter select · esc back"],
  tool: ["Field 1/1", "Allow this request?", "› 1. Allow   Run the tool and continue", "  2. Cancel  Cancel this tool call",
    "enter to submit | esc to cancel"],
  form: ["Field 1/1 (1 required unanswered)", "Server: server-1 (environment env-b)", "Confirm", "› 1. True", "  2. False",
    "enter to submit | f6 to decline | esc to cancel"],
  typed: ["Field 1/5 (2 required unanswered)", "Name", "› Type your answer", "⌃p / ⌃n change field | f6 to decline |", "esc to cancel"],
  folder: ["Folder access", "D:\\work\\算数", "Opening will not change saved trust.", "› 1. Open restricted",
    "  2. Back to Agent Command Center", "enter continue · esc back"],
  task: ["Folder access", "D:\\work\\算数", "The folder's trust setting will not change.", "› 1. Open existing task",
    "  2. Back to Agent Command Center", "enter continue · esc back"],
  link: ["Action required", "server-1 needs you to confirm on its site.", "› 1. Open link", "  2. Back",
    "tab / ↑ ↓ move · enter select · esc close"],
  finish: ["Finish in Browser", "Come back when you are done.", "› 1. I finished", "  2. Back", "tab / ↑ ↓ move · enter select · esc close"],
  // Its heading is above the rows that are read.
  long: [...Array.from({ length: 14 }, (_, i) => `The tool reads table ${i + 1}.`), "› 1. Allow   Run the tool and continue",
    "  2. Deny    Decline this tool call", "  3. Cancel  Cancel this tool call", "enter to submit | esc to cancel"],
  verify: ["Approve deployment?", "Server: deployments (environment env-b)", "› 1. Verify and approve (y)", "  2. Cancel this request (c)",
    "Press enter to confirm or esc to cancel"],
};
const codexEditor = ["› Ask Codex to do anything", "Plan mode (⇧tab to cycle) · 100% context left"];
const codexDiff = ["/ P A T C H / / / / / / / / /", "  src/lib/a.ts (+1 -1)", "    1 -old", "    1 +new",
  " ↑/↓ to scroll · pgup/pgdn to page · home/end to jump", " q close"];
const editor = [rule, "❯", rule, "  ? for shortcuts"];
const words = "Do you want to proceed?";
const replying = { kind: "working", ask: null, turn_active: true, turn_ended_at: null } as unknown as Seat;
const over = { kind: "ended", ask: null, turn_active: false, turn_ended_at: 1 } as unknown as Seat;

describe("what the CLI asks on a screen", () => {
  it("reads the prompts and questions of each CLI", () => {
    for (const cli of ["claude", "claude-codex"]) {
      expect(promptOnScreen(trust, 80, cli)).toBe("approval");
      expect(promptOnScreen(rowsOf("permission"), 80, cli)).toBe("approval");
      expect(promptOnScreen(rowsOf("choice"), 80, cli)).toBe("input");
    }
    expect(promptOnScreen(codexCommand, 80, "codex")).toBe("approval");
    expect(promptOnScreen(grokTrust, 80, "grok")).toBe("approval");
  });

  it("asks nothing when the words belong to the conversation or to a CLI that ended", () => {
    expect(promptOnScreen([words, ...editor], 80, "claude", replying)).toBeNull();
    expect(promptOnScreen([...rowsOf("permission"), ...editor], 80, "claude", over)).toBeNull();
    expect(promptOnScreen(declined, 80, "claude")).toBeNull();
    expect(promptOnScreen([...declined, ...editor], 80, "claude")).toBeNull();
    expect(promptOnScreen(["1. Yes", "2. No"], 80, "grok")).toBeNull();
    // Without a selected choice only a reply that still runs can be waiting.
    expect(promptOnScreen([words], 80, "codex", over)).toBeNull();
    expect(promptOnScreen([words], 80, "codex", replying)).toBe("approval");
  });

  it.each(Object.entries(codexAsks))("reads what Codex asks without a hook (%s)", (_, rows) => {
    expect(promptOnScreen(rows, 80, "codex", over)).toBe(rows === codexAsks.typed ? null : "approval");
    expect(promptOnScreen(rows, 80, "codex", replying)).toBe("approval");
    expect(promptOnScreen([...rows, ...codexEditor], 80, "codex", over)).toBeNull();
  });

  it("leaves a question that the reply does not wait for to the record", () => {
    const question = ["Which table?", "› 1. Yes, the second one", "  2. Other", "enter submit   ⌃] skip   ⇧→ main prompt"];
    expect(promptOnScreen(question, 80, "codex", replying)).toBeNull();
    expect(promptOnScreen(["Which table?", "Type your answer", question[3]], 80, "codex", replying)).toBeNull();
  });

  it("does not take a numbered request and its reply for a prompt in Plan mode", () => {
    const talk = ["› 1. Yes と答える表を直して", "2. No の行も直して", "• Would you like to continue? と書いた所を直します。"];
    expect(promptOnScreen([...talk, ...codexEditor], 60, "codex", over)).toBeNull();
  });

  it("leaves out the draft in Grok's box", () => {
    const box = (draft: string) => ["┌" + "─".repeat(40) + "┐", `│ > ${draft}`.padEnd(41) + "│", "└" + "─".repeat(40) + "┘",
      "Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts"];
    expect(promptOnScreen([words, ...box("1. Yes")], 80, "grok", over)).toBeNull();
    expect(promptOnScreen([words, "› 1. Yes", "  2. No", ...box("")], 80, "grok", replying)).toBe("approval");
  });

  it("finds the next prompt below the one that was declined", () => {
    expect(promptOnScreen([...declined.slice(0, -1), ...trust], 80, "claude")).toBe("approval");
  });

  it("reads further up in a narrow terminal", () => {
    const rows = ["Would you like to", "run the following", "command?", ...Array.from({ length: 17 }, (_, i) => `file-${i}.ts`)];
    expect(promptOnScreen(rows, 40, "codex", replying)).toBe("approval");
    expect(promptOnScreen([words, ...rows.slice(3)], 80, "codex", replying)).toBeNull();
  });
});

describe("answering the backend", () => {
  let stop: () => void;
  const askCli = (cli: string, ...tabs: string[]) => mocks.handlers.get("mycmux://read-screens")!({
    payload: tabs.map((session_id) => ({ session_id, cli })),
  });
  const ask = (...tabs: string[]) => askCli("claude", ...tabs);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const answers = () => (mocks.emit.mock.calls as unknown as [string, Record<string, unknown>][])
    .filter(([name]) => name === "mycmux:screen-read")
    .map(([, { session_id, prompt, drawn }]) => [session_id, prompt, drawn]);
  const release: (() => void)[] = [];
  const draw = (sessionId: string, isDrawn = () => true) => {
    const term = {} as never;
    release.push(retainPtyReads(sessionId), () => liveTerms.delete(sessionId));
    liveTerms.set(sessionId, term);
    markTerminalBufferReady(term, ptyReadGeneration(sessionId));
    registerCurrentOutputParser(sessionId, term, isDrawn);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.emit.mockClear();
    mocks.unlisten.mockClear();
    useWorkspaceListStore.setState({ workspaces: [{ panes: [{ tabs: ["one", "two"].map((id) => ({ id, sessionId: id })) }] }] } as never);
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    useSessionAttentionStore.setState({ seatBySession: {} });
  });
  afterEach(() => {
    stop();
    for (const end of release.splice(0)) end();
    terminalSizeCache.clear();
    vi.useRealTimers();
  });

  it("reads the tabs of this window one after the other", async () => {
    const reads: string[] = [];
    let done = () => {};
    const slow = new Promise<void>((resolve) => { done = resolve; });
    stop = answerScreenReads(async (sessionId) => {
      reads.push(sessionId);
      if (sessionId === "one") await slow;
      return sessionId === "one" ? trust : editor;
    });
    ask("one", "elsewhere", "two");
    ask("one");
    await pass(500);
    expect(reads).toEqual(["one"]);
    done();
    await pass(5_000);
    expect(answers()).toEqual([["one", "approval", false], ["two", null, false], ["one", "approval", false]]);
  });

  it("looks again before it says that a prompt is gone", async () => {
    let rows = trust;
    const read = vi.fn(async () => rows);
    stop = answerScreenReads(read);
    ask("one");
    await pass(0);
    rows = [];
    ask("one");
    await pass(700);
    rows = trust;
    await pass(100);
    expect(answers()).toEqual([["one", "approval", false], ["one", "approval", false]]);

    rows = declined;
    read.mockClear();
    ask("one");
    await pass(790);
    expect(answers()).toHaveLength(2);
    await pass(20);
    expect(answers()[2]).toEqual(["one", null, false]);
    expect(read).toHaveBeenCalledTimes(3);

    ask("one");
    await pass(10);
    expect(answers()[3]).toEqual(["one", null, false]);
  });

  it("repeats what a drawn terminal told, once its screen says the same", async () => {
    draw("one");
    stop = answerScreenReads(async () => trust);
    ask("one");
    await pass(400);
    expect(answers()).toEqual([]);
    usePaneMetadataStore.setState({ metadata: { one: { agentStatus: "waiting" } } } as never);
    await pass(400);
    expect(answers()).toEqual([["one", "approval", true]]);

    // The terminal goes by the end of the reply as well, so it decides when they never agree.
    usePaneMetadataStore.setState({ metadata: {} });
    ask("one");
    await pass(810);
    expect(answers()[1]).toEqual(["one", null, true]);
  });

  it("goes by the terminal that was drawn while its screen was read", async () => {
    let drawn = false;
    draw("one", () => drawn);
    usePaneMetadataStore.setState({ metadata: { one: { agentStatus: "waiting" } } } as never);
    stop = answerScreenReads(async () => {
      drawn = true;
      return trust;
    });
    ask("one");
    await pass(0);
    expect(answers()).toEqual([["one", "approval", true]]);
  });

  it("goes on with what was told while Codex shows a diff over the whole screen", async () => {
    let rows = codexCommand;
    stop = answerScreenReads(async () => rows);
    askCli("codex", "one");
    await pass(10);
    rows = codexDiff;
    askCli("codex", "one");
    await pass(3_000);
    expect(answers()).toEqual([["one", "approval", false]]);

    draw("two");
    usePaneMetadataStore.setState({ metadata: { two: { agentStatus: "waiting" } } } as never);
    askCli("codex", "two");
    await pass(10);
    expect(answers()[1]).toEqual(["two", "approval", true]);

    // The user came back and opened the diff before the drawn terminal had looked at the prompt.
    usePaneMetadataStore.setState({ metadata: {} } as never);
    askCli("codex", "two");
    await pass(3_000);
    expect(answers()).toHaveLength(2);

    // Only Codex has such views. In another CLI the words belong to the conversation.
    ask("one");
    await pass(810);
    expect(answers()[2]).toEqual(["one", null, false]);
  });

  it("tells whether the input box is there instead", async () => {
    let rows = ["• 直します。", ...codexEditor];
    stop = answerScreenReads(async () => rows);
    const last = () => (mocks.emit.mock.calls as unknown as [string, Record<string, unknown>][])[mocks.emit.mock.calls.length - 1][1];
    askCli("codex", "one");
    await pass(10);
    expect(last()).toEqual({ session_id: "one", prompt: null, drawn: false, composer: true });
    rows = ["Something new to answer", "press any key"];
    askCli("codex", "one");
    await pass(10);
    expect(last()).toEqual({ session_id: "one", prompt: null, drawn: false, composer: false });
    rows = codexCommand;
    askCli("codex", "one");
    await pass(10);
    expect(last()).toEqual({ session_id: "one", prompt: "approval", drawn: false, composer: false });
  });

  it("tells in time that the prompts of many hidden terminals are gone", async () => {
    const tabs = Array.from({ length: 7 }, (_, index) => `tab-${index}`);
    useWorkspaceListStore.setState({ workspaces: [{ panes: [{ tabs: tabs.map((id) => ({ id, sessionId: id })) }] }] } as never);
    let rows = trust;
    stop = answerScreenReads(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return rows;
    });
    ask(...tabs);
    await pass(1_500);
    expect(answers()).toEqual(tabs.map((id) => [id, "approval", false]));
    rows = declined;
    ask(...tabs);
    // The backend asks every two seconds, and all of it has to fit in five.
    await pass(3_000);
    expect(answers().slice(7).sort()).toEqual(tabs.map((id) => [id, null, false]));
  });

  it("reads another terminal while one waits to be looked at again", async () => {
    const reads: string[] = [];
    let rows = trust;
    stop = answerScreenReads(async (sessionId) => {
      reads.push(sessionId);
      return sessionId === "one" ? rows : editor;
    });
    ask("one");
    await pass(0);
    rows = declined;
    reads.length = 0;
    ask("one");
    await pass(100);
    ask("two", "one");
    await pass(10);
    expect(reads).toEqual(["one", "two"]);
    expect(answers()).toEqual([["one", "approval", false], ["two", null, false]]);
    await pass(800);
    expect(reads).toEqual(["one", "two", "one", "one"]);
    expect(answers()[2]).toEqual(["one", null, false]);
  });

  it("goes on at once after a terminal that did not answer", async () => {
    stop = answerScreenReads(async (sessionId) => {
      if (sessionId === "two") return trust;
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      throw new Error("get_session_scrollback timed out");
    });
    ask("one", "two");
    await pass(4_010);
    expect(answers()).toEqual([["two", "approval", false]]);
  });

  it("leaves out a terminal it cannot read, and ends with the window", async () => {
    stop = answerScreenReads(async (sessionId) => {
      if (sessionId === "one") throw new Error("no terminal buffer for session");
      return trust;
    });
    ask("one", "two");
    await pass(10);
    expect(answers()).toEqual([["two", "approval", false]]);
    stop();
    await pass(0);
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });
});
