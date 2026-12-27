import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendResumeMessage, listenForPeerSocketCommands } from "../../src/components/layout/socketCommands";
import { resumeMessage } from "../../src/components/layout/resumeStrings";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import type { ResumeTarget } from "../../src/lib/ipc";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { AgentSessionKind } from "../../src/types";

const m = vi.hoisted(() => ({
  getWindowFragments: vi.fn(), listRunningSessionIds: vi.fn(), getSessionStatusSnapshot: vi.fn(),
  resumeAction: vi.fn(), createSession: vi.fn(), getTerminalBufferLines: vi.fn(),
  preparePaneMessage: vi.fn(), writePaneMessage: vi.fn(), verifyPaneMessage: vi.fn(), getSessionInputRevision: vi.fn(),
  readTrialPlacement: vi.fn(), readTrialConversation: vi.fn(), peer: vi.fn(), listen: vi.fn(),
  noteHumanSent: vi.fn(), noteHumanSentIds: vi.fn(), recordRecentInputText: vi.fn(),
}));
vi.mock("../../src/lib/ipc", () => m);
vi.mock("../../src/lib/humanSent", async original => ({
  ...await original<typeof import("../../src/lib/humanSent")>(), noteHumanSent: m.noteHumanSent,
}));
vi.mock("../../src/stores/recentInputStore", async original => ({
  ...await original<typeof import("../../src/stores/recentInputStore")>(), recordRecentInputText: m.recordRecentInputText,
}));
vi.mock("../../src/lib/livebrief", async original => ({
  ...await original<typeof import("../../src/lib/livebrief")>(), ...m,
}));
vi.mock("../../src/lib/agentWireProduct", async original => ({
  ...await original<typeof import("../../src/lib/agentWireProduct")>(), trialUiEnabled: true,
  readTrialPlacement: m.readTrialPlacement, readTrialConversation: m.readTrialConversation,
}));
vi.mock("../../src/lib/socketCommandWindows", async original => ({
  ...await original<typeof import("../../src/lib/socketCommandWindows")>(),
  requestPeerSocketCommand: m.peer, listenForPeerSocketCommandEvent: m.listen,
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  isTerminalParsingCurrentOutput: () => true, hasMountedTerminal: () => true,
  getTerminalBufferLines: m.getTerminalBufferLines,
}));

const rule = "─".repeat(70);
function box(kind: AgentSessionKind, text = "") {
  if (kind === "grok") return ["┌─────┐", "│ > " + text + " │", "└─────┘", "Ctrl+x:shortcuts  " + (text ? "Enter:send" : "")];
  return [rule, (kind === "codex" ? "› " : "❯ ") + text, rule, "? for shortcuts"];
}

const sentAt = 20;
let target: ResumeTarget;

function mount(kind = target.kind, inputRevision = 3, lastEnterRevision?: number, clearedInputRevision?: number) {
  const tab = { id: target.tabId, sessionId: target.sessionId, agentSessionId: target.agentSessionId,
    agentId: kind === "claude" ? "claude-code" : kind, agentKind: kind, type: "terminal" as const };
  useWorkspaceListStore.setState({ activeWorkspaceId: "ws", workspaces: [{
    id: "ws", name: "one", status: "running", createdAt: 1, gridTemplateId: "1x1",
    panes: [{ id: "pane", tabs: [tab], activeTabId: tab.id, sessionId: tab.sessionId, agentId: tab.agentId }],
  }] });
  usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, kind, true);
  m.preparePaneMessage.mockResolvedValue({ guard: {
    sessionId: tab.sessionId, agentKind: kind, agentSessionId: tab.agentSessionId,
    foreground: [kind, 7], agentPid: 7, agentStartedAt: 10, inputRevision, lastEnterRevision, clearedInputRevision, sessionEpoch: 2,
  } });
  m.getSessionInputRevision.mockImplementation(async () => inputRevision + m.writePaneMessage.mock.calls.length);
  m.getTerminalBufferLines.mockImplementation(() => box(kind, m.writePaneMessage.mock.calls.length ? resumeMessage : ""));
  return { ...target, kind };
}

