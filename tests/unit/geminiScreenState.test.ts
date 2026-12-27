import { beforeEach, describe, expect, it, vi } from "vitest";
import screens from "../fixtures/liveTail/cliScreens.json";

const mocks = vi.hoisted(() => ({ emit: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(), emit: mocks.emit,
}));

import {
  forgetGeminiScreen, observeGeminiScreen, readGeminiScreen, stepGeminiScreen, watchUndrawnGeminiTabs,
  type GeminiScreen, type GeminiTurn,
} from "../../src/lib/geminiScreenState";
import {
  liveTerms, markTerminalBufferReady, registerCurrentOutputParser,
} from "../../src/components/terminal/terminalCache";
import { ptyReadGeneration, retainPtyReads } from "../../src/lib/ptyReadGeneration";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

const rule = "─".repeat(40);
const ready = [rule, ">", rule, "? for shortcuts                                  Gemini · high"];
const working = [rule, ">", rule, "esc to cancel                                    Gemini · high"];

// The folder dialog as agy 1.6.3 drew it. The permission and question screens are made
// from the words the program carries; they have not been recorded yet.
const trust = [
  "Accessing workspace:", "C:\\work\\sample", "Do you trust the contents of this project?",
  "Antigravity CLI requires permission to read, edit, and execute files here.",
  "> Yes, I trust this folder", "  No, exit", "↑/↓ Navigate · enter Confirm",
];
const command = [
  "● Bash(mkdir sample)", "Requesting permission for: mkdir sample", "Run this command?",
  "> Yes, allow once", "  Yes, and always allow 'mkdir' (Persist to settings.json)", "  No, deny access",
  "↑/↓ Navigate · enter Confirm",
];
const file = ["│ Allow access to this file? │", "│   1. Yes, allow access │", "│ > 2. No, deny access │"];
const question = ["Question 1/2: どちらの形式にしますか · esc to discard", "> 表", "  文章", "  Write-in..."];

describe("reading a Gemini screen", () => {
  it("tells a dialog waiting for the user from work and from a waiting input box", () => {
    expect(readGeminiScreen(trust)).toBe("approval");
    expect(readGeminiScreen(command)).toBe("approval");
    expect(readGeminiScreen(file)).toBe("approval");
    expect(readGeminiScreen(question)).toBe("input");
    // Screens agy 1.6.2 drew.
    expect(readGeminiScreen(screens.agy_idle)).toBe("ready");
    expect(readGeminiScreen(screens.agy_done)).toBe("ready");
    for (const rows of [screens.agy_generating, screens.agy_thinking_summary, screens.agy_summary_elapsed, screens.agy_tool]) {
      expect(readGeminiScreen(rows)).toBe("working");
    }
    expect(readGeminiScreen(["Signing in..."])).toBeNull();
  });

  it("does not ask when the same words are in the conversation above the input box", () => {
    for (const quoted of [trust, command, file, question]) {
      expect(readGeminiScreen([rule, "> 画面の例を書いて", ...quoted, ...ready])).toBe("ready");
      expect(readGeminiScreen([...quoted, ...working])).toBe("working");
      // Scrolled so far that only the box of the input is left of the hint.
      expect(readGeminiScreen([...quoted, rule, "> 続けて", rule])).toBeNull();
    }
    expect(readGeminiScreen(["Do you want to proceed?", "Run this command?", ...ready])).toBe("ready");
  });

  function reports(sequence: (GeminiScreen | "unreadable" | null)[]) {
    let turn: GeminiTurn = { told: null, replying: false };
    return sequence.map((screen) => {
      const step = stepGeminiScreen(turn, screen);
      turn = step.turn;
      return step.report;
    });
  }

  it("says a reply ended only after one was being written, and says each thing once", () => {
    expect(reports(["ready", "working", "working", null, "approval", "approval", "working", "ready", "ready"]))
      .toEqual([null, "none", null, null, "approval", null, "none", "done", null]);
    // Folder trust at start: answering it ends no reply.
    expect(reports(["approval", "ready"])).toEqual(["approval", "none"]);
    expect(reports(["working", "input", "ready"])).toEqual(["none", "input", "done"]);
    expect(reports(["working", "unreadable", "unreadable", "ready"])).toEqual(["none", "unreadable", null, "done"]);
  });

  beforeEach(() => {
    mocks.emit.mockClear();
    forgetGeminiScreen("tab-1");
  });

  it("hands the backend the kind and the time, never the words", () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    expect(observeGeminiScreen("tab-1", command)).toBe("approval");
    expect(observeGeminiScreen("tab-1", null)).toBe("unreadable");
    expect(mocks.emit.mock.calls).toEqual([
      ["mycmux:session-state-evidence", {
        session_id: "tab-1", attention: "approval", attention_id: null, detail: null, observed_at: 1000, complete: true,
      }],
      ["mycmux:session-state-evidence", {
        session_id: "tab-1", attention: "none", attention_id: null, detail: null, observed_at: 1000, complete: false,
      }],
    ]);
    vi.restoreAllMocks();
  });

  it("reads a tab no terminal draws only when its output grew", async () => {
    useWorkspaceListStore.setState({ workspaces: [{ panes: [{ tabs: [
      { id: "a", sessionId: "tab-1", agentKind: "antigravity" },
      { id: "b", sessionId: "tab-2", agentKind: "codex" },
    ] }] }] } as never);
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    const drawn = new Set<string>();
    const readTail = vi.fn(async () => command);
    const observe = vi.fn();
    const stop = watchUndrawnGeminiTabs({ isDrawn: (id) => drawn.has(id), readTail, observe });
    const output = async (sessionId: string, at: number) => {
      usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { backendLastOutputAt: at });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await output("tab-1", 10);
    await output("tab-2", 10);
    usePaneMetadataStore.getState().setVolatileMetadata("tab-1", { processTitle: "agy" });
    expect(readTail.mock.calls).toEqual([["tab-1"]]);
    expect(observe).toHaveBeenLastCalledWith("tab-1", command);

    readTail.mockRejectedValueOnce(new Error("no terminal buffer for session"));
    await output("tab-1", 20);
    expect(observe).toHaveBeenLastCalledWith("tab-1", null);

    drawn.add("tab-1");
    await output("tab-1", 30);
    expect(readTail).toHaveBeenCalledTimes(2);
    stop();
  });

  it("reads a hidden tab whose terminal part stays mounted", async () => {
    useWorkspaceListStore.setState({ workspaces: [{ panes: [{ tabs: [
      { id: "a", sessionId: "tab-hidden", agentKind: "antigravity" },
    ] }] }] } as never);
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    const term = {} as never;
    let shown = true;
    const release = retainPtyReads("tab-hidden");
    liveTerms.set("tab-hidden", term);
    markTerminalBufferReady(term, ptyReadGeneration("tab-hidden"));
    registerCurrentOutputParser("tab-hidden", term, () => shown);
    const readTail = vi.fn(async () => command);
    const stop = watchUndrawnGeminiTabs({ readTail, observe: vi.fn() });
    const output = async (at: number) => {
      usePaneMetadataStore.getState().setVolatileMetadata("tab-hidden", { backendLastOutputAt: at });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await output(10);
    expect(readTail).not.toHaveBeenCalled();
    shown = false;
    await output(20);
    expect(readTail).toHaveBeenCalledTimes(1);
    stop();
    liveTerms.delete("tab-hidden");
    release();
  });

  it("takes back \"unreadable\" when the tab is no longer Gemini", () => {
    observeGeminiScreen("tab-1", null);
    forgetGeminiScreen("tab-1");
    expect(mocks.emit).toHaveBeenLastCalledWith("mycmux:session-state-evidence",
      expect.objectContaining({ attention: "none", complete: true }));
    mocks.emit.mockClear();
    observeGeminiScreen("tab-1", command);
    mocks.emit.mockClear();
    forgetGeminiScreen("tab-1");
    expect(mocks.emit).not.toHaveBeenCalled();
  });
});