beforeEach(({ task }) => {
  // Sends are serialized per PTY. A failed test must not block the next one.
  target = {
    kind: "claude", tabId: "tab", sessionId: "pty-" + task.id, agentSessionId: "original", accountId: null,
  };
  vi.useFakeTimers();
  vi.resetAllMocks();
  m.getWindowFragments.mockResolvedValue([]);
  m.listRunningSessionIds.mockResolvedValue([target.sessionId]);
  m.getSessionStatusSnapshot.mockResolvedValue({ sessions: [] });
  m.resumeAction.mockResolvedValue({ reason: null });
  m.readTrialPlacement.mockResolvedValue({ tabs: [] });
  m.writePaneMessage.mockResolvedValue({ sent: true });
  m.verifyPaneMessage.mockResolvedValue({ confirmed: true });
  mount();
});
afterEach(() => {
  forgetSessionDraft(target.sessionId);
  vi.useRealTimers();
  useWorkspaceListStore.setState({ workspaces: [] });
  usePaneMetadataStore.setState({ volatileMetadata: {} });
});

async function settle<T>(operation: Promise<T>, within = 3000) {
  // Each screen read can import a module before scheduling the next poll.
  // A single clock jump can end before the first poll has been installed.
  let done = false;
  const finish = () => { done = true; };
  void operation.then(finish, finish);
  for (let elapsed = 0; !done && elapsed < within; elapsed += 50) {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(50);
  }
  if (!done) {
    const calls = [m.resumeAction, m.listRunningSessionIds, m.getTerminalBufferLines,
      m.preparePaneMessage, m.writePaneMessage, m.verifyPaneMessage].map(mock => mock.mock.calls.length);
    throw new Error("Resume stalled (checks, launches checked, reads, prepares, writes, verifications) " + calls.join(", "));
  }
  return operation;
}
const writes = () => m.writePaneMessage.mock.calls.map(([, data]) => data);

describe("resume a saved terminal conversation", () => {
  it.each(["claude", "claude-codex", "codex", "grok"] as const)("sends only the fixed text and Enter to %s without recording a human input", async kind => {
    const result = await settle(sendResumeMessage(mount(kind), sentAt));
    expect(result.result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
    expect(m.writePaneMessage.mock.calls[1][0]).toBe(m.writePaneMessage.mock.calls[0][0]);
    expect(m.resumeAction.mock.calls).toEqual(Array(3).fill([{ op: "check", id: "original", sentAt }]));
    expect(m.noteHumanSent).not.toHaveBeenCalled();
    expect(m.noteHumanSentIds).not.toHaveBeenCalled();
    expect(m.recordRecentInputText).not.toHaveBeenCalled();
  });

  it.each(["claude", "claude-codex"] as const)("recognizes a fresh %s example but never submits a matching draft", async kind => {
    const fresh = mount(kind, 0);
    const example = 'Try "explain this example"';
    m.getTerminalBufferLines.mockImplementation(() => box(kind, writes().length ? resumeMessage : example));
    observeSessionInput(fresh.sessionId, example);
    expect((await sendResumeMessage(fresh, sentAt)).result).toBe("notDelivered");
    expect(writes()).toEqual([]);
    forgetSessionDraft(fresh.sessionId);
    expect((await settle(sendResumeMessage(fresh, sentAt))).result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("protects a matching Claude draft after the window loses its input history", async () => {
    m.getTerminalBufferLines.mockReturnValue(box("claude", 'Try "explain this example"'));
    expect((await sendResumeMessage(target, sentAt)).result).toBe("notDelivered");
    expect(writes()).toEqual([]);
  });

  it.each([
    ["before the body", "Ask a follow-up question", 2, "local"],
    ["before Enter while the screen still shows our text", "Ask Codex to do anything", 3, "local"],
    ["before Enter with only the screen showing the edit", "Ask a follow-up question", 3, "screen"],
  ] as const)("protects a matching Codex draft typed %s", async (_, suggestion, check, source) => {
    const codex = mount("codex", 0);
    m.getTerminalBufferLines.mockImplementation(() => box("codex", writes().length ? resumeMessage : suggestion));
    m.resumeAction.mockImplementation(async () => {
      if (m.resumeAction.mock.calls.length === check) {
        if (source === "screen") {
          m.getTerminalBufferLines.mockReturnValue(box("codex", suggestion));
        } else {
          observeSessionInput(codex.sessionId, suggestion);
        }
      }
      return {};
    });
    const result = await settle(sendResumeMessage(codex, sentAt));
    expect(result).toEqual({ result: "notDelivered", reason: expect.stringContaining("書きかけ") });
    expect(writes()).toEqual(check === 2 ? [] : [resumeMessage]);
  });

  it.each([
    ["Esc", ["\x1b"], 1, undefined],
    ["erasing the last character", ["文", "\x7f"], 9, 7],
    ["clearing the line", ["text", "\x15"], 2, undefined],
  ] as const)("resumes once at a Codex suggestion after %s without Enter", async (_, keys, revision, lastEnter) => {
    const codex = mount("codex", revision, lastEnter, revision);
    for (const key of keys) observeSessionInput(codex.sessionId, key);
    m.getTerminalBufferLines.mockImplementation(() =>
      box("codex", writes().length ? resumeMessage : "Ask a follow-up question"));
    expect((await settle(sendResumeMessage(codex, sentAt))).result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("still protects a Codex suggestion after another write follows an empty line", async () => {
    const codex = mount("codex", 3, undefined, 2);
    observeSessionInput(codex.sessionId, "x\x7f");
    m.getTerminalBufferLines.mockReturnValue(box("codex", "Ask a follow-up question"));
    expect(await settle(sendResumeMessage(codex, sentAt))).toEqual({
      result: "notDelivered", reason: expect.stringContaining("書きかけ"),
    });
    expect(writes()).toEqual([]);
  });

  it.each([undefined, 6])("refuses a Codex suggestion after losing input history (last Enter %s)", async lastEnter => {
    const codex = mount("codex", 7, lastEnter);
    const suggestion = "Ask a follow-up question";
    observeSessionInput(codex.sessionId, suggestion);
    forgetSessionDraft(codex.sessionId);
    m.getTerminalBufferLines.mockImplementation(() => box("codex", writes().length ? resumeMessage : suggestion));
    const result = await settle(sendResumeMessage(codex, sentAt));
    expect(result).toEqual({ result: "notDelivered", reason: expect.stringContaining("書きかけ") });
    expect(writes()).toEqual([]);
  });

  it.each([
    ["at startup", "Ask Codex to do anything", 0],
    ["after a reply", "Ask a follow-up question", 7],
  ] as const)("sends once to a Codex suggestion %s", async (_, suggestion, revision) => {
    const codex = mount("codex", revision, revision || undefined);
    if (revision) observeSessionInput(codex.sessionId, "previous message\r");
    let echoAt = Infinity;
    m.writePaneMessage.mockImplementationOnce(async () => {
      echoAt = Date.now() + (revision ? 2200 : 0);
      return { sent: true };
    });
    m.getTerminalBufferLines.mockImplementation(() => box("codex", Date.now() >= echoAt ? resumeMessage : suggestion));
    expect((await settle(sendResumeMessage(codex, sentAt))).result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("checks the owning window's unfinished input on a peer resume", async () => {
    listenForPeerSocketCommands();
    const [, execute] = m.listen.mock.calls[0];
    const codex = mount("codex", 2, 2);
    observeSessionInput(codex.sessionId, "\x1b[");
    m.getTerminalBufferLines.mockImplementation(() =>
      box("codex", writes().length ? resumeMessage : "Ask a follow-up question"));
    const result = await settle(execute({ cmd: "resume.send", args: { target: codex, sentAt }, expiresAt: Date.now() + 20_000 }));
    expect(result).toEqual({ result: "notDelivered", reason: expect.stringContaining("書きかけ") });
    expect(writes()).toEqual([]);
  });

  it("reports a Codex edit caught by the PTY after the final screen read without retrying Enter", async () => {
    m.writePaneMessage.mockResolvedValueOnce({ sent: true })
      .mockResolvedValueOnce({ sent: false, reason: "PTY_INPUT_REVISION_CONFLICT:2" });
    const result = await settle(sendResumeMessage(mount("codex", 0), sentAt));
    expect(result).toEqual({ result: "notDelivered", reason: expect.stringContaining("書きかけ") });
    expect(m.writePaneMessage).toHaveBeenCalledTimes(2);
  });

  describe("while Codex loads the conversation", () => {
    const header = [">_ OpenAI Codex (v0.177.4)", "~\\work", "permissions: YOLO mode"];
    const loading = (text = "Ask Codex to do anything") => [...header, "Resuming session…", ...box("codex", text)];
    // Loaded: no rules, and the text wraps in a narrow pane.
    const loaded = (...text: string[]) => ["• Ran one command", "■ Conversation interrupted", "", ...text, "",
      "Context 2% used · GPT-6.3-Astra low · ~\\work…", "⚠ 4 warnings · f2 to view"];
    const wrapped = ["› " + resumeMessage.slice(0, 7), "  " + resumeMessage.slice(7)];

    it.each([
      ["tracked", loaded("› 書きかけ")],
      ["framed", box("codex", "書きかけ")],
      ["wrapped", [rule, "› 書き", "  かけ", rule, "? for shortcuts"]],
    ] as const)("refuses a %s draft without blocking the next resume", async (source, rows) => {
      const codex = mount("codex", 1);
      if (source === "tracked") observeSessionInput(codex.sessionId, "書きかけ");
      m.getTerminalBufferLines.mockReturnValue(rows);
      const result = await settle(sendResumeMessage(codex, sentAt), 500);
      expect(result).toMatchObject({ result: "notDelivered", reason: expect.stringMatching(/書きかけ|端末に文/) });
      expect(writes()).toEqual([]);
      expect(m.getTerminalBufferLines.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it("refuses an untracked borderless draft after two seconds of the same screen", async () => {
      const codex = mount("codex", 1);
      const reads: number[] = [];
      m.getTerminalBufferLines.mockImplementation(() => {
        reads.push(Date.now());
        return loaded("› 書きかけ");
      });
      const result = await settle(sendResumeMessage(codex, sentAt), 2500);
      expect(result).toMatchObject({ result: "notDelivered", reason: expect.stringContaining("端末に文") });
      expect(reads[reads.length - 1] - reads[0]).toBeGreaterThanOrEqual(2000);
      expect(writes()).toEqual([]);
    });

    it.each([0, 80_000])("waits through changing history without blank lines after %i ms of loading", async delay => {
      const codex = mount("codex", 0);
      const historyAt = Date.now() + delay;
      m.getTerminalBufferLines.mockImplementation(() => {
        const elapsed = Date.now() - historyAt;
        if (elapsed < 0) return loading();
        if (elapsed < 1500) return ["› 前の依頼", "• 返事の途中"];
        if (elapsed < 3000) return ["› 前の依頼", "• 返事の途中", "  続き"];
        return box("codex", writes().length ? resumeMessage : "");
      });
      const pending = sendResumeMessage(codex, sentAt);
      await vi.waitFor(() => expect(m.getTerminalBufferLines).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(delay + 2200);
      expect(writes()).toEqual([]);
      expect((await settle(pending)).result).toBe("continued");
      expect(writes()).toEqual([resumeMessage, "\r"]);
    });

    it.each(["echo", "enter"])("waits through a mixed %s redraw without rewriting the message", async phase => {
      const codex = mount("codex", 0);
      let redrawAt = Infinity;
      m.writePaneMessage.mockImplementationOnce(async () => {
        if (phase === "echo") redrawAt = Date.now();
        return { sent: true };
      });
      m.resumeAction.mockImplementation(async () => {
        if (phase === "enter" && m.resumeAction.mock.calls.length === 3) redrawAt = Date.now();
        return {};
      });
      m.getTerminalBufferLines.mockImplementation(() => {
        if (!writes().length) return box("codex", "Ask Codex to do anything");
        const elapsed = Date.now() - redrawAt;
        if (elapsed >= 0 && elapsed < 600) return loaded("› " + resumeMessage.slice(0, 5) + "odex to do anything");
        if (elapsed >= 600 && elapsed < 750) return loaded("› Read the previous task");
        if (elapsed >= 750 && elapsed < 900) return [rule, "› Read the", "  previous task", "", rule, "? for shortcuts"];
        return loaded(...wrapped);
      });
      expect((await settle(sendResumeMessage(codex, sentAt))).result).toBe("continued");
      expect(Date.now()).toBeGreaterThanOrEqual(redrawAt + 900);
      expect(writes()).toEqual([resumeMessage, "\r"]);
    });

    it.each(["typing", "question", "permission"])("stops the echo wait immediately on %s", async event => {
      const codex = mount("codex", 0);
      if (event === "typing") m.getSessionInputRevision.mockResolvedValue(2);
      const interruption = event === "typing" ? loaded("› other")
        : event === "question" ? ["Ask user question", "› 1. Red", "  2. Blue"] : ["Allow this command? (y/n)"];
      m.getTerminalBufferLines.mockImplementation(() => writes().length ? interruption : box("codex"));
      const result = await settle(sendResumeMessage(codex, sentAt), 1000);
      expect(result).toMatchObject({ result: "notDelivered",
        reason: expect.stringContaining(event === "typing" ? "書きかけ" : "選択や回答") });
      expect(writes()).toEqual([resumeMessage]);
    });

    it("waits for 128 seconds of live Codex history loading before sending once", async () => {
      const codex = mount("codex", 0);
      const loadedAt = Date.now() + 128_000;
      m.getTerminalBufferLines.mockImplementation(() => Date.now() < loadedAt ? loading()
        : Date.now() < loadedAt + 500 ? []
        : writes().length ? loaded(...wrapped) : loaded("› Ask a follow-up question"));
      const result = sendResumeMessage(codex, sentAt);
      await vi.waitFor(() => expect(m.getTerminalBufferLines).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(127_000);
      expect(writes()).toEqual([]);
      expect((await settle(result, 6000)).result).toBe("continued");
      expect(writes()).toEqual([resumeMessage, "\r"]);
    });

    it.each(["no history line", "dead process", "still loading"])("bounds the Codex wait with %s", async state => {
      const codex = mount("codex", 0);
      m.getTerminalBufferLines.mockReturnValue(state === "no history line" ? ["Loading…"] : loading());
      if (state === "dead process") m.preparePaneMessage.mockResolvedValue({ guard: { foreground: null } });
      const pending = sendResumeMessage(codex, sentAt);
      await vi.waitFor(() => expect(m.getTerminalBufferLines).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(state === "still loading" ? 179_000 : 69_000);
      const reads = m.getTerminalBufferLines.mock.calls.length;
      if (state === "still loading") {
        await vi.advanceTimersByTimeAsync(500);
        expect(m.getTerminalBufferLines.mock.calls.length).toBeGreaterThan(reads);
      }
      expect((await settle(pending, 1500)).result).toBe("notDelivered");
      expect(writes()).toEqual([]);
    });

    it("stops extending when the process changes under a stale loading screen", async () => {
      const codex = mount("codex", 0);
      m.getTerminalBufferLines.mockReturnValue(loading());
      const pending = sendResumeMessage(codex, sentAt);
      await vi.waitFor(() => expect(m.getTerminalBufferLines).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(80_000);
      const { guard } = await m.preparePaneMessage();
      m.preparePaneMessage.mockResolvedValue({ guard: { ...guard, foreground: ["codex", 8] } });
      expect(await settle(pending)).toMatchObject({ result: "notDelivered", reason: expect.stringContaining("元の会話") });
      expect(writes()).toEqual([]);
    });

    it("can stop during the extended local wait without sending later", async () => {
      const stop = new AbortController();
      const codex = mount("codex", 0);
      m.getTerminalBufferLines.mockReturnValue(loading());
      const pending = sendResumeMessage(codex, sentAt, stop.signal);
      await vi.waitFor(() => expect(m.getTerminalBufferLines).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(80_000);
      const prepared = await m.preparePaneMessage();
      let release!: () => void;
      m.preparePaneMessage.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve(prepared);
      }));
      await vi.advanceTimersByTimeAsync(2100);
      expect(release).toBeDefined();
      stop.abort();
      expect(await settle(pending, 500)).toMatchObject({ result: "notDelivered", reason: expect.stringContaining("止め") });
      m.getTerminalBufferLines.mockReturnValue(box("codex"));
      release();
      await vi.advanceTimersByTimeAsync(5000);
      expect(writes()).toEqual([]);
    });

    it("types nothing until its history is there", async () => {
      const codex = mount("codex", 0);
      const loadedAt = Date.now() + 2_500;
      const typedAt: number[] = [];
      m.writePaneMessage.mockImplementation(async () => { typedAt.push(Date.now()); return { sent: true }; });
      m.getTerminalBufferLines.mockImplementation(() => Date.now() < loadedAt ? loading()
        : writes().length ? loaded(...wrapped) : loaded("› Ask a follow-up question"));
      expect((await settle(sendResumeMessage(codex, sentAt), 10_000)).result).toBe("continued");
      expect(writes()).toEqual([resumeMessage, "\r"]);
      expect(typedAt[0]).toBeGreaterThanOrEqual(loadedAt);
    });

    it("presses Enter once, after the whole text is back", async () => {
      const codex = mount("codex", 0);
      let typedAt = Infinity;
      let enteredAt = 0;
      m.writePaneMessage.mockImplementationOnce(async () => { typedAt = Date.now(); return { sent: true }; })
        .mockImplementationOnce(async () => { enteredAt = Date.now(); return { sent: true }; });
      m.getTerminalBufferLines.mockImplementation(() => {
        const since = Date.now() - typedAt;
        if (!(since >= 0)) return box("codex", "Ask Codex to do anything");
        if (since < 1_000) return box("codex", resumeMessage.slice(0, 3));
        if (since < 4_500) return loading(resumeMessage.slice(0, 3));
        return loaded(...wrapped);
      });
      expect((await settle(sendResumeMessage(codex, sentAt), 10_000)).result).toBe("continued");
      expect(writes()).toEqual([resumeMessage, "\r"]);
      expect(enteredAt - typedAt).toBeGreaterThanOrEqual(4_500);
    });

    it.each([
      ["other words", loaded("› 別の話を書いている途中")],
      ["words after the text", loaded(...wrapped, "  と、もう一つ")],
    ])("leaves Enter to the user after %s", async (_, rows) => {
      const codex = mount("codex", 0);
      m.getTerminalBufferLines.mockImplementation(() => writes().length ? rows : box("codex", "Ask Codex to do anything"));
      const result = await settle(sendResumeMessage(codex, sentAt));
      expect(result).toEqual({ result: "notDelivered", reason: expect.stringContaining("端末に文があります") });
      expect(writes()).toEqual([resumeMessage]);
    });

    it("does not take a sent message in the history for the editor", async () => {
      const codex = mount("codex", 0);
      m.getTerminalBufferLines.mockImplementation(() => writes().length
        ? ["› " + resumeMessage, "", "• Working (3s)", "", "Context 2% used · GPT-6.3-Astra low · ~\\work…"]
        : box("codex", "Ask Codex to do anything"));
      const result = await settle(sendResumeMessage(codex, sentAt), 80_000);
      expect(result.result).toBe("notDelivered");
      expect(writes()).toEqual([resumeMessage]);
    });
  });

  it.each(["claude", "claude-codex"] as const)("writes nothing into a %s notice that waits for Enter", async kind => {
    const tab = mount(kind);
    m.getTerminalBufferLines.mockReturnValue(["──────────", "We're changing auto mode.", "enter to continue · esc to cancel"]);
    const pending = sendResumeMessage(tab, sentAt);
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes()).toEqual([]);
  });

  it("ignores numbered requests and old approval text above the active composer", async () => {
    m.getTerminalBufferLines.mockImplementation(() => [
      "❯ 1. Fix the example", "> 1. Previous choice", "Allow this command? (y/n)",
      ...box("claude", writes().length ? resumeMessage : ""),
    ]);
    expect((await settle(sendResumeMessage(target, sentAt))).result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("still refuses a live choice below the editor", async () => {
    m.getTerminalBufferLines.mockReturnValue([...box("claude"), "Enter to select"]);
    expect((await sendResumeMessage(target, sentAt)).result).toBe("notDelivered");
    expect(writes()).toEqual([]);
  });

  it("waits for a delayed fixed echo and never repeats the text", async () => {
    let echoAt = Infinity;
    m.writePaneMessage.mockImplementationOnce(async () => {
      echoAt = Date.now() + 2200;
      return { sent: true };
    });
    m.getTerminalBufferLines.mockImplementation(() => box("claude", Date.now() >= echoAt ? resumeMessage : ""));
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(result.result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
    expect(m.resumeAction).toHaveBeenCalledTimes(3);
  });

  it("leaves Enter unwritten if the editor never echoes the fixed message", async () => {
    m.getTerminalBufferLines.mockReturnValue(box("claude"));
    const pending = sendResumeMessage(target, sentAt);
    await vi.waitFor(() => expect(writes()).toEqual([resumeMessage]));
    await vi.advanceTimersByTimeAsync(4200);
    const result = await settle(pending);
    expect(result.result).toBe("notDelivered");
    expect(result.reason).toContain("入力した文を確認できません");
    expect(writes()).toEqual([resumeMessage]);
  });

  it("does not press Enter if a different draft appears during the late echo wait", async () => {
    let draftAt = Infinity;
    m.writePaneMessage.mockImplementationOnce(async () => {
      draftAt = Date.now() + 2200;
      return { sent: true };
    });
    m.getTerminalBufferLines.mockImplementation(() => box("claude", Date.now() >= draftAt ? "other text" : ""));
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(Date.now()).toBeGreaterThanOrEqual(draftAt);
    expect(result.result).toBe("notDelivered");
    expect(writes()).toEqual([resumeMessage]);
  });

  it("waits for the editor to appear before preparing and sending", async () => {
    m.getTerminalBufferLines.mockReturnValueOnce(["Loading…"]);
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(result.result).toBe("continued");
    expect(m.preparePaneMessage.mock.invocationCallOrder[0]).toBeGreaterThan(m.getTerminalBufferLines.mock.invocationCallOrder[1]);
    expect(writes()).toEqual([resumeMessage, "\r"]);
    expect(m.verifyPaneMessage).toHaveBeenCalled();
  });

  it("starts an unopened tab in the background without passing the message as an argument", async () => {
    m.listRunningSessionIds.mockResolvedValue([]);
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(result.result).toBe("continued");
    expect(m.createSession).toHaveBeenCalledTimes(1);
    const [sessionId, , args, , , , , env, , options] = m.createSession.mock.calls[0];
    expect(sessionId).toBe(target.sessionId);
    expect(args).toContain("--resume");
    expect(args).not.toContain(resumeMessage);
    expect(env).toMatchObject({ MYCMUX_SESSION_ID: "original", MYCMUX_RESUME: "claude" });
    expect(options.backgroundOnly).toBe(true);
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("requires the backend reservation before any launch or write", async () => {
    m.resumeAction.mockRejectedValue(new Error("no reservation"));
    expect((await sendResumeMessage(target, sentAt)).result).toBe("notDelivered");
    expect(m.listRunningSessionIds).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("does not start a conversation on a different account", async () => {
    expect((await sendResumeMessage({ ...target, accountId: "other" }, sentAt)).result).toBe("notDelivered");
    expect(m.listRunningSessionIds).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("checks the record again after launch if another sender won the race", async () => {
    m.resumeAction.mockResolvedValueOnce({}).mockResolvedValue({ reason: "もう動いています" });
    expect(await sendResumeMessage(target, sentAt)).toEqual({ result: "notDelivered", reason: "もう動いています" });
    expect(writes()).toEqual([]);
  });

  it("waits for the process and refuses a new conversation reported after launch", async () => {
    usePaneMetadataStore.setState({ volatileMetadata: {} });
    m.preparePaneMessage.mockResolvedValue({ guard: { agentSessionId: "other", agentKind: "claude" } });
    const result = sendResumeMessage(target, sentAt);
    await vi.waitFor(() => expect(m.listRunningSessionIds).toHaveBeenCalled());
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1000);
    // The editor is read only once the CLI is running.
    expect(m.getTerminalBufferLines).not.toHaveBeenCalled();
    usePaneMetadataStore.getState().setLiveAgent(target.sessionId, "claude", true);
    expect((await settle(result)).result).toBe("notDelivered");
    expect(m.getTerminalBufferLines).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([]);
  });

  it("sends to a CLI its hook has named before the monitor lists it", async () => {
    const { guard } = await m.preparePaneMessage();
    m.preparePaneMessage.mockImplementation(async (_id, _message, _strict, probe) => ({
      guard: { ...guard, foreground: probe ? guard.foreground : null },
    }));
    expect((await settle(sendResumeMessage(target, sentAt))).result).toBe("continued");
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("never writes to the shell when startup fails", async () => {
    usePaneMetadataStore.setState({ volatileMetadata: {} });
    const result = sendResumeMessage(target, sentAt);
    await vi.waitFor(() => expect(m.listRunningSessionIds).toHaveBeenCalled());
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(71_000);
    expect(await result).toEqual({ result: "notDelivered", reason: expect.stringContaining("AI の起動を確認できません") });
    expect(writes()).toEqual([]);
  });

  it("refuses the same thread in a running conversation view before starting the terminal", async () => {
    m.readTrialPlacement.mockResolvedValue({ tabs: [{ agent: "claude", tabId: "trial", activity: "turning" }] });
    m.readTrialConversation.mockResolvedValue({ conversation: { threadId: "original" } });
    expect((await sendResumeMessage(target, sentAt)).reason).toMatch(/会話の表示/);
    expect(m.listRunningSessionIds).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("asks other windows about the trial view again before Enter", async () => {
    m.getWindowFragments.mockResolvedValue([{ window_label: "two", workspaces: [] }]);
    m.peer.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(result.reason).toMatch(/会話の表示/);
    expect(writes()).toEqual([resumeMessage]);
  });

  it.each([
    ["question", ["Ask user question", "❯ 1. Red", "  2. Blue"]],
    ["approval", ["Allow this command? (y/n)"]],
    ["limit", ["Usage limit reached", "❯ 1. Switch account", "  2. Wait"]],
    ["draft", box("claude", "another draft")],
  ] as const)("rejects a %s both immediately before the body and immediately before Enter", async (_, rows) => {
    m.getTerminalBufferLines.mockReturnValueOnce(box("claude")).mockReturnValue([...rows]);
    expect((await sendResumeMessage(target, sentAt)).result).toBe("notDelivered");
    expect(writes()).toEqual([]);
    m.getTerminalBufferLines.mockReturnValueOnce(box("claude")).mockReturnValueOnce(box("claude"));
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(result.result).toBe("notDelivered");
    expect(result.reason).toBeTruthy();
    expect(writes()).toEqual([resumeMessage]);
  });

  it.each(["body", "Enter"])("recognizes a manual usage menu before the reserved %s write", async step => {
    const menu = ["You've hit your weekly limit", "❯ Use extra usage", "  Wait for reset", "Enter to select"];
    m.getTerminalBufferLines.mockReturnValueOnce(box("claude")).mockReturnValue(menu);
    if (step === "Enter") m.getTerminalBufferLines.mockReturnValueOnce(box("claude"));
    const result = await settle(sendResumeMessage(target, sentAt));
    expect(result).toEqual({ result: "notDelivered", reason: "タブを開いてメニューを閉じてください。" });
    expect(writes()).toEqual(step === "Enter" ? [resumeMessage] : []);
  });

  it("does not replay a possibly delivered Enter", async () => {
    m.writePaneMessage.mockResolvedValueOnce({ sent: true }).mockRejectedValueOnce(new Error("timeout"));
    expect((await settle(sendResumeMessage(target, sentAt))).result).toBe("uncertain");
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });

  it("routes only the pinned target to its owner, which rechecks the reservation before writing", async () => {
    listenForPeerSocketCommands();
    const [accept, execute] = m.listen.mock.calls[0];
    useWorkspaceListStore.setState({ workspaces: [] });
    m.getWindowFragments.mockResolvedValue([{ window_label: "two", workspaces: [{ panes: [{ tabs: [{ session_id: target.sessionId }] }] }] }]);
    m.peer.mockImplementation(async (label, cmd, args) => {
      expect([label, cmd, args]).toEqual(["two", "resume.send", { target, sentAt }]);
      const request = { cmd, args, expiresAt: Date.now() + 20_000 };
      expect(accept(request)).toBe(true);
      mount();
      m.getWindowFragments.mockResolvedValue([]);
      return execute(request);
    });
    expect((await settle(sendResumeMessage(target, sentAt))).result).toBe("continued");
    expect(m.peer).toHaveBeenCalledTimes(1);
    expect(m.resumeAction).toHaveBeenCalledWith({ op: "check", id: "original", sentAt });
    expect(writes()).toEqual([resumeMessage, "\r"]);
  });
});
